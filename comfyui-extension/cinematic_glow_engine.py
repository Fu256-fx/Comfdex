"""Float32 cinematic optics, geometry cache and bounded-memory tile execution.

No model loaders or ComfyUI classes live here. Depth is *inverse* depth (near=1),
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
CACHE_VERSION = 1
CONFIG_VERSION = 1
_AUX_RAM_ELEMENTS = 20_000_000
# default, minimum, maximum. Shared directly with the node and HTTP schemas.
PARAMETERS = {
    "threshold": (0.52, 0.0, 8.0), "knee": (0.3, 0.001, 2.0),
    "highlight_gain": (1.35, 0.0, 8.0), "chroma_preserve": (0.85, 0.0, 1.0),
    "temperature_shift": (0.12, -1.0, 1.0), "radius": (180.0, 1.0, 4096.0),
    "falloff_exponent": (2.0, 1.0, 3.5), "strength": (0.85, 0.0, 4.0),
    "occlusion_strength": (1.0, 0.0, 1.0), "occlusion_feather": (0.06, 0.001, 0.5),
    "depth_focus": (0.35, 0.0, 1.0), "depth_range": (1.0, 0.01, 2.0),
    "halation_strength": (0.12, 0.0, 2.0), "halation_radius": (35.0, 1.0, 1024.0),
    "halation_warmth": (0.8, 0.0, 1.0), "normal_influence": (0.45, 0.0, 1.0),
    "micro_normal_strength": (0.3, 0.0, 2.0), "rim_strength": (0.32, 0.0, 2.0),
    "rim_power": (3.0, 1.0, 12.0), "light_wrap_strength": (0.28, 0.0, 2.0),
    "light_wrap_radius": (12.0, 1.0, 128.0), "pro_mist_strength": (0.055, 0.0, 0.5),
    "highlight_rolloff": (0.8, 0.0, 1.0),
}
PRESETS = {
    "cinematic": {},
    "subtle_pro_mist": {"strength": 0.3, "halation_strength": 0.04, "pro_mist_strength": 0.025},
    "optical_bloom": {"radius": 260.0, "strength": 0.9, "halation_strength": 0.0},
    "film_halation": {"strength": 0.3, "halation_strength": 0.45, "halation_warmth": 1.0},
}
DEFAULT_CONFIG = {"version": CONFIG_VERSION, **{k: v[0] for k, v in PARAMETERS.items()}, "glow_tint": "#fff2de"}
CONFIG_SCHEMA = {"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
    "additionalProperties": False, "properties": {
        "version": {"type": "integer", "const": CONFIG_VERSION},
        "glow_tint": {"type": "string", "pattern": "^#[0-9a-fA-F]{6}$", "default": "#fff2de"},
        **{k: {"type": "number", "default": d, "minimum": lo, "maximum": hi} for k, (d, lo, hi) in PARAMETERS.items()}}}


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
    unknown = set(values) - set(DEFAULT_CONFIG)
    if unknown:
        raise ValueError(f"Unknown glow_config fields: {sorted(unknown)}")
    config.update(values)
    if type(config["version"]) is not int or config["version"] != CONFIG_VERSION:
        raise ValueError("Unsupported glow_config version (expected 1)")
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
    """Bounded deterministic stride sample; includes shape, dtype and strides.

    Deliberately a fast fingerprint, not a cryptographic hash of every pixel.
    Overrides and model/loader signatures are part of the cache identity.
    """
    digest = hashlib.sha256(json.dumps(params, sort_keys=True, separators=(",", ":"), default=str).encode())
    for value in (image, *overrides):
        if value is None:
            digest.update(b"none")
            continue
        if isinstance(value, torch.Tensor):
            shape = tuple(value.shape)
            digest.update(str((shape, str(value.dtype), tuple(value.stride()))).encode())
            slices = tuple(slice(None, None, max(1, size//192)) for size in shape)
            sample = value.detach()[slices].cpu().float().numpy()
        else:
            digest.update(str((value.shape, str(value.dtype), value.strides)).encode())
            slices = tuple(slice(None, None, max(1, size//192)) for size in value.shape)
            sample = value[slices]
        digest.update(np.ascontiguousarray(sample).tobytes())
    return digest.hexdigest()


@dataclass
class GlowContext:
    cache_key: str
    rgb: np.ndarray
    depth: np.ndarray
    normal: np.ndarray
    matte: np.ndarray
    foreground: np.ndarray | None
    background: np.ndarray | None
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
                    ctx = GlowContext(key, *(data[k].astype(np.float32, copy=False) for k in ("rgb", "depth", "normal", "matte")),
                        data["foreground"] if "foreground" in data else None,
                        data["background"] if "background" in data else None, meta)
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


def refine_matte(rgb, mask, band_px=24, max_edge=2560):
    """Closed-form unknown-band solve and ML foreground/background separation.

    Sure FG/BG are eroded/dilated at a <=2560px work scale. The solver only
    assembles unknown-band rows; ML colors are used solely for optical sources,
    never to replace full-resolution photographic detail.
    """
    from pymatting import estimate_alpha_cf, estimate_foreground_ml
    h, w = rgb.shape[:2]
    shape = proxy_shape(h, w, 7.0, max_edge)
    # PyMatting expects bounded RGB. Scale HDR globally, then restore F/B
    # radiance; never clip bright samples into artificial white edge colors.
    hdr_scale = max(1.0, float(np.max(rgb)))
    work = np.clip(resize_float(rgb, shape)/hdr_scale, 0, 1).astype(np.float64)
    soft = np.clip(resize_float(mask, shape), 0, 1)
    radius = max(1, round(band_px*max(shape)/max(h, w)))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2*radius+1, 2*radius+1))
    sure_fg = cv2.erode((soft >= .98).astype(np.uint8), kernel, borderType=cv2.BORDER_REPLICATE) > 0
    possible_fg = cv2.dilate((soft > .02).astype(np.uint8), kernel, borderType=cv2.BORDER_REPLICATE) > 0
    if not sure_fg.any() or possible_fg.all():
        raise ValueError("Matte needs both sure foreground and sure background; refinement skipped")
    trimap = np.full(shape, .5, np.float64)
    trimap[~possible_fg], trimap[sure_fg] = 0.0, 1.0
    alpha = estimate_alpha_cf(work, trimap, laplacian_kwargs={"epsilon": 1e-6},
                              cg_kwargs={"maxiter": 400, "rtol": 1e-5})
    foreground, background = estimate_foreground_ml(work, alpha, return_background=True)
    return (resize_float(np.clip(alpha, 0, 1).astype(np.float32), (h, w)),
            resize_float(foreground.astype(np.float32)*hdr_scale, (h, w)),
            resize_float(background.astype(np.float32)*hdr_scale, (h, w)))


def smoothstep(x):
    if isinstance(x, torch.Tensor):
        t = x.clamp(0, 1)
    else:
        t = np.clip(x, 0, 1)
    return t*t*(3-2*t)


def soft_depth_weights(depth, layers=5):
    """Raised-cosine overlapping basis, normalized to partition unity."""
    centers = torch.linspace(0, 1, layers, device=depth.device)
    distance = (depth.unsqueeze(0)-centers[:, None, None]).abs()*(layers-1)
    basis = .5+.5*torch.cos(math.pi*distance.clamp(max=1))
    return basis/basis.sum(0, keepdim=True).clamp_min(1e-8)


def _nchw(arr, device):
    if arr.ndim == 2:
        arr = arr[..., None]
    return torch.from_numpy(np.ascontiguousarray(arr)).permute(2, 0, 1)[None].to(device)


def _hwc(t):
    return t[0].permute(1, 2, 0).detach().cpu().numpy()


def _blur(t, sigma):
    """Gaussian evaluated at a reduced scale, bounded kernel even for 2000px bloom."""
    if sigma < .1:
        return t
    h, w = t.shape[-2:]
    factor = max(1.0, sigma/2.0)
    shape = (max(1, round(h/factor)), max(1, round(w/factor)))
    small = F.interpolate(t, size=shape, mode="area") if shape != (h, w) else t
    s = max(.3, sigma*max(shape)/max(h, w))
    radius = min(10, max(1, math.ceil(3*s)))
    axis = torch.arange(-radius, radius+1, device=t.device, dtype=t.dtype)
    kernel = torch.exp(-axis.square()/(2*s*s)); kernel /= kernel.sum()
    channels = t.shape[1]
    small = F.conv2d(F.pad(small, (radius, radius, 0, 0), mode="replicate"),
                     kernel.view(1, 1, 1, -1).expand(channels, 1, 1, -1), groups=channels)
    small = F.conv2d(F.pad(small, (0, 0, radius, radius), mode="replicate"),
                     kernel.view(1, 1, -1, 1).expand(channels, 1, -1, 1), groups=channels)
    return F.interpolate(small, size=(h, w), mode="bilinear", align_corners=False) if shape != (h, w) else small


def _blur_local(t, sigma):
    """Fixed full-resolution kernel for tile-local wrap: no resampling phase.

    Unlike the global optical pyramid, a local tile filter must not construct a
    reduced image grid whose origin/scale changes when a tile is split on OOM.
    """
    radius = max(1, math.ceil(3*sigma))
    axis = torch.arange(-radius, radius+1, device=t.device, dtype=t.dtype)
    kernel = torch.exp(-axis.square()/(2*sigma*sigma)); kernel /= kernel.sum()
    channels = t.shape[1]
    result = F.conv2d(F.pad(t, (radius, radius, 0, 0), mode="replicate"),
        kernel.view(1, 1, 1, -1).expand(channels, 1, 1, -1), groups=channels)
    return F.conv2d(F.pad(result, (0, 0, radius, radius), mode="replicate"),
        kernel.view(1, 1, -1, 1).expand(channels, 1, -1, 1), groups=channels)


def optical_pyramid(source, support, radius, exponent, octaves=7):
    """6-8 exponential octaves weighted for approximately inverse-square scatter.

    Normalized convolution fills missing background support without ever admitting
    nearer foreground emission. Coverage fades unsupported layers to zero.
    """
    total = torch.zeros_like(source)
    norm = 0.0
    for i in range(octaves):
        check_interrupted()
        sigma = max(.45, radius*2**(i-(octaves-1)))
        # Keep a luminous core while reserving substantial mid/wide scatter.
        # Identical to the WebGL2 octavePlan; normalize energy below.
        weight = 2**(-(exponent-1.15)*i*.18)
        blurred = _blur(source, sigma)
        coverage = _blur(support, sigma)
        # Only compensate holes, never amplify a completely unsupported layer.
        compensated = blurred/coverage.clamp_min(.08) * smoothstep(coverage/.08)
        total.add_(compensated, alpha=weight)
        norm += weight
    return total/norm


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


@torch.inference_mode()
def build_optical_fields(ctx, config, device=None, progress=None):
    """All large-radius optics are global: no tile can introduce a bloom seam."""
    device = device or work_device()
    rgb = _nchw(ctx.rgb, device)
    linear = srgb_to_linear(rgb)
    # NCHW luminance.
    lum = (linear*linear.new_tensor([.2126, .7152, .0722])[None, :, None, None]).sum(1, keepdim=True)
    excess = lum-config["threshold"]
    soft = (excess+config["knee"]).clamp(0, 2*config["knee"]).square()/(4*config["knee"])
    extracted = torch.maximum(excess, soft).clamp_min(0)*config["highlight_gain"]
    color = linear/torch.maximum(lum, lum.new_tensor(1e-6))
    color = color*config["chroma_preserve"] + (1-config["chroma_preserve"])
    tint = srgb_to_linear(np.array([int(config["glow_tint"][i:i+2], 16)/255 for i in (1, 3, 5)], np.float32))
    color *= color.new_tensor(tint)[None, :, None, None]
    emission = extracted*color
    depth = torch.from_numpy(ctx.depth).to(device)
    basis = soft_depth_weights(depth)
    alpha = _nchw(ctx.matte, device)
    fg = srgb_to_linear(_nchw(ctx.foreground, device)) if ctx.foreground is not None else linear
    bg = srgb_to_linear(_nchw(ctx.background, device)) if ctx.background is not None else linear
    radius_scale = max(ctx.rgb.shape[:2])/2048
    fields, centers = [], np.linspace(0, 1, 5)
    for k, center in enumerate(centers):
        check_interrupted()
        layer = basis[k][None, None]
        # Smooth support excludes nearer occluders, including their highlights.
        nearer = smoothstep((depth-center-config["occlusion_feather"])/config["occlusion_feather"])[None, None]
        support = 1-nearer
        source = emission*layer*support
        if ctx.foreground is not None:
            # Decontaminated F/B colors stop white spill becoming a light source.
            clean = fg*alpha + bg*(1-alpha)
            clean_lum = (clean*clean.new_tensor([.2126, .7152, .0722])[None, :, None, None]).sum(1, keepdim=True)
            source *= (clean_lum/lum.clamp_min(1e-4)).clamp(0, 2)
        optical = optical_pyramid(source, support, config["radius"]*radius_scale, config["falloff_exponent"])
        focus = math.exp(-.5*((center-config["depth_focus"])/config["depth_range"])**2)
        fields.append(_hwc(optical*focus))
        if progress:
            progress(.08+.24*(k+1)/5, "global optical layers")
    hot = emission*smoothstep((lum-config["threshold"]*1.15)/max(.1, config["knee"]))
    halo = _blur(hot, config["halation_radius"]*radius_scale)
    warmth = config["halation_warmth"]
    halo *= halo.new_tensor([1.0, 1-.65*warmth, 1-.9*warmth])[None, :, None, None]
    # Halation follows the same source-depth partition during tiled reception.
    halation_layers = [_hwc(_blur(hot*basis[k][None, None], config["halation_radius"]*radius_scale)) *
                       np.array([1, 1-.65*warmth, 1-.9*warmth], np.float32) for k in range(5)]
    unrestricted = sum(fields)
    mid = cv2.GaussianBlur(luminance(unrestricted), (0, 0), max(.5, config["radius"]*radius_scale/8))
    gx, gy = cv2.Scharr(mid, cv2.CV_32F, 1, 0)/32, cv2.Scharr(mid, cv2.CV_32F, 0, 1)/32
    dx, dy = cv2.Scharr(ctx.depth, cv2.CV_32F, 1, 0)/32, cv2.Scharr(ctx.depth, cv2.CV_32F, 0, 1)/32
    direction = np.stack((gx+.05*dx, -gy-.05*dy, np.maximum(np.hypot(gx, gy)*.35, .001)), -1)
    direction /= np.maximum(np.linalg.norm(direction, axis=-1, keepdims=True), 1e-8)
    return {"layers": np.stack(fields), "halation_layers": np.stack(halation_layers),
            "direction": direction, "unrestricted": unrestricted, "centers": centers,
            "veil": unrestricted.mean((0, 1)).astype(np.float32)}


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


def flying_edge_refine(rgb_low, depth):
    """RGB-matched plateau correction only at mixed silhouette pixels."""
    lo, hi = cv2.erode(depth, np.ones((3, 3), np.uint8)), cv2.dilate(depth, np.ones((3, 3), np.uint8))
    span = hi-lo
    mixed = (span > .12) & (np.abs(depth-(hi+lo)*.5) < span*.4)
    if not mixed.any():
        return depth
    accum, weights = np.zeros_like(depth), np.zeros_like(depth)
    rgb = cv2.copyMakeBorder(rgb_low, 1, 1, 1, 1, cv2.BORDER_REPLICATE)
    d = cv2.copyMakeBorder(depth, 1, 1, 1, 1, cv2.BORDER_REPLICATE)
    h, w = depth.shape
    for y in range(3):
        for x in range(3):
            neighbor = d[y:y+h, x:x+w]
            plateau = np.minimum(np.abs(neighbor-(hi+lo)*.5)/np.maximum(span, 1e-5)*2, 1)**4
            weight = np.exp(-np.sum((rgb_low-rgb[y:y+h, x:x+w])**2, axis=-1)/.02)*plateau
            accum += neighbor*weight
            weights += weight
    return np.where(mixed, accum/np.maximum(weights, 1e-6), depth).astype(np.float32)


def micro_normals(rgb, normal, amount):
    """Scharr high-pass derivative + reoriented normal blend (OpenGL)."""
    if amount <= 0:
        return normal
    h = luminance(rgb)
    hp = h-cv2.GaussianBlur(h, (0, 0), 2.0, borderType=cv2.BORDER_REPLICATE)
    detail = np.stack((-np.tanh(cv2.Scharr(hp, cv2.CV_32F, 1, 0)*amount/32),
                        np.tanh(cv2.Scharr(hp, cv2.CV_32F, 0, 1)*amount/32), np.ones_like(h)), -1)
    detail /= np.maximum(np.linalg.norm(detail, axis=-1, keepdims=True), 1e-6)
    t = normal+np.array([0, 0, 1], np.float32)
    u = detail*np.array([-1, -1, 1], np.float32)
    result = t*np.sum(t*u, -1, keepdims=True)/np.maximum(t[..., 2:3], 1e-5)-u
    return result/np.maximum(np.linalg.norm(result, axis=-1, keepdims=True), 1e-6)


def _feather_axis(start, end, length, overlap):
    weight = np.ones(end-start, np.float32)
    n = min(overlap, len(weight))
    ramp = .5-.5*np.cos(np.pi*(np.arange(n, dtype=np.float32)+.5)/n)
    if start > 0:
        weight[:n] *= ramp
    if end < length:
        weight[-n:] *= ramp[::-1]
    return weight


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
    """One master output, requested auxiliary buffers, no full-frame scratch.

    Zero-initialized/mapped buffers are accumulated on first touch. A 1D row weight
    and a 1D column weight normalize all overlaps; no full-res weight canvas.
    Padded tile operations use >=128px context and cosine overlap feathering.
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
    wx, wy = np.zeros(w, np.float32), np.zeros(h, np.float32)
    for x in xs:
        wx[x:min(w, x+tile_size)] += _feather_axis(x, min(w, x+tile_size), w, overlap)
    for y in ys:
        wy[y:min(h, y+tile_size)] += _feather_axis(y, min(h, y+tile_size), h, overlap)
    done, total = 0, len(xs)*len(ys)
    previous_y = np.zeros(h, np.float32)
    if diagnostics is not None:
        diagnostics.update(max_overlap_disagreement=0.0, tiles=total)
    for y in ys:
        previous_x = np.zeros(w, np.float32)
        for x in xs:
            check_interrupted()
            y1, x1 = min(h, y+tile_size), min(w, x+tile_size)
            # Context is additional to blending overlap, and is discarded.
            bounds = (max(0, y-128), min(h, y1+128), max(0, x-128), min(w, x1+128))
            by, ey, bx, ex = bounds
            master, glow, occ = processor(src[by:ey, bx:ex], bounds, (h, w))
            crop = (slice(y-by, y1-by), slice(x-bx, x1-bx))
            weight = (_feather_axis(y, y1, h, overlap)[:, None]*_feather_axis(x, x1, w, overlap)[None, :])
            weight /= wy[y:y1, None]*wx[None, x:x1]
            if diagnostics is not None:
                # Compare independently computed padded tiles in their overlap,
                # before feathering. This measures seam *error*, not legitimate
                # adjacent scene gradients. Sample thin strips to bound memory.
                for sy, sx in ((slice(0, min(4, y1-y)), slice(None)),
                               (slice(None), slice(0, min(4, x1-x)))):
                    yp = previous_y[y:y1][sy]
                    xp = previous_x[x:x1][sx]
                    yf = _feather_axis(y, y1, h, overlap)[sy]
                    old_weight = (yp[:, None]*wx[x:x1][sx][None, :]+yf[:, None]*xp[None, :])
                    old_weight /= wy[y:y1][sy][:, None]*wx[x:x1][sx][None, :]
                    known = old_weight > 1e-5
                    if known.any():
                        old = out[y:y1, x:x1][sy, sx]/np.maximum(old_weight[..., None], 1e-8)
                        err = np.max(np.abs(old-master[crop][sy, sx])[known])
                        diagnostics["max_overlap_disagreement"] = max(diagnostics["max_overlap_disagreement"], float(err))
            out[y:y1, x:x1] += master[crop]*weight[..., None]
            if auxiliary:
                delta[y:y1, x:x1] += glow[crop]*weight[..., None]
                occlusion[y:y1, x:x1] += occ[crop].reshape(y1-y, x1-x, 1)*weight[..., None]
            done += 1
            previous_x[x:x1] += _feather_axis(x, x1, w, overlap)
            if progress:
                progress(.35+.65*done/total, "100MP optical tiles")
        previous_y[y:min(h, y+tile_size)] += _feather_axis(y, min(h, y+tile_size), h, overlap)
        # Flush and unmap written stripes, otherwise the OS counts every dirty
        # mapped page in RSS until the complete 100MP render ends.
        if auxiliary:
            delta = delta_owner.release_written_pages()
            occlusion = occ_owner.release_written_pages()
    return out, delta_owner.finish() if auxiliary else None, occ_owner.finish() if auxiliary else None


