"""Camera geometry and RGB16/gray16 preview transport."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import json
import logging
from pathlib import Path
import re
import threading

import cv2
import numpy as np
import torch
from aiohttp import web
import folder_paths
from server import PromptServer
from . import cinematic_glow_engine as engine
from .task_progress import glow_progress_callback

log = logging.getLogger(__name__)
_CACHE = None
_PREPARE_LOCK = threading.RLock()
_NODE_CACHE_KEYS: OrderedDict[str, str] = OrderedDict()


def geometry_cache():
    global _CACHE
    root = Path(folder_paths.get_temp_directory()) / "comfdex_glow_cache"
    if _CACHE is None or _CACHE.root != root:
        _CACHE = engine.GeometryCache(root)
    return _CACHE


def _warn(message, messages):
    messages.append(message)
    log.warning("[Comfdex glow] %s", message)


def _weight(relative):
    # Honor extra model roots registered through folder_paths.
    category, name = relative.split("/", 1)
    if category in folder_paths.folder_names_and_paths:
        found = folder_paths.get_full_path(category, name)
        if found:
            return Path(found)
    path = Path(folder_paths.models_dir) / relative
    return path if path.is_file() else None


WEIGHTS = {
    "moge": "geometry_estimation/moge_2_vitl_normal_fp16.safetensors",
}


def loader_signature(moge_model=None):
    signature = {}
    for kind, relative in WEIGHTS.items():
        path = _weight(relative)
        signature[kind] = (str(path), path.stat().st_size, path.stat().st_mtime_ns) if path else None
    if moge_model is not None:
        model = getattr(moge_model, "model", moge_model)
        signature["model"] = (type(model).__module__, type(model).__name__, getattr(moge_model, "version", None))
        if hasattr(model, "state_dict"):
            state = model.state_dict()
            keys = sorted(state)
            signature["model_weights"] = engine.fingerprint(np.zeros((1,), np.float32), keys,
                *(state[k] for k in keys[::max(1, len(keys)//8)][:8]))
    return signature


def _scalar(value, shape):
    if isinstance(value, torch.Tensor):
        value = value.detach().cpu().float().numpy()
    if value.ndim == 4:
        value = engine.resize_float(value[0, ..., :3], shape).mean(-1)
    elif value.ndim == 3:
        value = value[..., :3].mean(-1)
    if value.ndim != 2 or not np.isfinite(value).all():
        raise ValueError("Depth override must be a finite single frame")
    return np.clip(engine.resize_float(value.astype(np.float32), shape), 0, 1)


def _log_depth(metric, shape):
    # Three stops of distance. The robust origin only translates log Z:
    # for any two unsaturated samples Zr/Zk = exp2(3*(uk-ur)).
    z = metric.detach().cpu().float().numpy()[0]
    valid = np.isfinite(z) & (z > 0)
    if not valid.any():
        raise ValueError("Geometry model returned no positive finite depth")
    origin = float(np.percentile(z[valid], .1))
    u = np.zeros_like(z)
    u[valid] = np.clip(1-np.log2(z[valid]/origin)/3, 0, 1)
    return engine.resize_float(u, shape)


def _moge(rgb, model):
    # Same loader and infer API as native comfy_extras/nodes_moge.py.
    if model is None:
        path = _weight(WEIGHTS["moge"])
        if path is None:
            raise FileNotFoundError("Local MoGe-2 normal weight is missing; use MOGE_MODEL or depth/normal overrides")
        import comfy.utils
        from comfy.ldm.moge.model import MoGeModel
        model = MoGeModel(comfy.utils.load_torch_file(str(path), safe_load=True))
    with torch.inference_mode():
        result = model.infer(torch.from_numpy(rgb)[None].movedim(-1, 1), resolution_level=7,
                             force_projection=True, apply_mask=False)
    shape = rgb.shape[:2]
    depth = _log_depth(result["depth"], shape)
    normal = None
    if "normal" in result:
        normal = result["normal"][0].detach().cpu().float().numpy()*np.array([1, -1, -1], np.float32)
        normal = engine.resize_float(normal, shape)
    k = result["intrinsics"][0].detach().cpu()
    return depth, normal, [float(k[0,0]),float(k[1,1])]


def prepare_context(image, analysis_mp=2.0, moge_model=None, depth_map=None,
                    normal_map=None, progress=None):
    src = engine.image_array(image)
    if not .5 <= analysis_mp <= 4:
        raise ValueError("analysis_mp must be in [0.5, 4.0]")
    params = dict(cache_version=engine.CACHE_VERSION, analysis_mp=float(analysis_mp),
                  loaders=loader_signature(moge_model))
    key = engine.fingerprint(image, params, depth_map, normal_map)
    cache = geometry_cache()
    # Serialize duplicate requests: --cache-none must not start two model runs
    # for the same content. The lock also coordinates eviction and atomic save.
    with _PREPARE_LOCK:
        cached = cache.get(key)
        if cached is not None:
            return cached, True
        engine.check_interrupted()
        shape = engine.proxy_shape(*src.shape[:2], analysis_mp, 3072)
        rgb = np.array(engine.resize_float(src, shape), copy=True)
        messages = []
        focal = [max(shape)/shape[1],max(shape)/shape[0]]
        depth = _scalar(depth_map, shape) if depth_map is not None else None
        normal = None
        if normal_map is not None:
            normal = engine.resize_float(engine.image_array(normal_map), shape)*2-1
        if depth is None or normal is None:
            try:
                estimated_depth, estimated_normal, focal = _moge(np.clip(rgb, 0, 1), moge_model)
                depth = estimated_depth if depth is None else depth
                normal = estimated_normal if normal is None else normal
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                # Cancellation must propagate instead of becoming a degraded hit.
                engine.check_interrupted()
                _warn(f"MoGe analysis unavailable: {exc}. Flat fallback geometry is active.", messages)
        if depth is None:
            depth = np.zeros(shape, np.float32)
        if normal is None:
            normal = np.zeros((*shape, 3), np.float32); normal[..., 2] = 1
        normal = normal/np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-6)
        meta = {"cache_version": engine.CACHE_VERSION, "source_shape": list(src.shape[:2]),
            "analysis_shape": list(shape), "depth_convention": "log2_inverse_z_3_stops_near_1_far_0",
            "normal_convention": "signed_opengl_Y_up_Z_toward_viewer",
            "warnings": messages, "focal": focal, "lights": engine.scene_sources(rgb,depth),
            "scene_version": 2,
            "source_fingerprint": engine.fingerprint(image, {})}
        ctx = engine.GlowContext(key, rgb, depth, normal, meta)
        cache.put(ctx)
        if progress:
            progress(1, "camera geometry ready")
        return ctx, False


def _parse_max_edge(raw, default=1600):
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(256, min(3072, value))


def pass_payload(ctx, pass_name, max_edge=2560):
    """RGB/normal RGB16 PNG; depth/matte gray16 PNG; bounded to max_edge (<=3072px).

    Normal encoding = signed OpenGL * .5 + .5. PNGs carry raw normalized
    samples, no transfer/gamma chunks. WebGL must upload with color conversion
    disabled and a 16-bit-capable PNG decoder (browser canvas is only 8 bit).
    HDR preview RGB is explicitly display-clipped; analysis cache stays float32.
    """
    edge = _parse_max_edge(max_edge, 1600)
    h, w = ctx.rgb.shape[:2]
    scale = min(1.0, edge/max(h, w))
    shape = (max(1, round(h*scale)), max(1, round(w*scale)))
    if pass_name == "meta.json":
        return {**ctx.meta, "cache_key": ctx.cache_key,
            "width": ctx.meta["source_shape"][1], "height": ctx.meta["source_shape"][0],
            "pass_width": shape[1], "pass_height": shape[0], "pass_bit_depth": 16,
            "passes": {name: f"/comfdex/glow/passes/{ctx.cache_key}/{name}" for name in ("rgb", "depth", "normal")},
            "rgb_encoding": "srgb_display_clipped", "normal_png_encoding": "opengl_signed_times_0.5_plus_0.5",
            "radii_units": "pixels_at_2048_long_edge", "config_schema": engine.CONFIG_SCHEMA,
            "default_config": engine.DEFAULT_CONFIG, "presets": engine.PRESETS,
            "scene_schema": engine.SCENE_SCHEMA, "scene_defaults": engine.SCENE_CONFIG,
            "priority": {"interactive_json": "preset then JSON; sliders ignored", "panel_sliders": "preset then sliders; JSON ignored"}}
    arrays = {"rgb": ctx.rgb, "depth": ctx.depth, "normal": ctx.normal*.5+.5, "matte": np.zeros_like(ctx.depth)}
    if pass_name not in arrays:
        raise KeyError(pass_name)
    arr = engine.resize_float(arrays[pass_name], shape)
    quantized = np.rint(np.clip(arr, 0, 1)*65535).astype(np.uint16)
    if quantized.ndim == 3:
        quantized = quantized[..., ::-1]
    ok, encoded = cv2.imencode(".png", quantized, [cv2.IMWRITE_PNG_COMPRESSION, 2])
    if not ok:
        raise RuntimeError("Could not encode glow analysis pass")
    return encoded.tobytes()


def _emit(ctx, node_id, cache_hit):
    if node_id is not None:
        key = str(node_id)
        with _PREPARE_LOCK:
            _NODE_CACHE_KEYS[key] = ctx.cache_key
            _NODE_CACHE_KEYS.move_to_end(key)
            while len(_NODE_CACHE_KEYS) > 64:
                _NODE_CACHE_KEYS.popitem(last=False)
    server = PromptServer.instance
    if server is not None:
        meta = pass_payload(ctx, "meta.json")
        server.send_sync("comfdex-glow-passes", {"node": node_id, "cache_key": ctx.cache_key,
            "width": meta["width"], "height": meta["height"], "meta": {**meta, "cache_hit": cache_hit}})


@PromptServer.instance.routes.get("/comfdex/glow/node/{node_id}")
async def glow_node_lookup(request):
    node_id = request.match_info["node_id"]
    if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", node_id):
        raise web.HTTPNotFound()
    with _PREPARE_LOCK:
        key = _NODE_CACHE_KEYS.get(node_id)
    if not key:
        raise web.HTTPNotFound(text="Glow node cache key not found")
    ctx = await asyncio.to_thread(geometry_cache().get, key)
    if ctx is None:
        raise web.HTTPNotFound(text="Glow cache expired; run ComfdexGlowPrepare again")
    max_edge = _parse_max_edge(request.query.get("max_edge"), 2560)
    return web.json_response({"cache_key": key, "meta": pass_payload(ctx, "meta.json", max_edge)},
                             headers={"Cache-Control": "no-cache"})


@PromptServer.instance.routes.get("/comfdex/glow/passes/{cache_key}/{pass_name}")
async def glow_passes(request):
    key, name = request.match_info["cache_key"], request.match_info["pass_name"]
    if not re.fullmatch(r"[0-9a-f]{64}", key) or name not in ("rgb", "depth", "normal", "matte", "meta.json"):
        raise web.HTTPNotFound()
    ctx = await asyncio.to_thread(geometry_cache().get, key)
    if ctx is None:
        raise web.HTTPNotFound(text="Glow cache expired; run ComfdexGlowPrepare again")
    max_edge = _parse_max_edge(request.query.get("max_edge"), 2560)
    if name == "meta.json":
        return web.json_response(pass_payload(ctx, name, max_edge), headers={"Cache-Control": "no-cache"})
    etag = f'"{key}-{name}-e{max_edge}-v{engine.CACHE_VERSION}"'
    if request.headers.get("If-None-Match") == etag:
        return web.Response(status=304, headers={"ETag": etag})
    payload = await asyncio.to_thread(pass_payload, ctx, name, max_edge)
    return web.Response(body=payload, content_type="image/png", headers={"ETag": etag, "Cache-Control": "private, max-age=3600"})


class ComfdexFloatDownscale:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "megapixels": ("FLOAT", {"default": 2.0, "min": .01, "max": 1000.0, "step": .1})}}
    RETURN_TYPES, RETURN_NAMES = ("IMAGE",), ("image",)
    FUNCTION, CATEGORY = "execute", "Comfdex/Cinematic Glow"

    def execute(self, image, megapixels=2.0):
        return (engine.float_downscale(image, megapixels),)


class ComfdexGlowPrepare:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
            "analysis_mp": ("FLOAT", {"default": 2.0, "min": .5, "max": 4.0, "step": .1}),
            },
            "optional": {"moge_model": ("MOGE_MODEL",), "depth_map": ("IMAGE",),
                         "normal_map": ("IMAGE",)}, "hidden": {"unique_id": "UNIQUE_ID"}}
    RETURN_TYPES = ("COMFDEX_GLOW_CONTEXT", "IMAGE", "IMAGE")
    RETURN_NAMES = ("glow_context", "depth_preview", "normal_preview")
    FUNCTION, CATEGORY = "execute", "Comfdex/Cinematic Glow"

    def execute(self, image, analysis_mp=2., moge_model=None, depth_map=None, normal_map=None, unique_id=None):
        ctx, hit = prepare_context(image, analysis_mp, moge_model, depth_map, normal_map,
                                   glow_progress_callback(unique_id))
        _emit(ctx, unique_id, hit)
        # Previews may be views; cached analysis passes must never be mutated.
        depth = torch.from_numpy(ctx.depth.copy())[None, ..., None].expand(-1, -1, -1, 3)
        return ctx, depth, torch.from_numpy(ctx.normal*.5+.5)[None]


PANEL_FIELDS = tuple(engine.PARAMETERS)


class ComfdexCinematicGlow:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "glow_context": ("COMFDEX_GLOW_CONTEXT",),
            "config_source": (["interactive_json", "panel_sliders"],),
            "preset": (list(engine.PRESETS),),
            "glow_config": ("STRING", {"default": json.dumps(engine.SCENE_CONFIG), "multiline": True}),
            **{key: ("FLOAT", {"default": engine.PARAMETERS[key][0], "min": engine.PARAMETERS[key][1],
                             "max": engine.PARAMETERS[key][2], "step": 1 if key == "radius" else .01}) for key in PANEL_FIELDS},
            "glow_tint": ("STRING", {"default": "#ffffff"}),
            "tile_size": ("INT", {"default": 1024, "min": 512, "max": 1536, "step": 128})},
            "hidden": {"unique_id": "UNIQUE_ID"}}
    RETURN_TYPES, RETURN_NAMES = ("IMAGE", "IMAGE", "IMAGE"), ("image", "glow_pass", "occlusion_map")
    FUNCTION, CATEGORY = "execute", "Comfdex/Cinematic Glow"

    def execute(self, image, glow_context, config_source="interactive_json", preset="cinematic", glow_config="",
                tile_size=1024, unique_id=None, **sliders):
        if engine.fingerprint(image, {}) != glow_context.meta["source_fingerprint"]:
            raise ValueError("Master content changed: run ComfdexGlowPrepare for this image")
        config = engine.parse_config(glow_config, config_source, preset, **sliders)
        # Editors attach to this node, not the upstream Prepare node. Also emit
        # when ComfyUI reuses an already prepared geometry context.
        _emit(glow_context, unique_id, True)
        return engine.cinematic_glow(image, glow_context, config, tile_size, progress=glow_progress_callback(unique_id))


class CinematicLensGlow(ComfdexCinematicGlow):
    """Explicit controls for hosts that already support generic workflow previews."""
    MODES = {"原图高光":"highlights", "识别灯光":"lamps"}
    LENSES = {"现代摄影镜头":"photo", "现代电影镜头":"cine", "复古电影镜头":"vintage"}

    @classmethod
    def INPUT_TYPES(cls):
        def slider(default, maximum=1., minimum=0., step=.01):
            return ("FLOAT", {"default":default, "min":minimum, "max":maximum, "step":step})
        return {"required":{
            "image":("IMAGE",), "glow_context":("COMFDEX_GLOW_CONTEXT",),
            "source_mode":(list(cls.MODES),),
            "exposure":slider(1.05,2.5),
            "threshold":slider(.4,2.,step=.0001),
            "radius":slider(192.,800.,10.,1.),
            "surface":slider(.7),
            "spatial_depth":slider(.65),
            "lens_model":(list(cls.LENSES),),
            "dispersion":slider(.48),
            "glow_tint":("STRING",{"default":"#ffffff"}),
        },"hidden":{"unique_id":"UNIQUE_ID"}}

    def execute(self,image,glow_context,source_mode,exposure,threshold,radius,surface,
                spatial_depth,lens_model,dispersion,glow_tint="#ffffff",unique_id=None):
        cfg=dict(engine.SCENE_CONFIG,source_mode=self.MODES[source_mode],
                 exposure=exposure, threshold=threshold, radius=radius, surface=surface,
                 volume=surface*(.58/.7), spatial_depth=spatial_depth,
                 lens_model=self.LENSES[lens_model], dispersion=dispersion,glow_tint=glow_tint)
        return super().execute(image,glow_context,glow_config=json.dumps(cfg),unique_id=unique_id)


class ComfdexGlowAIBlend:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"original_16bit": ("IMAGE",), "ai_reference": ("IMAGE",),
            "blend_strength": ("FLOAT", {"default": .55, "min": 0, "max": 1, "step": .01}),
            "lowpass_sigma": ("FLOAT", {"default": 18., "min": 1, "max": 128, "step": .5}),
            "highlight_protect": ("FLOAT", {"default": .8, "min": 0, "max": 1, "step": .01}),
            "color_match_strength": ("FLOAT", {"default": .65, "min": 0, "max": 1, "step": .01})},
            "optional": {"glow_context": ("COMFDEX_GLOW_CONTEXT",)}, "hidden": {"unique_id": "UNIQUE_ID"}}
    RETURN_TYPES, RETURN_NAMES = ("IMAGE",), ("image",)
    FUNCTION, CATEGORY = "execute", "Comfdex/Cinematic Glow"

    def execute(self, original_16bit, ai_reference, blend_strength=.55, lowpass_sigma=18.,
                highlight_protect=.8, color_match_strength=.65, glow_context=None, unique_id=None):
        return (engine.ai_blend(original_16bit, ai_reference, glow_context, blend_strength, lowpass_sigma,
            highlight_protect, color_match_strength, progress=glow_progress_callback(unique_id)),)
