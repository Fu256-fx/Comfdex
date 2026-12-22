"""Float32 cinematic optics, geometry cache and bounded-memory tile execution.

No model loaders or ComfyUI classes live here. Depth is log inverse Z (near=1),
normals are signed OpenGL (+Y up, +Z toward viewer), RGB is sRGB unless a name
explicitly says linear. All optical radii are pixels at a 2048px long edge.
Only the final filmic shoulder bounds accumulated HDR energy for display.
"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
import threading
import time
import uuid
import weakref

import cv2
import numpy as np
import torch
import torch.nn.functional as F

log = logging.getLogger(__name__)
CACHE_VERSION = 3
CONFIG_VERSION = 1
_AUX_RAM_ELEMENTS = 20_000_000
# default, minimum, maximum. Shared directly with the node and HTTP schemas.
PARAMETERS = {
    "exposure": (0.85, 0, 2.5),
    "threshold": (0.62, 0, 2),
    "radius": (160, 10, 800),
    "falloff": (1, 0.25, 2.5),
    "spatial_depth": (0.85, 0, 1),
    "halation": (0.18, 0, 1),
}
PRESETS = {
    "cinematic": {},
    "pro_mist": {
        "exposure": 0.45,
        "threshold": 0.72,
        "radius": 72,
        "falloff": 0.68,
        "spatial_depth": 0.92,
        "halation": 0.04
    },
    "film_halation": {
        "exposure": 0.66,
        "threshold": 0.58,
        "radius": 110,
        "falloff": 0.85,
        "spatial_depth": 0.78,
        "halation": 0.88,
        "glow_tint": "#fff1dc"
    },
    "atmospheric": {
        "exposure": 1.2,
        "threshold": 0.48,
        "radius": 420,
        "falloff": 1.85,
        "spatial_depth": 0.8,
        "halation": 0.12,
        "glow_tint": "#fff1dc"
    }
}
DEFAULT_CONFIG = {"version": CONFIG_VERSION, **{k: v[0] for k, v in PARAMETERS.items()}, "glow_tint": "#ffffff"}
CONFIG_SCHEMA = {"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
    "additionalProperties": False, "properties": {
        "version": {"type": "integer", "const": CONFIG_VERSION},
        "glow_tint": {"type": "string", "pattern": "^#[0-9a-fA-F]{6}$", "default": "#ffffff"},
        **{k: {"type": "number", "default": d, "minimum": lo, "maximum": hi} for k, (d, lo, hi) in PARAMETERS.items()}}}


# V2 keeps camera-space illumination independent of post-lens diffusion.
# Artistic lens families. Coefficients are illustrative, not fitted to a
# manufacturer's MTF or chromatic aberration measurements. Axial offsets
# are in normalized diopters, radial terms are fractional magnification.
LENS_MODELS = {
    "photo":   (( .41,-.24, .53), (-.096,0., .106), .45),
    "cine":    (( .14,-.07, .17), (-.085,0., .09), .25),
    "vintage": (( .83, .04,-.74), ( .123,0.,-.136), .85),
}
SCENE_DEFAULTS = dict(surface=.7, volume=.58, dispersion=.24, pins=[])
SCENE_CONFIG = {"lens_model":"photo", "source_mode":"highlights", **DEFAULT_CONFIG, **SCENE_DEFAULTS, "version": 2, "threshold": .4,
                "exposure": 1.05, "radius": 192, "halation": 0., "spatial_depth": .65, "dispersion": .48}


SCENE_SCHEMA = {
    **CONFIG_SCHEMA, "required": ["version", *SCENE_DEFAULTS],
    "properties": {
        **CONFIG_SCHEMA["properties"], "version": {"const": 2},
        "lens_model":{"enum":list(LENS_MODELS),"default":"photo"},
        "source_mode":{"enum":["highlights","lamps"],"default":"highlights"},
        **{k: {"type":"number","minimum":0,"maximum":1,"default":SCENE_CONFIG[k]}
           for k in ("surface","volume","dispersion")},
        "pins":{"type":"array","maxItems":8,"items":{"type":"array","minItems":3,"maxItems":3,
            "prefixItems":[{"type":"number","minimum":0,"maximum":1},
                           {"type":"number","minimum":0,"maximum":1},{"enum":[-1,1]}]}}
    }
}


def parse_config(glow_config="", config_source="interactive_json", preset="cinematic", **sliders):
    if config_source not in ("interactive_json", "panel_sliders"):
        raise ValueError("config_source must be interactive_json or panel_sliders")
    if preset not in PRESETS:
        raise ValueError(f"Unknown cinematic preset: {preset}")
    config = {**DEFAULT_CONFIG, **PRESETS[preset]}
    if config_source == "interactive_json":
        values = json.loads(glow_config) if glow_config and glow_config.strip() else {}
        if not isinstance(values, dict):
            raise ValueError("glow_config must be a JSON object")
    else:
        values = sliders  # JSON is deliberately not parsed in panel mode.
    scene = type(values.get("version")) is int and values.get("version") == 2
    if scene:
        if not SCENE_DEFAULTS.keys() <= values.keys():
            raise ValueError("V2 requires surface, volume, dispersion and pins")
        config = {**SCENE_CONFIG, **PRESETS[preset]}
        # Previously saved V2 files had only lamp-based lighting.
        config["source_mode"]=values.get("source_mode","lamps")
        if config["source_mode"] not in ("lamps","highlights"):
            raise ValueError("Unknown source mode")
        for key in ("surface","volume","dispersion"):
            v = values[key]
            if type(v) not in (int,float) or not 0 <= v <= 1:
                raise ValueError(f"Invalid {key}")
        pins = values["pins"]
        if not isinstance(pins,list) or len(pins)>8 or any(
            not isinstance(pin,list) or len(pin)!=3 or
            any(type(v) not in (float,int) or not 0 <= v <= 1 for v in pin[:2])
            or type(pin[2]) is not int or pin[2] not in (-1,1) for pin in pins):
            raise ValueError("Expected up to eight normalized [x,y,sign] pins")
    unknown = set(values) - set(config)
    if unknown:
        raise ValueError(f"Unknown glow_config fields: {sorted(unknown)}")
    config.update(values)
    if scene:
        if not isinstance(config["lens_model"],str) or config["lens_model"] not in LENS_MODELS:
            raise ValueError("Unsupported lens model")
        # Ignore the retired film-base control even when sent by legacy clients.
        config["halation"] = 0.
    if type(config["version"]) is not int or config["version"] != (2 if scene else CONFIG_VERSION):
        raise ValueError("Unsupported glow_config version (expected 1 or 2)")
    if not isinstance(config["glow_tint"], str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", config["glow_tint"]):
        raise ValueError("glow_tint must be #RRGGBB")
    for key, (_, lo, hi) in PARAMETERS.items():
        value = config[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not lo <= value <= hi:
            raise ValueError(f"{key} must be finite and in [{lo}, {hi}]")
        config[key] = float(value)
    return config


def image_array(image):
    if isinstance(image, torch.Tensor):
        if image.device.type != "cpu" or image.dtype != torch.float32:
            raise ValueError("100MP masters must be CPU float32 IMAGE tensors; use the float32 loader")
        image = image.detach().numpy()
    if image.ndim == 4:
        if len(image) != 1:
            raise ValueError("Cinematic glow processes one master at a time (batch must be 1)")
        image = image[0]
    if image.ndim != 3 or image.shape[-1] < 3 or image.dtype != np.float32:
        raise ValueError("Expected float32 HWC RGB")
    return image[..., :3]


def resize_float(arr, shape):
    """OpenCV float area/bilinear; no PIL, uint8 intermediate or source-size cap."""
    h, w = map(int, shape)
    if arr.shape[:2] == (h, w):
        return arr
    mode = cv2.INTER_AREA if h <= arr.shape[0] and w <= arr.shape[1] else cv2.INTER_LINEAR
    result = cv2.resize(arr, (w, h), interpolation=mode)
    return result[..., None] if arr.ndim == 3 and result.ndim == 2 else result


def proxy_shape(h, w, megapixels=2.0, max_edge=None):
    scale = min(1.0, math.sqrt(float(megapixels)*1e6/(h*w)))
    if max_edge:
        scale = min(scale, max_edge/max(h, w))
    return max(1, round(h*scale)), max(1, round(w*scale))


def float_downscale(image, megapixels=2.0):
    if megapixels <= 0 or not math.isfinite(megapixels):
        raise ValueError("megapixels must be positive and finite")
    h, w = image.shape[1:3]
    shape = proxy_shape(h, w, megapixels)
    if shape == (h, w):
        return image.to(dtype=torch.float32)
    # One bounded proxy per batch, never a full BCHW contiguous master.
    return torch.from_numpy(np.stack([resize_float(im.detach().cpu().float().numpy(), shape) for im in image]))


def srgb_to_linear(x):
    if isinstance(x, torch.Tensor):
        return torch.where(x <= .04045, x/12.92, ((x+.055).clamp_min(0)/1.055).pow(2.4))
    return np.where(x <= .04045, x/12.92, np.maximum((x+.055)/1.055, 0)**2.4).astype(np.float32)


def linear_to_srgb(x):
    if isinstance(x, torch.Tensor):
        return torch.where(x <= .0031308, x*12.92, 1.055*x.clamp_min(0).pow(1/2.4)-.055)
    return np.where(x <= .0031308, x*12.92, 1.055*np.maximum(x, 0)**(1/2.4)-.055).astype(np.float32)


def filmic_shoulder(x, amount=.8):
    """Identity below an adjustable shoulder, continuous derivative at its knee.

    amount=0 disables it, useful for linear compositing. Negative scene-linear
    values are preserved; accumulation is never clipped before this operation.
    """
    if amount <= 0:
        return x
    knee = 1.0 - .65*amount
    span = 1.0-knee
    if isinstance(x, torch.Tensor):
        return torch.where(x <= knee, x, knee+span*(-torch.expm1(-(x-knee).clamp_min(0)/span)))
    return np.where(x <= knee, x, knee+span*(-np.expm1(-np.maximum(x-knee, 0)/span))).astype(np.float32)


def luminance(x):
    return x[..., 0]*.2126 + x[..., 1]*.7152 + x[..., 2]*.0722


def fingerprint(image, params, *overrides):
    """Hash all samples including overrides, independent of tensor layout."""
    digest = hashlib.sha256(json.dumps(params, sort_keys=True, separators=(",", ":"), default=str).encode())
    for value in (image, *overrides):
        if value is None:
            digest.update(b"none")
            continue
        if isinstance(value, torch.Tensor):
            value = value.detach().cpu().float().numpy()
        digest.update(str((value.shape, value.dtype)).encode())
        if value.flags.c_contiguous:
            digest.update(memoryview(value).cast("B"))
        else:
            for block in np.nditer(value, flags=["external_loop", "buffered"],
                                   order="C", buffersize=262144):
                digest.update(block.tobytes())
    return digest.hexdigest()


@dataclass
class GlowContext:
    cache_key: str
    rgb: np.ndarray
    depth: np.ndarray
    normal: np.ndarray
    meta: dict


class GeometryCache:
    """Independent of ComfyUI execution caching, atomic disk writes, bounded LRU.

    Cache eviction only touches strict SHA256.npz files in our own directory.
    Contexts already held by a graph remain valid after eviction or clear().
    """
    def __init__(self, root, ram_bytes=320*1024**2, disk_bytes=1536*1024**2, disk_entries=16):
        self.root = Path(root)
        self.ram_bytes, self.disk_bytes, self.disk_entries = ram_bytes, disk_bytes, disk_entries
        self.ram, self.lock = OrderedDict(), threading.RLock()

    @staticmethod
    def size(ctx):
        return sum(v.nbytes for v in vars(ctx).values() if isinstance(v, np.ndarray))

    def _remember(self, ctx):
        self.ram[ctx.cache_key] = ctx
        self.ram.move_to_end(ctx.cache_key)
        while sum(self.size(v) for v in self.ram.values()) > self.ram_bytes and self.ram:
            self.ram.popitem(last=False)

    def get(self, key):
        if not re.fullmatch(r"[0-9a-f]{64}", key):
            return None
        with self.lock:
            if key in self.ram:
                self.ram.move_to_end(key)
                return self.ram[key]
            path = self.root / f"{key}.npz"
            if not path.is_file() or path.is_symlink():
                return None
            try:
                with np.load(path, allow_pickle=False) as data:
                    meta = json.loads(str(data["meta"]))
                    if meta.get("cache_version") != CACHE_VERSION:
                        return None
                    meta["config_schema"] = CONFIG_SCHEMA
                    meta["default_config"] = DEFAULT_CONFIG
                    meta["presets"] = PRESETS
                    ctx = GlowContext(key, *(data[k].astype(np.float32, copy=False) for k in ("rgb", "depth", "normal")), meta)
                os.utime(path, None)
                self._remember(ctx)
                return ctx
            except (ValueError, OSError, KeyError) as exc:
                log.warning("Ignoring damaged glow cache %s: %s", key, exc)
                return None

    def put(self, ctx):
        with self.lock:
            self.root.mkdir(parents=True, exist_ok=True)
            arrays = {k: v for k, v in vars(ctx).items() if isinstance(v, np.ndarray)}
            arrays["meta"] = np.asarray(json.dumps(ctx.meta, sort_keys=True))
            pending = self.root / f"{ctx.cache_key}.{uuid.uuid4().hex}.tmp"
            try:
                with open(pending, "wb") as handle:
                    np.savez_compressed(handle, **arrays)
                os.replace(pending, self.root / f"{ctx.cache_key}.npz")
            finally:
                pending.unlink(missing_ok=True)
            self._remember(ctx)
            self.prune()

    def prune(self):
        files = sorted((p for p in self.root.glob("*.npz") if re.fullmatch(r"[0-9a-f]{64}\.npz", p.name)
                        and p.is_file() and not p.is_symlink()), key=lambda p: p.stat().st_mtime, reverse=True)
        total = 0
        for i, p in enumerate(files):
            total += p.stat().st_size
            if i >= self.disk_entries or total > self.disk_bytes:
                p.unlink(missing_ok=True)

    def clear(self):
        with self.lock:
            self.ram.clear()
            removed = 0
            for path in self.root.glob("*.npz"):
                if re.fullmatch(r"[0-9a-f]{64}\.npz", path.name) and not path.is_symlink():
                    path.unlink(missing_ok=True)
                    removed += 1
            return removed


def smoothstep(x):
    if isinstance(x, torch.Tensor):
        t = x.clamp(0, 1)
    else:
        t = np.clip(x, 0, 1)
    return t*t*(3-2*t)


def basis(u, k):
    return .5+.5*torch.cos(math.pi*(5*u-k).clamp(-1, 1))


def soft_depth_weights(depth):
    return torch.stack([basis(depth, k) for k in range(6)])


def _nchw(arr, device):
    if arr.ndim == 2:
        arr = arr[..., None]
    return torch.from_numpy(np.ascontiguousarray(arr)).permute(2, 0, 1)[None].to(device)


def _hwc(t):
    return t[0].permute(1, 2, 0).detach().cpu().numpy()


def check_interrupted():
    try:
        from comfy.model_management import throw_exception_if_processing_interrupted
    except ImportError:
        return
    throw_exception_if_processing_interrupted()


def work_device():
    try:
        import comfy.model_management as mm
        device = mm.get_torch_device()
        if device.type == "cuda":
            mm.free_memory(768*1024**2, device)
        return device
    except ImportError:
        return torch.device("cuda" if torch.cuda.is_available() else "cpu")


def _box(x, radius):
    return cv2.boxFilter(x, cv2.CV_32F, (2*radius+1, 2*radius+1), borderType=cv2.BORDER_REPLICATE)


def guided_coefficients(guide, source, radius=4, eps=5e-4):
    """RGB guided filter (He et al.), O(N), full 3x3 color covariance solve.

    Coefficients are computed at analysis scale; tile evaluation is linear in
    full-res RGB and therefore follows subpixel photographic edges.
    """
    if source.ndim == 2:
        source = source[..., None]
    channels = source.shape[-1]
    mean_i = _box(guide, radius)
    mean_p = _box(source, radius).reshape(source.shape)
    covariance = np.empty((*guide.shape[:2], 3, 3), np.float32)
    for i in range(3):
        for j in range(i, 3):
            value = _box(guide[..., i]*guide[..., j], radius)-mean_i[..., i]*mean_i[..., j]
            covariance[..., i, j] = covariance[..., j, i] = value
        covariance[..., i, i] += eps
    cross = np.empty((*guide.shape[:2], 3, channels), np.float32)
    for i in range(3):
        product = _box(guide[..., i:i+1]*source, radius).reshape(source.shape)
        cross[..., i, :] = product-mean_i[..., i:i+1]*mean_p
    a = np.linalg.solve(covariance, cross).astype(np.float32)
    b = mean_p-(a*mean_i[..., :, None]).sum(-2)
    a = _box(a.reshape(*guide.shape[:2], 3*channels), radius).reshape(a.shape)
    b = _box(b, radius).reshape(b.shape)
    return a, b


def _sample(arr, bounds, full_shape):
    """Global pixel-center coordinates; identical values in every overlap."""
    y0, y1, x0, x1 = bounds
    h, w = full_shape
    mx = (np.arange(x0, x1, dtype=np.float32)+.5)*(arr.shape[1]/w)-.5
    my = (np.arange(y0, y1, dtype=np.float32)+.5)*(arr.shape[0]/h)-.5
    maps = np.meshgrid(mx, my)
    return cv2.remap(arr, maps[0], maps[1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)


def evaluate_guided(guide_tile, coefficients, bounds, full_shape):
    a, b = coefficients
    channels = b.shape[-1]
    at = _sample(a.reshape(*a.shape[:2], 3*channels), bounds, full_shape)
    at = at.reshape(*guide_tile.shape[:2], 3, channels)
    bt = _sample(b, bounds, full_shape).reshape(*guide_tile.shape[:2], channels)
    return (at*guide_tile[..., :, None]).sum(-2)+bt


def guided_upsample(guide_low, source, guide_full, radius=4, eps=5e-4):
    """Public verification helper; production evaluates these coefficients per tile."""
    h, w = guide_full.shape[:2]
    return evaluate_guided(guide_full, guided_coefficients(guide_low, source, radius, eps), (0, h, 0, w), (h, w))


def _tile_starts(length, tile, overlap):
    # Keep a regular global grid; final short tile avoids an irregular overlap.
    return list(range(0, max(1, length-overlap), tile-overlap))


def _auxiliary_buffer(shape):
    """Large diagnostic outputs are file-backed, separate from the master.

    Reopening after tile writes drops the writer's resident mapping. The returned
    float32 IMAGE is a normal writable copy-on-write tensor view. Its backing
    file is removed when the last tensor/numpy owner is released, including on
    Windows; no 16-bit/8-bit quantization is involved.
    """
    if np.prod(shape) < _AUX_RAM_ELEMENTS:
        return np.zeros(shape, np.float32), None
    import folder_paths
    root = Path(folder_paths.get_temp_directory()) / "comfdex_glow_work"
    root.mkdir(parents=True, exist_ok=True)
    # Recover only old orphan files after an abnormal process exit.
    for stale in root.glob("aux-*.bin"):
        if re.fullmatch(r"aux-[0-9a-f]{32}\.bin", stale.name) and not stale.is_symlink() and time.time()-stale.stat().st_mtime > 86400:
            try:
                stale.unlink()
            except OSError:
                pass  # still mapped by a live prompt
    path = root / f"aux-{uuid.uuid4().hex}.bin"
    return np.memmap(path, dtype=np.float32, mode="w+", shape=shape), path


def _close_aux(mapping, path):
    mapping.close()
    try:
        Path(path).unlink(missing_ok=True)
    except OSError as exc:
        log.warning("Could not remove released glow auxiliary buffer: %s", exc)


def _reopen_aux(arr, path):
    if path is None:
        return arr
    shape = arr.shape
    arr.flush()
    arr._mmap.close()
    result = np.memmap(path, dtype=np.float32, mode="c", shape=shape)
    weakref.finalize(result, _close_aux, result._mmap, path)
    return result


class _AuxiliaryOutput:
    """Own a staging map until completion, also clean up after cancellation."""
    def __init__(self, shape):
        self.array, self.path = _auxiliary_buffer(shape)
        self.shape = shape

    def release_written_pages(self):
        if self.path is not None:
            self.array.flush()
            self.array._mmap.close()
            self.array = np.memmap(self.path, dtype=np.float32, mode="r+", shape=self.shape)
        return self.array

    def finish(self):
        result = _reopen_aux(self.array, self.path)
        self.path = None  # lifetime now belongs to the returned tensor/array
        self.array = None
        return result

    def __del__(self):
        if getattr(self, "path", None) is not None:
            try:
                _close_aux(self.array._mmap, self.path)
            except (OSError, AttributeError):
                pass


def tiled_apply(image, processor, tile_size=1024, overlap=128, progress=None, auxiliary=True, diagnostics=None):
    """Compute overlaps independently, copying only exact valid samples.

    128px of extra context covers extrema, weighted boxes, aperture and
    normal derivatives. No feather arithmetic on untouched source samples.
    """
    src = image_array(image)
    h, w = src.shape[:2]
    tile_size = max(256, int(tile_size))
    overlap = min(int(overlap), tile_size//3)
    out = np.zeros((h, w, 3), np.float32)
    delta_owner = _AuxiliaryOutput((h, w, 3)) if auxiliary else None
    occ_owner = _AuxiliaryOutput((h, w, 1)) if auxiliary else None
    delta = delta_owner.array if auxiliary else None
    occlusion = occ_owner.array if auxiliary else None
    xs, ys = _tile_starts(w, tile_size, overlap), _tile_starts(h, tile_size, overlap)
    done, total = 0, len(xs)*len(ys)
    if diagnostics is not None:
        diagnostics.update(max_overlap_disagreement=0.0, tiles=total)
    for y in ys:
        for x in xs:
            check_interrupted()
            y1, x1 = min(h, y+tile_size), min(w, x+tile_size)
            # Context is additional to blending overlap, and is discarded.
            bounds = (max(0, y-128), min(h, y1+128), max(0, x-128), min(w, x1+128))
            by, ey, bx, ex = bounds
            master, glow, occ = processor(src[by:ey, bx:ex], bounds, (h, w))
            crop = (slice(y-by, y1-by), slice(x-bx, x1-bx))
            valid = master[crop]
            dst = out[y:y1, x:x1]
            if diagnostics is not None:
                for rows, cols in ((overlap if y else 0, x1-x), (y1-y, overlap if x else 0)):
                    if rows and cols:
                        err = np.max(np.abs(dst[:rows, :cols]-valid[:rows, :cols]))
                        diagnostics["max_overlap_disagreement"] = max(diagnostics["max_overlap_disagreement"], float(err))
            dst[:] = valid
            if auxiliary:
                delta[y:y1, x:x1] = glow[crop]
                occlusion[y:y1, x:x1, 0] = occ[crop].reshape(y1-y, x1-x)
            done += 1
            if progress:
                progress(.35+.65*done/total, "100MP optical tiles")
        # Flush and unmap written stripes, otherwise the OS counts every dirty
        # mapped page in RSS until the complete 100MP render ends.
        if auxiliary:
            delta = delta_owner.release_written_pages()
            occlusion = occ_owner.release_written_pages()
    return out, delta_owner.finish() if auxiliary else None, occ_owner.finish() if auxiliary else None


def _mean(t, r):
    n = 2*r+1
    x = F.avg_pool2d(F.pad(t, (r, r, 0, 0), "replicate"), (1, n), 1)
    return F.avg_pool2d(F.pad(x, (0, 0, r, r), "replicate"), (n, 1), 1)


def _dot(a, b):
    v = a*b
    return v[:, :1]+v[:, 1:2]+v[:, 2:3]


def _lum(v):
    return v[:, :1]*.2126+v[:, 1:2]*.7152+v[:, 2:3]*.0722


def _gradient(t):
    p = F.pad(t, (1, 1, 1, 1), "replicate")
    return torch.cat((p[:, :, 1:-1, 2:]-p[:, :, 1:-1, :-2],
                      p[:, :, :-2, 1:-1]-p[:, :, 2:, 1:-1]), 1)*.5


def unmix(light, u, r=12):
    """Local linear guidance and radiance conservation at master resolution.

    The trace regularized RGB regression is exact on a single colour line.
    Stable endpoints vote through two separable boxes. If one side is
    unsupported, continuously revert to the measured single surface.
    """
    mean = _mean(torch.cat((light, u), 1), 2)
    rgb, z = mean[:, :3], mean[:, 3:]
    cross = _mean(torch.cat((light*u, _dot(light, light)), 1), 2)
    a = (cross[:, :3]-rgb*z)/((cross[:, 3:]-_dot(rgb, rgb)).clamp_min(0)+.0005)
    coeff = _mean(torch.cat((a, z-_dot(a, rgb)), 1), 2)
    guided = (coeff[:, 3:]+_dot(coeff[:, :3], light)).clamp(0, 1)

    pair = torch.cat((u, -u), 1)
    mx = F.max_pool2d(pair, (1, 2*r+1), 1, (0, r))
    mx = F.max_pool2d(mx, (2*r+1, 1), 1, (r, 0))
    hi, lo = mx[:, :1], -mx[:, 1:]
    spread = hi-lo
    tolerance = .012+.15*spread
    def endpoint(distance):
        weight = smoothstep(1-distance/tolerance).square()
        avg = _mean(torch.cat((light*weight, weight), 1), r)
        return avg[:, :3]/avg[:, 3:].clamp_min(1e-7), avg[:, 3:]
    near, wn = endpoint(hi-u)
    far, wf = endpoint(u-lo)
    support = smoothstep(torch.minimum(wn, wf)/.055)
    band = smoothstep((spread-.035)/.075)*support
    diff = far-near
    energy = _dot(diff, diff)
    tau_rad = (_dot(light-near, diff)/(energy+1e-8)).clamp(0, 1)
    tau_depth = ((hi-guided)/spread.clamp_min(1e-5)).clamp(0, 1)
    tau = torch.lerp(tau_depth, tau_rad, energy/(energy+.0004))
    return (torch.lerp(light, near, band), torch.lerp(light, far, band),
            torch.lerp(guided, hi, band), torch.lerp(guided, lo, band), tau)


def emit(light, threshold):
    y = _lum(light)
    excess = y-threshold
    power = torch.maximum(excess, (excess+.08).clamp(0, .16).square()/.32)
    rgb = light*(power/y.clamp_min(1e-6))
    peak = power*smoothstep((y-max(.65, threshold))/.3)
    return torch.cat((rgb, peak), 1)


def attribute(light, surfaces, config):
    near, far, hi, lo, tau = surfaces
    t, s = config["threshold"], config["spatial_depth"]
    obs = emit(light, t)
    return (torch.lerp(obs, emit(near, t), s)*(1-tau),
            torch.lerp(obs, emit(far, t), s)*tau)


def _gauss(x, sigma, r=6):
    weights = [math.exp(-.5*(i/sigma)**2) for i in range(-r, r+1)]
    total = sum(weights)
    for axis, pad in ((3, (r, r, 0, 0)), (2, (0, 0, r, r))):
        padded = F.pad(x, pad, "replicate")
        out = torch.zeros_like(x)
        for i, weight in enumerate(weights):
            out.add_(padded.narrow(axis, i, x.shape[axis]), alpha=weight/total)
        x = out
    return x


def optical_pyramid(src, radius, falloff, broad=None):
    """Unit-energy PSF. At falloff 1 equal energy per log annulus
    approximates 1/r². Channels 3 and 4 carry depth moment and film-base exposure.
    """
    plan = [2**((1-1/falloff)*i*.65) for i in range(7)]
    acc = torch.zeros_like(src)
    shape = src.shape[-2:]
    scale = 1
    for i, weight in enumerate(plan):
        sigma = max(.55, radius*2**(i-6))
        while sigma/scale > 2 and max(src.shape[-2:]) > 1:
            src = F.avg_pool2d(src, 2, 2, ceil_mode=True, count_include_pad=False)
            scale *= 2
        blurred = _gauss(src, sigma/scale)
        if scale > 1:
            blurred = F.interpolate(blurred, size=shape, mode="bilinear", align_corners=False)
        acc[:, :4].add_(blurred[:, :4], alpha=weight/sum(plan))
        if i == 5 and broad is not None:
            broad.append(blurred[:,:4])
        if i == 3:
            acc[:, 4:] = blurred[:, 4:]
    return acc


def aperture(hi, lo, tau, center, width):
    # Leave shallow relief within the monocular uncertainty interval unoccluded.
    # Interpolate two Gaussian variances: RMS CoC = sqrt(.55²+(width*j)²).
    def blocker(u, coverage):
        jump = 1-torch.exp2(-3*(u-center).clamp_min(0))
        opacity = coverage*smoothstep((jump-.075)/.15)
        return torch.cat((opacity*(1-jump.square()), opacity*jump.square()), 1)
    b = blocker(hi, 1-tau)+blocker(lo, tau)
    return (_gauss(b[:, :1], .55, 2)+_gauss(b[:, 1:], math.hypot(.55, width),
                                            min(20, math.ceil(3*math.hypot(.55, width))))).clamp(0, 1)


def grazing(normals, light, incoming):
    # Signed OpenGL frame: +Y up, +Z toward the camera.
    detail = _gradient(_lum(light)-_mean(_lum(light), 2))
    n = F.normalize(normals-torch.cat((detail*.65, torch.zeros_like(detail[:, :1])), 1), dim=1)
    direction = F.normalize(incoming, dim=1, eps=1e-5)
    return _dot(n, direction).clamp_min(0)*(1-n[:, 2:].clamp(0, 1))**3


class OpticalRenderer:
    """Two bounded passes. Pool AFTER unmixing, on a fixed master lattice.
    Global PSFs see every light source, even many tiles outside the receiver.
    """
    def __init__(self, src, ctx, cfg, device):
        self.src, self.cfg, self.device = src, cfg, device
        self.shape = h, w = src.shape[:2]
        self.step = max(1, math.ceil(max(math.sqrt(h*w/2e6), max(h, w)/2048)))
        self.r = min(36, max(12, round(12*max(h/ctx.depth.shape[0], w/ctx.depth.shape[1]))))
        self.geometry = _nchw(np.dstack((ctx.depth, ctx.normal)), device).contiguous()
        self.tint = srgb_to_linear(torch.tensor(list(bytes.fromhex(cfg["glow_tint"][1:])),
                                                device=device).view(1, 3, 1, 1)/255)

    def grid(self, bounds, stride=1):
        y, ey, x, ex = bounds
        h, w = self.shape
        def axis(a, b, n):
            return (torch.arange(a, b, device=self.device, dtype=torch.float32)+.5)*(2/(math.ceil(n/stride)*stride))-1
        yy, xx = torch.meshgrid(axis(y, ey, h), axis(x, ex, w), indexing="ij")
        return torch.stack((xx, yy), -1)[None]

    def surface(self, tile, bounds):
        base = _nchw(tile, self.device).contiguous()
        light = srgb_to_linear(base)
        geometry = F.grid_sample(self.geometry, self.grid(bounds), padding_mode="border", align_corners=False)
        return base, light, geometry[:, 1:], unmix(light, geometry[:, :1], self.r)

    def prepare(self, progress):
        h, w = self.shape
        s = self.step
        ny, nx = math.ceil(h/s), math.ceil(w/s)
        stride = max(1, 1024//s)
        fields = torch.empty((6, 5, ny, nx), device=self.device, dtype=torch.float32)
        for y in range(0, ny, stride):
            for x in range(0, nx, stride):
                check_interrupted()
                ey, ex = min(ny, y+stride), min(nx, x+stride)
                y0, x0 = max(0, y*s-96), max(0, x*s-96)
                y1, x1 = min(h, ey*s+96), min(w, ex*s+96)
                _, light, _, pair = self.surface(self.src[y0:y1, x0:x1], (y0, y1, x0, x1))
                a, b = attribute(light, pair, self.cfg)
                # Convolve the first moment too: light at a stratum boundary
                # keeps its physical Z instead of snapping to either center.
                a = torch.cat((a[:, :3], _lum(a)*pair[2], a[:, 3:]), 1)
                b = torch.cat((b[:, :3], _lum(b)*pair[3], b[:, 3:]), 1)
                for k in range(6):
                    layer = a*basis(pair[2], k)+b*basis(pair[3], k)
                    layer = layer[:, :, y*s-y0:ey*s-y0, x*s-x0:ex*s-x0]
                    if s > 1:
                        layer = F.avg_pool2d(layer, s, s, ceil_mode=True, count_include_pad=False)
                    fields[k:k+1, :, y:ey, x:ex] = layer
                if progress:
                    progress(.24*(y*nx+(ey-y)*ex)/(ny*nx), "Radiance attribution")
        radius = self.cfg["radius"]*max(h, w)/(2048*s)
        for k in range(6):
            check_interrupted()
            fields[k:k+1] = optical_pyramid(fields[k:k+1], radius, self.cfg["falloff"])
            if progress:
                progress(.24+.11*(k+1)/6, "Optical strata")
        total = fields.sum(0, keepdim=True)
        self.dir = _gradient(_lum(total))*radius
        self.fields = fields

    def render(self, tile, bounds, shape):
        base, light, normal, (_, _, hi, lo, tau) = self.surface(tile, bounds)
        grid = self.grid(bounds, self.step)
        def sample(t):
            return F.grid_sample(t, grid, padding_mode="border", align_corners=False)
        receiver = torch.lerp(hi, lo, tau)
        axial = torch.zeros_like(receiver)
        cfg = self.cfg
        depth = cfg["spatial_depth"]
        width = min(6., max(1.25, max(shape)*.0016))
        total, hidden = torch.zeros_like(light), torch.zeros_like(light)
        warm = light.new_tensor([1., .24, .055]).view(1, 3, 1, 1)*cfg["halation"]
        for k in reversed(range(6)):
            field = sample(self.fields[k:k+1])
            flux = field[:, :3]*self.tint+field[:, 4:]*warm
            total += flux
            if depth:
                power = _lum(field)
                center = (field[:, 3:4]+1e-6*(k/5))/(power+1e-6)
                # The signed axial moment uses relative separation. Sources
                # behind the receiver have negative viewer-space Z.
                dz = center-receiver
                axial += power*torch.sign(dz)*(1-torch.exp2(-3*dz.abs()))
                hidden += flux*aperture(hi, lo, tau, center, width)
        rim = grazing(normal, light, torch.cat((sample(self.dir), axial), 1))
        # Six percent of the lens scatter takes place after the aperture.
        delta = (total-depth*(.94-.52*rim)*hidden).clamp_min(0)*cfg["exposure"]
        headroom = (1-light).clamp_min(1e-6)
        result = light-headroom*torch.expm1(-delta/headroom)
        master = torch.where(delta > 0, linear_to_srgb(result), base)
        occ = depth*_lum(hidden)/_lum(total).clamp_min(1e-8)
        return _hwc(master), _hwc(delta), _hwc(occ)


def scene_sources(rgb, depth):
    """Rank compact bright regions against their local surround, including dim practicals.
    Store normalized positions, log depth, strength, linear chromaticity and peak Y.
    """
    h, w = depth.shape
    shape = proxy_shape(h, w, .48, 800)
    lin = srgb_to_linear(np.clip(resize_float(rgb, shape), 0, 1))
    y = luminance(lin)
    base = cv2.GaussianBlur(y, (0, 0), max(2., max(shape)*.023))
    mask = ((y > .19) & (y > base*1.4+.055)).astype(np.uint8)
    _, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
    candidates = []
    for i in (1+np.argsort(stats[1:, 4])[::-1][:256]):
        x0, y0, dx, dy, area = stats[i]
        if area < 3:
            continue
        sy, sx = np.where(labels[y0:y0+dy, x0:x0+dx] == i)
        sy += y0
        sx += x0
        lum = y[sy, sx]
        peak = float(np.percentile(lum, 95))
        gain = float(np.mean(lum/(.05+base[sy, sx])))
        fill = area/(dx*dy)
        # Tiny hard speculars still contribute to lens scatter but cast little light.
        coverage = min(1., np.sqrt(area / max(4., y.size*.00055)))
        power = float(coverage*min(1., gain/4)*min(1., peak/.44)*min(1., fill/.35))
        if power < .105:
            continue
        j = np.argmin((sx-np.average(sx, weights=lum))**2+(sy-np.average(sy, weights=lum))**2)
        u, v = (sx[j]+.5)/shape[1], (sy[j]+.5)/shape[0]
        color = lin[sy, sx].mean(0)
        color = .12+.88*color/max(float(color.max()), .001)
        z = np.median(depth[((sy+.5)*h/shape[0]).astype(int), ((sx+.5)*w/shape[1]).astype(int)])
        candidates.append([float(u), float(v), float(z), power, *map(float, color), peak])
    selected = []
    for row in sorted(candidates, key=lambda c: -c[3]):
        if selected and row[3] < selected[0][3]*.70:
            break
        if all(math.hypot((p[0]-row[0])*w, (p[1]-row[1])*h) > .055*max(w,h) for p in selected):
            selected.append(row)
        if len(selected) == 8:
            break
    return selected


def active_lights(ctx, cfg):
    h,w = ctx.depth.shape
    pins = cfg["pins"]
    rows = []
    for u,v,sign in pins:
        if sign < 0:
            continue
        i,j = min(h-1,int(v*h)), min(w-1,int(u*w))
        c = srgb_to_linear(np.clip(ctx.rgb[i,j],0,1))
        c = .12+.88*c/max(float(c.max()),.001) if c.max()>.01 else np.ones(3)
        rows.append([u,v,float(ctx.depth[i,j]),1.,*map(float,c),3.])
    if not rows:
        rows = ctx.meta.get("lights", [])
    for u,v,z,p,r,g,b,y in rows:
        if any(t<0 and math.hypot((u-x)*w,(v-a)*h) < .05*max(h,w) for x,a,t in pins):
            continue
        power = p*float(smoothstep((y-cfg["threshold"]+.17)/.21))
        if power > 0:
            yield u,v,z,power,r,g,b


def _uv(h,w,device):
    yy,xx = torch.meshgrid(*[(torch.arange(n,device=device,dtype=torch.float32)+.5)/n
                             for n in (h,w)],indexing="ij")
    return torch.stack([xx,yy],0)[None]


def _lookup(field, uv):
    return F.grid_sample(field, (uv*2-1).permute(0,2,3,1), padding_mode="border",align_corners=False)


def scene_emit(light, threshold):
    """Proportional soft knee, including the low-light end of the scale.
    The old fixed knee yielded a positive intercept as luminance approached 0.
    """
    y = _lum(light)
    knee = max(.00001, min(.08, .32*threshold))
    excess = y - threshold
    power = torch.maximum(excess, (excess+knee).clamp(0, 2*knee).square()/(4*knee))
    # A dark pixel can never emit more than its original linear energy.
    return light * (torch.minimum(power, y) / y.clamp_min(1e-8))


def _occlusion(gap, strength):
    # At maximum, even small separations matter. Keep a continuous penumbra.
    return (strength*(2-strength))*smoothstep((gap-(.045-.035*strength))/(.21-.155*strength))


def _moment(rgb, z):
    return torch.cat((rgb, _lum(rgb)*z), 1)


def _axial_psf(rgb, z, cfg, edge):
    """Scatter each source sample BEFORE summation. A two-kernel quadrature
    matches channel-specific defocus variance and preserves integrated flux.
    Near/far relative to mid-depth reverse the colour of the out-of-focus halo.
    """
    strength = cfg["dispersion"]
    if strength == 0:
        return _moment(rgb, z)
    axial = rgb.new_tensor(LENS_MODELS[cfg.get("lens_model","photo")][0]).view(1,3,1,1)
    # Inverse distance is linear in diopters. Normalize on the focus plane.
    defocus = (torch.exp2((z-.5)*3)-1).clamp(-.68,.68)
    fraction = (defocus + axial).square().clamp(0,1)*strength
    soft = rgb*fraction
    return _moment(rgb-soft,z) + _gauss(_moment(soft,z),max(.65,3.6*edge/2048),10)


def _radial_psf(lens, uv, shape, cfg, fringe=None):
    """Five wavelengths of scattered light only. Inverse sampling puts
    long wavelengths outside the highlight for positive radial distortion."""
    strength = cfg["dispersion"]
    centre = _lookup(lens,uv)[:,:3]
    if strength == 0:
        return centre
    h,w = shape
    model = cfg.get("lens_model","photo")
    _, scale, cubic = LENS_MODELS[model]
    xy = uv-.5
    distance = xy * uv.new_tensor([w,h]).view(1,2,1,1)
    r2 = (distance**2).sum(1,keepdim=True)*(4/(w*w+h*h))
    if model == "cine":
        xy = torch.cat((.39+.17*xy[:,:1], .065*xy[:,1:]),1)
    else:
        xy = xy + uv.new_tensor([.135,.055]).view(1,2,1,1)
    shift = xy*(1+cubic*r2)*strength
    red, blue = shift*scale[0], shift*scale[2]
    bands = torch.cat((_lookup(lens,uv+red)[:,:1],centre[:,1:2],
                       _lookup(lens,uv+blue)[:,2:3]),1)
    result = torch.lerp(centre,bands,.88*math.sqrt(strength))
    if fringe is not None:
        # A shorter offset for the tight octave keeps the spectrum attached
        # to the light. Subtract its local pedestal to avoid a coloured veil.
        core = _lookup(fringe,uv)[:,:3]
        warm = _lookup(fringe,uv+.52*red)[:,:3]
        cool = _lookup(fringe,uv+.52*blue)[:,:3]
        amber = _lookup(fringe,uv+.26*red)[:,1:2]
        cyan = _lookup(fringe,uv+.26*blue)[:,1:2]
        green = (.19*amber+.10*cyan if model=="vintage" else .26*amber+.34*cyan)
        spectrum = torch.cat((warm[:,:1],green,cool[:,2:3]),1)
        result += (spectrum-core).clamp_min(0)*(.74*math.sqrt(strength))
    return result


def _broad_moment(field, sigma):
    # Independent scene scale, never tied to the optical radius.
    while sigma > 2 and max(field.shape[-2:]) > 1:
        field=F.avg_pool2d(field,2,2,ceil_mode=True,count_include_pad=False)
        sigma/=2
    return _gauss(field,max(sigma,.55))


def scene_transport(ctx, cfg, device):
    """Screen-space shadow horizon plus single scattering along the camera ray.
    Inverse Z varies linearly in screen coordinates. For a light at t=1, a
    blocker at t sets a minimum receiver inverse Z for the light to be visible.
    One march thus tests every volume sample, including the surface endpoint.
    """
    h,w = ctx.depth.shape
    sh,sw = proxy_shape(h,w,.42,768)
    uv = _uv(sh,sw,device)
    geometry = _nchw(np.dstack((ctx.depth,ctx.normal)),device)
    geom = _lookup(geometry,uv)
    iz = torch.exp2(3*geom[:,:1])
    normal = F.normalize(geom[:,1:],dim=1)
    def vector(x,y):
        return uv.new_tensor([x,y]).view(1,2,1,1)
    fx,fy = ctx.meta.get("focal", [max(w,h)/w,max(w,h)/h])
    def ray(pos):
        xy = (pos-.5)/vector(fx,-fy)
        return torch.cat((xy,-torch.ones_like(xy[:,:1])),dim=1)
    view = ray(uv)
    surface, fog = torch.zeros_like(normal),torch.zeros_like(normal)
    blocked, mass = torch.zeros_like(iz),torch.zeros_like(iz)
    for x,y,z,power,r,g,b in active_lights(ctx,cfg):
        check_interrupted()
        pos = vector(x,y)
        li = 2**(3*z)
        source = ray(pos)
        color = uv.new_tensor([r,g,b]).view(1,3,1,1)*power
        # Sample a finite luminous disk instead of extruding a single hard
        # shadow silhouette through every volume sample.
        horizons = []
        for ox, oy in ((0,0), (1,0), (-1,0), (0,1), (0,-1)):
            target = pos + vector(ox/sw,oy/sh)*(.014*max(sw,sh))
            horizon = torch.zeros_like(iz)
            for i in range(1,17):
                t = i/17
                sample = torch.exp2(3*_lookup(geometry[:,:1],torch.lerp(uv,target,t)))
                horizon = torch.maximum(horizon,(sample*.93-li*t)/(1-t))
            horizons.append(horizon)
        horizon = torch.cat(horizons,1)
        def visibility(inv):
            return 1-_occlusion((horizon/inv-1)*.65,cfg["spatial_depth"]).mean(1,keepdim=True)
        vis = visibility(iz)
        d = source-view*(li/iz)
        dist2 = _dot(d,d)
        cos = _dot(normal,F.normalize(d,dim=1))
        incidence = ((cos+.22)/1.22).clamp(0,1)
        weight = power/(1+dist2*12)
        mass += weight
        blocked += weight*(1-vis)
        surface += color*vis*incidence/(1+dist2*16)**1.4
        # Integrate to the first visible surface. Importance sample near the
        # source plane. A foreground object stops the ray at its own depth.
        reach = torch.minimum(li/iz,torch.full_like(iz,1.75))
        end = torch.atan((reach-1)/.16)
        step = (end+math.atan(1/.16))/8
        for j in range(8):
            a = step*(j+.5)-math.atan(1/.16)
            q = torch.tan(a)
            s = 1+.16*q
            ds = .16*(1+q*q)*step
            d = source-view*s
            dist2 = _dot(d,d)
            mu = _dot(F.normalize(d,dim=1),F.normalize(view,dim=1)).clamp(-1,1)
            phase = .84/(1.16-.8*mu).pow(1.5)
            trans = torch.exp(-.48*(s+torch.sqrt(dist2)))
            fog += color*visibility(li/s)*ds*trans*phase/(1+dist2*72)**1.65
    # Narrow spatial filtering softens depth uncertainty without a binary matte.
    return _gauss(torch.cat((surface,fog,blocked/mass.clamp_min(1e-6),geom[:,:1]),1),1.25,4)


def highlight_transport(field, ctx, cfg):
    """Estimate the bright region's depth and direction from its radiance
    moment. Trace toward the local energy centroid without any detected lamps.
    """
    h,w=ctx.depth.shape
    sh,sw=proxy_shape(h,w,.42,768)
    uv=_uv(sh,sw,field.device)
    geo=_lookup(_nchw(np.dstack((ctx.depth,ctx.normal)),field.device),uv)
    z,n=geo[:,:1],F.normalize(geo[:,1:],dim=1)
    src=_lookup(field,uv)
    y=_lum(src)
    dz=(src[:,3:4]-y*z)/(y+1e-7)
    sigma=max(sh,sw)*96/2048
    xy=_gradient(y)*sigma/(y+1e-6)
    direction=F.normalize(torch.cat((xy,dz+.08),1),dim=1,eps=1e-5)
    incidence=(_dot(n,direction)+.18).clamp(0,1)
    # The brightness gradient estimates the emitter centroid. Sample a
    # finite footprint around it. A single depth outlier can block one path,
    # but cannot erase the radiance of every other part of a window.
    scale = field.new_tensor([sigma/sw,sigma/sh]).view(1,2,1,1)
    travel = xy / (xy.norm(dim=1,keepdim=True)/2.5).clamp_min(1)
    center = uv + travel * scale * field.new_tensor([1,-1]).view(1,2,1,1)
    iz = torch.exp2(3*z)
    tau = 1.45*(1.45-1.1*z)
    total = torch.zeros_like(z)
    lost = torch.zeros_like(z)
    air = torch.zeros_like(z)
    strength = cfg["spatial_depth"]
    for i in range(9):
        dx,dy=i%3-1,i//3-1
        offset = field.new_tensor([dx,dy]).view(1,2,1,1)
        pos = (center + .72*scale*offset).clamp(0,1)
        emitter = _lookup(field,pos)
        energy = _lum(emitter)
        weight = energy * ((2-abs(dx))*(2-abs(dy)))
        li = torch.exp2(3*(emitter[:,3:4]/(energy+1e-7)).clamp(0,1))
        horizon = torch.zeros_like(z)
        if strength > 0:
            for k in range(1,11):
                t = k/11
                sample = torch.exp2(3*_lookup(z,torch.lerp(uv,pos,t)))
                horizon = torch.maximum(horizon,(.93*sample-li*t)/(1-t))
        # The surface sees the visible fraction of the emitter. The part
        # of the scattering column in front of the blocker still receives
        # light. Integrate extinction only up to that point.
        loss = _occlusion((horizon/iz-1)*.65,strength)
        visible = (iz/horizon.clamp_min(1.e-6)).clamp_max(1)
        length = 1 - strength*(1-visible)
        total += weight
        lost += weight*loss
        air += weight*(-torch.expm1(-tau*length))
    occ = lost/total.clamp_min(1.e-8)
    lit = src[:,:3]*(1-occ)*incidence*4
    fog = src[:,:3]*(air/total.clamp_min(1.e-8))*4.15
    return _gauss(torch.cat((lit,fog,occ,z),1),1.25,4)


class SceneRenderer:
    def __init__(self,src,ctx,cfg,device):
        self.src,self.ctx,self.cfg,self.device = src,ctx,cfg,device
        self.tint = srgb_to_linear(torch.tensor(list(bytes.fromhex(cfg["glow_tint"][1:])),
                                      device=device).view(1,3,1,1)/255)

    def prepare(self,progress):
        h,w = self.src.shape[:2]
        cfg = self.cfg
        highlights=cfg.get("source_mode")=="highlights"
        if not highlights:
            self.scene = scene_transport(self.ctx,cfg,self.device)
        if progress:
            progress(.19,"Volumetric scattering")
        # Extract before pooling so subpixel highlights retain their energy.
        s = max(1,math.ceil(max(math.sqrt(h*w/2e6), max(h,w)/2048)))
        self.step = s
        ny,nx = math.ceil(h/s),math.ceil(w/s)
        field = torch.empty((1,3,ny,nx),device=self.device)
        stride = max(1,1024//s)
        for y in range(0,ny,stride):
            for x in range(0,nx,stride):
                check_interrupted()
                ey,ex=min(ny,y+stride),min(nx,x+stride)
                tile = _nchw(self.src[y*s:ey*s,x*s:ex*s],self.device)
                e = scene_emit(srgb_to_linear(tile),cfg["threshold"])
                if s>1:
                    e = F.avg_pool2d(e,s,s,ceil_mode=True,count_include_pad=False)
                field[:,:,y:ey,x:ex] = e
        uv = _uv(ny,nx,self.device)
        z=_lookup(_nchw(self.ctx.depth,self.device),uv)
        edge=max(h,w)/s
        if highlights:
            broad = _broad_moment(_moment(field,z),96*edge/2048)
            self.scene = highlight_transport(broad,self.ctx,cfg)
        else:
            # A narrow source boost separates practical lights from equally bright fabric.
            boost = torch.zeros_like(field[:,:1])
            for u,v,_,power,*_ in active_lights(self.ctx,cfg):
                d = (uv-uv.new_tensor([u,v]).view(1,2,1,1))*uv.new_tensor([w,h]).view(1,2,1,1)/max(w,h)
                boost = torch.maximum(boost,power*torch.exp(-d.square().sum(1,keepdim=True)/.0008))
            field *= .68+3.6*boost
            for u,v,sign in cfg["pins"]:
                p = uv.new_tensor([u,v]).view(1,2,1,1)
                d = ((uv-p)*uv.new_tensor([w,h]).view(1,2,1,1)/max(w,h)).square().sum(1,keepdim=True).sqrt()
                if sign < 0:
                    field *= smoothstep((d-.024)/.026)
        axial = _axial_psf(field,z,cfg,edge)
        self.fringe = _gauss(axial,max(.75,6*edge/2048),10) if cfg["dispersion"] else None
        self.lens = optical_pyramid(axial,cfg["radius"]*edge/2048,cfg["falloff"])
        # Lens scatter comes from the visible photograph, after occlusion.
        # Never project a scene shadow or receiver mask onto this PSF.
        if progress:
            progress(.35,"Lens diffusion")

    def render(self,tile,bounds,shape):
        base = _nchw(tile,self.device)
        lin = srgb_to_linear(base)
        h,w = shape
        y,ey,x,ex = bounds
        ys,xs = torch.meshgrid(torch.arange(y,ey,device=self.device,dtype=torch.float32),
                               torch.arange(x,ex,device=self.device,dtype=torch.float32),indexing="ij")
        def pair(a,b):
            return base.new_tensor([a,b]).view(1,2,1,1)
        uv = (torch.stack((xs,ys),0)[None]+.5)/pair(w,h)
        cfg = self.cfg
        scene = _lookup(self.scene,uv)
        p = uv*pair(w,h)/(self.step*pair(self.lens.shape[3],self.lens.shape[2]))
        occ = scene[:,6:7]
        # Distinguish camera scatter from the wider scene veil. Use local
        # receiver depth and the radiance-weighted emitter depth at this
        # pixel, never a displaced shadow silhouette. The low-key response
        # is a photographic approximation, not a metric extinction estimate.
        moment = _lookup(self.lens,p)
        power = _lum(moment)
        gap = (power*scene[:,7:8]-moment[:,3:4])/(power+1.e-6)
        separation = 1-torch.exp(-5*gap.clamp_min(0))
        dark = (.14/(.14+_lum(lin))).square()
        strength = cfg["spatial_depth"]
        optical_depth = strength*(2-strength)*dark*(2.1 + 2.3*separation)
        transmission = torch.exp(-optical_depth)
        veil = .035+.965*transmission
        lens = _radial_psf(self.lens,p,(h,w),cfg,self.fringe)*self.tint
        bounce = scene[:,:3]*(lin+.035)*(.85*cfg["surface"])
        mist = scene[:,3:6]*(.105*cfg["volume"])
        mist *= transmission
        lens *= veil
        delta = (lens+(bounce+mist)*self.tint)*cfg["exposure"]
        occ = 1-(1-occ)*veil
        room = (1-lin).clamp_min(1e-6)
        result = lin-room*torch.expm1(-delta/room)
        master = torch.where(delta>0,linear_to_srgb(result),base)
        return _hwc(master),_hwc(delta),_hwc(occ)


@torch.inference_mode()
def cinematic_glow(image, ctx, config=None, tile_size=1024, device=None, progress=None, diagnostics=None):
    src = image_array(image)
    cfg = {**DEFAULT_CONFIG, **(config or {})}
    device = torch.device(device or work_device())
    check_interrupted()

    def run(target, size):
        renderer = (SceneRenderer if cfg["version"] == 2 else OpticalRenderer)(src, ctx, cfg, target)
        renderer.prepare(progress)
        if diagnostics is not None:
            diagnostics.update(gpu_tiled_guided_filter=target.type == "cuda",
                               auxiliary_storage="float32_file_backed" if np.prod(src.shape[:2]) >= _AUX_RAM_ELEMENTS else "ram")
        return tiled_apply(src, renderer.render, size, progress=progress, diagnostics=diagnostics)

    try:
        arrays = run(device, tile_size)
    except torch.cuda.OutOfMemoryError:
        if device.type != "cuda":
            raise
        arrays = None
    if arrays is None:
        torch.cuda.empty_cache()
        log.warning("Insufficient VRAM for optical fields. Retrying with CPU tiles.")
        arrays = run(torch.device("cpu"), min(tile_size, 512))
    result, delta, occ = arrays
    return torch.from_numpy(result)[None], torch.from_numpy(delta)[None], torch.from_numpy(occ)[None].expand(-1, -1, -1, 3)



@torch.inference_mode()
def ai_blend(original, ai_reference, glow_context=None, blend_strength=.55, lowpass_sigma=18.0,
             highlight_protect=.8, color_match_strength=.65, tile_size=1024, progress=None):
    """Transfer only smooth log illumination ratio and atmospheric color residual.

    The full-res source supplies every spatial high frequency; the AI reference
    is low-passed *before* differencing. Multiplicative transfer can rescale
    texture contrast, but cannot transplant AI edges, text or facial structure.
    """
    src, ai = image_array(original), image_array(ai_reference)
    shape = proxy_shape(*src.shape[:2], 2.0, 2048)
    guide = resize_float(src, shape)
    ref = resize_float(ai, shape)
    base_lin, ref_lin = srgb_to_linear(guide), srgb_to_linear(ref)
    sigma = max(.5, lowpass_sigma*max(shape)/2048)
    base_low = cv2.GaussianBlur(base_lin, (0, 0), sigma)
    ref_low = cv2.GaussianBlur(ref_lin, (0, 0), sigma)
    # Robust global color match removes accidental model white-balance drift.
    ratio_color = np.median(base_low.reshape(-1, 3), 0)/np.maximum(np.median(ref_low.reshape(-1, 3), 0), .01)
    ref_low *= (1-color_match_strength)+color_match_strength*np.clip(ratio_color, .5, 2)
    base_lum, ref_lum = luminance(base_low), luminance(ref_low)
    log_ratio = np.log(np.maximum(ref_lum, .01)/np.maximum(base_lum, .01))
    log_ratio = cv2.GaussianBlur(np.clip(log_ratio, -1.2, 1.2), (0, 0), sigma)
    additive = ref_low-base_low*np.exp(log_ratio)[..., None]
    additive = cv2.GaussianBlur(additive, (0, 0), sigma)
    # Coefficients themselves are low-passed: RGB guidance must never imprint
    # the AI's high-frequency edges into transferred coefficients.
    transfer = np.concatenate((log_ratio[..., None], additive), -1)
    coeff = guided_coefficients(guide, transfer, radius=max(4, round(sigma)))
    coeff = (cv2.GaussianBlur(coeff[0].reshape(*shape, 12), (0, 0), sigma).reshape(*shape, 3, 4),
             cv2.GaussianBlur(coeff[1], (0, 0), sigma))

    def process(tile, bounds, full_shape):
        field = evaluate_guided(tile, coeff, bounds, full_shape)
        linear = srgb_to_linear(tile)
        protect = 1-highlight_protect*smoothstep((luminance(linear)-.5)/.5)
        strength = blend_strength*protect
        result = linear*np.exp(field[..., 0]*strength)[..., None]+field[..., 1:]*strength[..., None]
        # Preserve identity exactly when strength=0; shoulder only processes the
        # transferred energy, relative to the shoulder of the original source.
        rolled = linear+filmic_shoulder(result)-filmic_shoulder(linear)
        return linear_to_srgb(rolled), None, None

    out, _, _ = tiled_apply(src, process, tile_size, progress=progress, auxiliary=False)
    return torch.from_numpy(out)[None]