def _tile_gpu_response(base, glow, normal, direction, config, device, lens_glow=None):
    """Bounded per-tile reception/compositing; no full master ever enters CUDA."""
    b, g, n, light = (_nchw(a, device) for a in (base, glow, normal, direction))
    light = F.normalize(light, dim=1, eps=1e-6)
    facing = (n*light).sum(1, keepdim=True).clamp_min(0)
    response = (1-config["normal_influence"])+config["normal_influence"]*(.2+.8*facing)
    received = g*response
    if lens_glow is not None:
        # Silhouette rim/wrap and lens veiling are not diffuse reception.
        received += _nchw(lens_glow, device)
    result = linear_to_srgb(filmic_shoulder(srgb_to_linear(b)+received, config["highlight_rolloff"]))
    return _hwc(result), _hwc(received)


class _GPUTileRenderer:
    """Analysis-scale resident fields, RGB guided evaluation and optics on CUDA.

    Only padded source tiles and the three requested result tiles cross PCIe.
    Full RGB covariance coefficients are shared by all tiles; coordinates use
    global pixel centers, so interpolation is independent of tile size/origin.
    """
    def __init__(self, ctx, fields, coefficients, config, device):
        self.config, self.device = config, device
        self.matte_active = ctx.meta.get("matte_active", False)
        a, b = coefficients
        self.channels = b.shape[-1]
        self.coefficients = _nchw(np.concatenate((a.reshape(*a.shape[:2], -1), b), -1), device)
        self.layers = torch.from_numpy(fields["layers"]).permute(0, 3, 1, 2).to(device)
        self.halation = torch.from_numpy(fields["halation_layers"]).permute(0, 3, 1, 2).to(device)
        self.direction = _nchw(fields["direction"], device)
        self.veil = torch.as_tensor(fields["veil"], device=device)[None, :, None, None]
        self.centers = fields["centers"]
        self.scharr = torch.tensor([[-3., 0, 3], [-10., 0, 10], [-3., 0, 3]], device=device)[None, None]/32

    def gradient(self, field):
        padded = F.pad(field, (1, 1, 1, 1), mode="replicate")
        return F.conv2d(padded, self.scharr), F.conv2d(padded, self.scharr.transpose(2, 3))

    def render(self, tile, bounds, full_shape):
        c, device = self.config, self.device
        y0, y1, x0, x1 = bounds
        h, w = full_shape
        rgb = _nchw(tile, device)
        xs = (torch.arange(x0, x1, device=device, dtype=torch.float32)+.5)*(2/w)-1
        ys = (torch.arange(y0, y1, device=device, dtype=torch.float32)+.5)*(2/h)-1
        yy, xx = torch.meshgrid(ys, xs, indexing="ij")
        grid = torch.stack((xx, yy), -1)[None]

        def sample(value):
            return F.grid_sample(value, grid, mode="bilinear", padding_mode="border", align_corners=False)

        coeff = sample(self.coefficients)
        a = coeff[:, :3*self.channels].reshape(1, 3, self.channels, y1-y0, x1-x0)
        aligned = (a*rgb[:, :, None]).sum(1)+coeff[:, 3*self.channels:]
        depth = aligned[:, :1].clamp(0, 1)
        normal = F.normalize(aligned[:, 1:4], dim=1, eps=1e-6)
        if c["micro_normal_strength"] > 0:
            lum = (rgb*rgb.new_tensor([.2126, .7152, .0722])[None, :, None, None]).sum(1, keepdim=True)
            dx, dy = self.gradient(lum-_blur(lum, 2))
            detail = F.normalize(torch.cat((-torch.tanh(dx*c["micro_normal_strength"]),
                torch.tanh(dy*c["micro_normal_strength"]), torch.ones_like(dx)), 1), dim=1)
            t = normal+normal.new_tensor([0, 0, 1])[None, :, None, None]
            u = detail*detail.new_tensor([-1, -1, 1])[None, :, None, None]
            normal = F.normalize(t*(t*u).sum(1, keepdim=True)/t[:, 2:3].clamp_min(1e-5)-u, dim=1, eps=1e-6)
        alpha = aligned[:, 4:5].clamp(0, 1)
        del coeff, a, aligned
        light = F.normalize(sample(self.direction), dim=1, eps=1e-6)
        glow, blocked = torch.zeros_like(rgb), torch.zeros_like(rgb)
        total, hidden = torch.zeros_like(depth), torch.zeros_like(depth)
        luma_weights = rgb.new_tensor([.2126, .7152, .0722])[None, :, None, None]
        for k, center in enumerate(self.centers):
            layer = sample(self.layers[k:k+1])*c["strength"]
            layer.add_(sample(self.halation[k:k+1]), alpha=c["halation_strength"])
            near = smoothstep((depth-float(center)-c["occlusion_feather"]*.5)/c["occlusion_feather"])
            transmission = 1-c["occlusion_strength"]*near
            glow.add_(layer*transmission)
            blocked.add_(layer*(1-transmission))
            energy = (layer*luma_weights).sum(1, keepdim=True)
            total.add_(energy); hidden.add_(energy*(1-transmission))
        glow *= glow.new_tensor([1+.25*c["temperature_shift"], 1, 1-.35*c["temperature_shift"]])[None, :, None, None]
        boundary = alpha if self.matte_active else depth
        dx, dy = self.gradient(boundary)
        edge = (torch.sqrt(dx.square()+dy.square())*4).clamp(max=1)
        fresnel = (1-normal[:, 2:3].clamp(0, 1)).pow(c["rim_power"])
        rim = edge*(.25+.75*fresnel)*c["rim_strength"]
        sigma = min(30, max(.5, c["light_wrap_radius"]*max(full_shape)/2048))
        wrap = _blur_local(edge, sigma)
        # Remove tiny Gaussian tails inside flat occluders; retain the smooth
        # foreground-side shoulder, with no hard cutout contour.
        wrap *= smoothstep((wrap-.001)/.009)*boundary*c["light_wrap_strength"]
        facing = (normal*light).sum(1, keepdim=True).clamp_min(0)
        glow *= (1-c["normal_influence"])+c["normal_influence"]*(.2+.8*facing)
        glow.add_(blocked*(rim+wrap))
        glow.add_(self.veil, alpha=c["pro_mist_strength"])
        master = linear_to_srgb(filmic_shoulder(srgb_to_linear(rgb)+glow, c["highlight_rolloff"]))
        return _hwc(master), _hwc(glow), _hwc(hidden/total.clamp_min(1e-8))[..., 0]


