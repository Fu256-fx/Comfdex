"""ComfyUI adapters and high-precision HTTP passes for Phase 2 glow editing.

No frontend editor or workflow JSON is installed by Phase 1. The JSON contract
is exposed in meta.json from the same dictionary that validates backend input.
Optional learned analysis uses local weights only; no automatic downloads.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import importlib.util
import json
import logging
from pathlib import Path
import re
import sys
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
    "depth_anything": "controlnet_aux/depth-anything/Depth-Anything-V2-Large/depth_anything_v2_vitl.pth",
    "sapiens": "sapiens2/sapiens2_0.4b_seg.safetensors",
    "sam": "checkpoints/sam3.1_multiplex_fp16.safetensors",
}


def loader_signature(moge_model=None):
    signature = {}
    for kind, relative in WEIGHTS.items():
        path = _weight(relative)
        signature[kind] = (str(path), path.stat().st_size, path.stat().st_mtime_ns) if path else None
    # Loading a new optional adapter invalidates a previously degraded cache.
    signature["adapters"] = sorted(vars(m).get("__file__", "") or "" for m in tuple(sys.modules.values())
        if m is not None and isinstance(vars(m).get("COMFDEX_GLOW_ANALYZERS"), dict))
    if moge_model is not None:
        model = getattr(moge_model, "model", moge_model)
        signature["model"] = (type(model).__module__, type(model).__name__, getattr(moge_model, "version", None))
        if hasattr(model, "state_dict"):
            state = model.state_dict()
            keys = sorted(state)
            signature["model_weights"] = engine.fingerprint(np.zeros((1,), np.float32), keys,
                *(state[k] for k in keys[::max(1, len(keys)//8)][:8]))
    return signature


def _adapter(kind, rgb):
    """Explicit opt-in adapter protocol for optional third-party loaders.

    An already loaded custom module can expose COMFDEX_GLOW_ANALYZERS mapping
    mode names to callables(rgb_cpu_bhwc, local_weight_path) -> MASK/depth.
    Guessing arbitrary segmentation node signatures would be unsafe and brittle.
    """
    for module in tuple(sys.modules.values()):
        analyzers = vars(module).get("COMFDEX_GLOW_ANALYZERS") if module is not None else None
        if isinstance(analyzers, dict) and callable(analyzers.get(kind)):
            key = {"sapiens2_portrait": "sapiens", "sam3_foreground": "sam", "depth_anything_v2_large": "depth_anything"}[kind]
            weight = _weight(WEIGHTS[key])
            if weight is None:
                raise FileNotFoundError(f"Local {kind} weight is missing")
            return analyzers[kind](torch.from_numpy(rgb)[None], str(weight))
    return None


def _scalar(value, shape, mask=False):
    if isinstance(value, torch.Tensor):
        value = value.detach().cpu().float().numpy()
    if value.ndim == 4:
        value = engine.resize_float(value[0, ..., :3], shape).mean(-1)
    elif value.ndim == 3:
        value = value[0] if mask else value[..., :3].mean(-1)
    if value.ndim != 2 or not np.isfinite(value).all():
        raise ValueError("Depth/matte override must be a finite single frame")
    return np.clip(engine.resize_float(value.astype(np.float32), shape), 0, 1)


def _inverse_depth(metric, shape):
    depth = metric.detach().cpu().float().numpy()[0]
    valid = np.isfinite(depth) & (depth > 0)
    if not valid.any():
        raise ValueError("Geometry model returned no positive finite depth")
    inv = np.where(valid, 1/np.maximum(depth, 1e-6), 0)
    lo, hi = np.percentile(inv[valid], [.1, 99.9])
    inv = np.where(valid, np.clip((inv-lo)/max(hi-lo, 1e-6), 0, 1), 0).astype(np.float32)
    return engine.resize_float(inv, shape)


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
    depth = _inverse_depth(result["depth"], shape)
    normal = None
    if "normal" in result:
        normal = result["normal"][0].detach().cpu().float().numpy()*np.array([1, -1, -1], np.float32)
        normal = engine.resize_float(normal, shape)
    return depth, normal


def _depth_anything(rgb):
    adapted = _adapter("depth_anything_v2_large", rgb)
    if adapted is not None:
        return _scalar(adapted, rgb.shape[:2], mask=True)
    # Reuse the standard locally installed controlnet_aux package if present.
    try:
        from custom_controlnet_aux.depth_anything_v2.dpt import DepthAnythingV2
    except ImportError as exc:
        try:
            from depth_anything_v2.dpt import DepthAnythingV2
        except ImportError:
            raise RuntimeError("Depth Anything V2 weight may be present, but its float32 dpt loader is unavailable; using MoGe depth") from exc
    path = _weight(WEIGHTS["depth_anything"])
    if path is None:
        raise FileNotFoundError("depth_anything_v2_vitl.pth is missing; using MoGe depth")
    import comfy.utils
    model = DepthAnythingV2(encoder="vitl", features=256, out_channels=[256, 512, 1024, 1024])
    model.load_state_dict(comfy.utils.load_torch_file(str(path), safe_load=True))
    device = engine.work_device()
    model = model.to(device).eval()
    with torch.inference_mode():
        # infer_image's documented API uses BGR uint8. Avoid that conversion:
        # normalize float RGB directly and use the model forward path.
        tensor = torch.from_numpy(rgb)[None].movedim(-1, 1).to(device)
        h, w = rgb.shape[:2]
        shape = (max(14, round(h/14)*14), max(14, round(w/14)*14))
        tensor = torch.nn.functional.interpolate(tensor, size=shape, mode="bicubic", align_corners=False)
        tensor = (tensor-tensor.new_tensor([.485, .456, .406])[None, :, None, None])/tensor.new_tensor([.229, .224, .225])[None, :, None, None]
        depth = model(tensor)[0].float().cpu().numpy()
    lo, hi = np.percentile(depth, [.1, 99.9])
    return engine.resize_float(np.clip((depth-lo)/max(hi-lo, 1e-6), 0, 1), (h, w))


def _sam3_foreground(rgb):
    """Reuse native Comfy SAM3.1 checkpoint remapping, CLIP and detector.

    The native supported_models.SAM31 handles tracker.model.* and multiplex
    weights; treating these as an older third-party SAM3 checkpoint is invalid.
    """
    adapted = _adapter("sam3_foreground", rgb)
    if adapted is not None:
        return adapted
    path = _weight(WEIGHTS["sam"])
    if path is None:
        raise FileNotFoundError("Local sam3.1_multiplex_fp16 checkpoint is missing")
    import comfy.sd
    from comfy_extras.nodes_sam3 import SAM3_Detect
    model, clip, _ = comfy.sd.load_checkpoint_guess_config(str(path), output_vae=False,
        embedding_directory=folder_paths.get_folder_paths("embeddings"))[:3]
    if model is None or clip is None:
        raise RuntimeError("SAM3.1 checkpoint has no compatible native model/CLIP; use subject_mask")
    conditioning = clip.encode_from_tokens_scheduled(clip.tokenize("foreground subject:4"))
    with torch.inference_mode():
        result = SAM3_Detect.execute(model, torch.from_numpy(rgb)[None], conditioning=conditioning,
                                    threshold=.5, refine_iterations=2, individual_masks=False)
    mask = result.result[0].detach().cpu().float()
    if not bool((mask > .01).any()):
        raise ValueError("SAM3.1 found no foreground subject; use subject_mask override")
    return mask


def prepare_context(image, analysis_mp=2.0, depth_edge_model="none", matte_mode="auto_none",
                    pymatting_refine=True, pymatting_band_px=24, moge_model=None,
                    depth_map=None, normal_map=None, subject_mask=None, progress=None):
    src = engine.image_array(image)
    if not .5 <= analysis_mp <= 4:
        raise ValueError("analysis_mp must be in [0.5, 4.0]")
    if matte_mode not in ("auto_none", "sapiens2_portrait", "sam3_foreground", "external_mask"):
        raise ValueError("Unknown matte_mode")
    if depth_edge_model not in ("none", "depth_anything_v2_large"):
        raise ValueError("Unknown depth_edge_model")
    if matte_mode == "external_mask" and subject_mask is None:
        raise ValueError("external_mask mode requires subject_mask (1=foreground)")
    params = dict(cache_version=engine.CACHE_VERSION, analysis_mp=analysis_mp, depth_edge_model=depth_edge_model,
        matte_mode=matte_mode, pymatting_refine=pymatting_refine, pymatting_band_px=pymatting_band_px,
        loaders=loader_signature(moge_model))
    key = engine.fingerprint(image, params, depth_map, normal_map, subject_mask)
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
        depth = _scalar(depth_map, shape) if depth_map is not None else None
        normal = None
        if normal_map is not None:
            normal = engine.resize_float(engine.image_array(normal_map), shape)*2-1
        if depth is None or normal is None:
            try:
                estimated_depth, estimated_normal = _moge(np.clip(rgb, 0, 1), moge_model)
                depth = estimated_depth if depth is None else depth
                normal = estimated_normal if normal is None else normal
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                # Cancellation must propagate instead of becoming a degraded hit.
                engine.check_interrupted()
                _warn(f"MoGe analysis unavailable: {exc}. Flat fallback geometry is active.", messages)
        if depth_map is None and depth_edge_model == "depth_anything_v2_large":
            try:
                depth = _depth_anything(np.clip(rgb, 0, 1))
            except (ImportError, OSError, RuntimeError, ValueError) as exc:
                engine.check_interrupted()
                _warn(str(exc), messages)
        if depth is None:
            depth = np.zeros(shape, np.float32)
        if normal is None:
            normal = np.zeros((*shape, 3), np.float32); normal[..., 2] = 1
        normal = normal/np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-6)
        matte = np.zeros(shape, np.float32)
        foreground = background = None
        matte_active = False
        if matte_mode != "auto_none":
            if subject_mask is not None:
                matte = _scalar(subject_mask, shape, mask=True)
                matte_active = True
            else:
                try:
                    result = (_sam3_foreground(np.clip(rgb, 0, 1)) if matte_mode == "sam3_foreground"
                              else _adapter(matte_mode, np.clip(rgb, 0, 1)))
                    if result is None:
                        raise RuntimeError(f"{matte_mode}: compatible local segmentation loader unavailable; use subject_mask override")
                    matte = _scalar(result, shape, mask=True)
                    matte_active = True
                except (ImportError, OSError, RuntimeError, ValueError) as exc:
                    engine.check_interrupted()
                    _warn(str(exc), messages)
            if matte_active and pymatting_refine:
                try:
                    # Read directly from the master at a higher working scale.
                    work_shape = engine.proxy_shape(*src.shape[:2], 7.0, 2560)
                    work_rgb = engine.resize_float(src, work_shape)
                    work_mask = engine.resize_float(matte, work_shape)
                    a, f, b = engine.refine_matte(work_rgb, work_mask, pymatting_band_px)
                    matte, foreground, background = (engine.resize_float(v, shape) for v in (a, f, b))
                except (ImportError, ValueError, RuntimeError) as exc:
                    engine.check_interrupted()
                    _warn(f"PyMatting refinement skipped: {exc}", messages)
        meta = {"cache_version": engine.CACHE_VERSION, "source_shape": list(src.shape[:2]),
            "analysis_shape": list(shape), "depth_convention": "inverse_depth_near_1_far_0",
            "normal_convention": "signed_opengl_Y_up_Z_toward_viewer",
            "matte_convention": "foreground_alpha_1", "matte_active": matte_active,
            "decontaminated": foreground is not None, "warnings": messages,
            "source_fingerprint": engine.fingerprint(image, {})}
        ctx = engine.GlowContext(key, rgb, depth, normal, matte, foreground, background, meta)
        cache.put(ctx)
        if progress:
            progress(1, "geometry and matte ready")
        return ctx, False


def _parse_max_edge(raw, default=1600):
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return default
    return max(256, min(1600, value))


def pass_payload(ctx, pass_name, max_edge=1600):
    """RGB/normal RGB16 PNG; depth/matte gray16 PNG; bounded to max_edge (<=1600px).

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
            "passes": {name: f"/comfdex/glow/passes/{ctx.cache_key}/{name}" for name in ("rgb", "depth", "normal", "matte")},
            "rgb_encoding": "srgb_display_clipped", "normal_png_encoding": "opengl_signed_times_0.5_plus_0.5",
            "radii_units": "pixels_at_2048_long_edge", "config_schema": engine.CONFIG_SCHEMA,
            "default_config": engine.DEFAULT_CONFIG, "presets": engine.PRESETS,
            "priority": {"interactive_json": "preset then JSON; sliders ignored", "panel_sliders": "preset then sliders; JSON ignored"}}
    arrays = {"rgb": ctx.rgb, "depth": ctx.depth, "normal": ctx.normal*.5+.5, "matte": ctx.matte}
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
    max_edge = _parse_max_edge(request.query.get("max_edge"), 1600)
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
    max_edge = _parse_max_edge(request.query.get("max_edge"), 1600)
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
            "depth_edge_model": (["none", "depth_anything_v2_large"],),
            "matte_mode": (["auto_none", "sapiens2_portrait", "sam3_foreground", "external_mask"],),
            "pymatting_refine": ("BOOLEAN", {"default": True}),
            "pymatting_band_px": ("INT", {"default": 24, "min": 1, "max": 128})},
            "optional": {"moge_model": ("MOGE_MODEL",), "depth_map": ("IMAGE",),
                         "normal_map": ("IMAGE",), "subject_mask": ("MASK",),
                         "enable_sam3_matte": ("BOOLEAN", {"default": False, "forceInput": True})}, "hidden": {"unique_id": "UNIQUE_ID"}}
    RETURN_TYPES = ("COMFDEX_GLOW_CONTEXT", "IMAGE", "IMAGE", "MASK")
    RETURN_NAMES = ("glow_context", "depth_preview", "normal_preview", "matte_preview")
    FUNCTION, CATEGORY = "execute", "Comfdex/Cinematic Glow"

    def execute(self, image, analysis_mp=2., depth_edge_model="none", matte_mode="auto_none", pymatting_refine=True,
                pymatting_band_px=24, moge_model=None, depth_map=None, normal_map=None, subject_mask=None,
                enable_sam3_matte=False, unique_id=None):
        effective_matte_mode = "sam3_foreground" if (enable_sam3_matte and matte_mode == "auto_none") else matte_mode
        ctx, hit = prepare_context(image, analysis_mp, depth_edge_model, effective_matte_mode, pymatting_refine,
            pymatting_band_px, moge_model, depth_map, normal_map, subject_mask, glow_progress_callback(unique_id))
        _emit(ctx, unique_id, hit)
        # Previews may be views; cached analysis passes must never be mutated.
        depth = torch.from_numpy(ctx.depth.copy())[None, ..., None].expand(-1, -1, -1, 3)
        return ctx, depth, torch.from_numpy(ctx.normal*.5+.5)[None], torch.from_numpy(ctx.matte.copy())[None]


PANEL_FIELDS = ("threshold", "radius", "strength", "occlusion_strength", "normal_influence",
                "rim_strength", "light_wrap_strength", "pro_mist_strength", "highlight_rolloff")


class ComfdexCinematicGlow:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "glow_context": ("COMFDEX_GLOW_CONTEXT",),
            "config_source": (["interactive_json", "panel_sliders"],),
            "preset": (list(engine.PRESETS),),
            "glow_config": ("STRING", {"default": json.dumps(engine.DEFAULT_CONFIG), "multiline": True}),
            **{key: ("FLOAT", {"default": engine.PARAMETERS[key][0], "min": engine.PARAMETERS[key][1],
                             "max": engine.PARAMETERS[key][2], "step": .01}) for key in PANEL_FIELDS},
            "glow_tint": ("STRING", {"default": "#fff2de"}),
            "tile_size": ("INT", {"default": 1024, "min": 512, "max": 1536, "step": 128})},
            "optional": {"use_panel_sliders": ("BOOLEAN", {"default": False, "forceInput": True})},
            "hidden": {"unique_id": "UNIQUE_ID"}}
    RETURN_TYPES, RETURN_NAMES = ("IMAGE", "IMAGE", "IMAGE"), ("image", "glow_pass", "occlusion_map")
    FUNCTION, CATEGORY = "execute", "Comfdex/Cinematic Glow"

    def execute(self, image, glow_context, config_source="interactive_json", preset="cinematic", glow_config="",
                tile_size=1024, use_panel_sliders=False, unique_id=None, **sliders):
        if engine.fingerprint(image, {}) != glow_context.meta["source_fingerprint"]:
            raise ValueError("Master content changed: run ComfdexGlowPrepare for this image")
        effective_source = "panel_sliders" if use_panel_sliders else config_source
        config = engine.parse_config(glow_config, effective_source, preset, **sliders)
        # Editors attach to this node, not the upstream Prepare node. Also emit
        # when ComfyUI reuses an already prepared geometry context.
        _emit(glow_context, unique_id, True)
        return engine.cinematic_glow(image, glow_context, config, tile_size, progress=glow_progress_callback(unique_id))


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