@torch.inference_mode()
def cinematic_glow(image, ctx, config=None, tile_size=1024, device=None, progress=None, diagnostics=None):
    src = image_array(image)
    config = parse_config() if config is None else config
    if list(src.shape[:2]) != list(ctx.meta["source_shape"]):
        raise ValueError("Glow context dimensions do not match the master")
    device = device or work_device()
    try:
        fields = build_optical_fields(ctx, config, device, progress)
    except torch.cuda.OutOfMemoryError:
        torch.cuda.empty_cache()
        log.warning("Global optics CUDA OOM: using CPU")
        device = torch.device("cpu")
        fields = build_optical_fields(ctx, config, device, progress)
    refined = flying_edge_refine(ctx.rgb, ctx.depth)
    # Five channels: inverse depth, signed normals and matte, plus RGB guide
    # covariances. No high-res geometry buffers are ever allocated.
    geometry = np.concatenate((refined[..., None], ctx.normal, ctx.matte[..., None]), -1)
    coefficients = guided_coefficients(ctx.rgb, geometry, radius=4)
    tint_temperature = np.array([1+.25*config["temperature_shift"], 1, 1-.35*config["temperature_shift"]], np.float32)

    def process_cpu(tile, bounds, shape):
        aligned = evaluate_guided(tile, coefficients, bounds, shape)
        depth = np.clip(aligned[..., 0], 0, 1)
        normal = aligned[..., 1:4]
        normal /= np.maximum(np.linalg.norm(normal, axis=-1, keepdims=True), 1e-6)
        normal = micro_normals(tile, normal, config["micro_normal_strength"])
        alpha = np.clip(aligned[..., 4], 0, 1)
        direction = _sample(fields["direction"], bounds, shape)
        glow, blocked = np.zeros_like(tile), np.zeros_like(tile)
        unrestricted_energy = np.zeros(tile.shape[:2], np.float32)
        occluded_energy = np.zeros_like(unrestricted_energy)
        for k, center in enumerate(fields["centers"]):
            layer = _sample(fields["layers"][k], bounds, shape)*config["strength"]
            layer += _sample(fields["halation_layers"][k], bounds, shape)*config["halation_strength"]
            near = smoothstep((depth-center-config["occlusion_feather"]*.5)/config["occlusion_feather"])
            transmission = 1-config["occlusion_strength"]*near
            glow += layer*transmission[..., None]
            blocked += layer*(1-transmission[..., None])
            energy = luminance(layer)
            unrestricted_energy += energy
            occluded_energy += energy*(1-transmission)
        glow *= tint_temperature
        # Rim and wrap only receive *blocked background* energy near a silhouette.
        # A bright foreground source cannot wrap itself across a background plane.
        boundary_field = alpha if ctx.meta.get("matte_active") else depth
        gx = cv2.Scharr(boundary_field, cv2.CV_32F, 1, 0)/32
        gy = cv2.Scharr(boundary_field, cv2.CV_32F, 0, 1)/32
        edge = np.minimum(1, np.hypot(gx, gy)*4)
        fresnel = (1-np.clip(normal[..., 2], 0, 1))**config["rim_power"]
        rim = edge*(.25+.75*fresnel)*config["rim_strength"]
        wrap_sigma = min(30, max(.5, config["light_wrap_radius"]*max(shape)/2048))
        wrap_radius = math.ceil(3*wrap_sigma)
        wrap = cv2.GaussianBlur(edge, (2*wrap_radius+1, 2*wrap_radius+1), wrap_sigma, borderType=cv2.BORDER_REPLICATE)
        # Apply on foreground side, preserve dark occluder interiors.
        wrap *= smoothstep((wrap-.001)/.009)*boundary_field*config["light_wrap_strength"]
        lens_glow = blocked*(rim+wrap)[..., None]+fields["veil"]*config["pro_mist_strength"]
        try:
            master, received = _tile_gpu_response(tile, glow, normal, direction, config, device, lens_glow)
        except torch.cuda.OutOfMemoryError:
            # Retry this padded tile in four bounded quadrants before CPU fallback.
            torch.cuda.empty_cache()
            log.warning("Tile CUDA OOM: shrinking reception tiles")
            master, received = np.empty_like(tile), np.empty_like(tile)
            step = max(128, tile.shape[0]//2)
            for yy in range(0, tile.shape[0], step):
                for xx in range(0, tile.shape[1], step):
                    s = np.s_[yy:yy+step, xx:xx+step]
                    try:
                        master[s], received[s] = _tile_gpu_response(tile[s], glow[s], normal[s], direction[s], config, device, lens_glow[s])
                    except torch.cuda.OutOfMemoryError:
                        torch.cuda.empty_cache()
                        master[s], received[s] = _tile_gpu_response(tile[s], glow[s], normal[s], direction[s], config, torch.device("cpu"), lens_glow[s])
        occ = occluded_energy/np.maximum(unrestricted_energy, 1e-8)
        return master, received, occ

    renderer = None
    if device.type == "cuda":
        try:
            renderer = _GPUTileRenderer(ctx, fields, coefficients, config, device)
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            log.warning("GPU field upload OOM: using CPU tile evaluation")

    def process(tile, bounds, shape):
        if renderer is None:
            return process_cpu(tile, bounds, shape)
        try:
            return renderer.render(tile, bounds, shape)
        except torch.cuda.OutOfMemoryError:
            torch.cuda.empty_cache()
            check_interrupted()
            if min(tile.shape[:2]) <= 256:
                log.warning("Minimum tile CUDA OOM: using CPU for this tile")
                return process_cpu(tile, bounds, shape)
            log.warning("Tile CUDA OOM: halving padded tile dimensions")
            master, delta = np.empty_like(tile), np.empty_like(tile)
            occlusion = np.empty(tile.shape[:2], np.float32)
            step = max(128, min(tile.shape[:2])//2)
            y0, y1, x0, x1 = bounds
            for yy in range(0, tile.shape[0], step):
                for xx in range(0, tile.shape[1], step):
                    ey, ex = min(tile.shape[0], yy+step), min(tile.shape[1], xx+step)
                    # Preserve 128px of optical/normal context when splitting.
                    by, be = max(0, yy-128), min(tile.shape[0], ey+128)
                    bx, bx1 = max(0, xx-128), min(tile.shape[1], ex+128)
                    try:
                        values = renderer.render(tile[by:be, bx:bx1], (y0+by, y0+be, x0+bx, x0+bx1), shape)
                    except torch.cuda.OutOfMemoryError:
                        torch.cuda.empty_cache()
                        values = process_cpu(tile[by:be, bx:bx1], (y0+by, y0+be, x0+bx, x0+bx1), shape)
                    crop = np.s_[yy-by:ey-by, xx-bx:ex-bx]
                    master[yy:ey, xx:ex], delta[yy:ey, xx:ex], occlusion[yy:ey, xx:ex] = (v[crop] for v in values)
            return master, delta, occlusion

    if diagnostics is not None:
        diagnostics["gpu_tiled_guided_filter"] = renderer is not None
        diagnostics["auxiliary_storage"] = "float32_file_backed" if src.shape[0]*src.shape[1] >= 20_000_000 else "ram"
    result, delta, occ = tiled_apply(src, process, tile_size=tile_size, progress=progress, diagnostics=diagnostics)
    # RGB view of a single-channel diagnostic: no redundant RGB allocation.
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
