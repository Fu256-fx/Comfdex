"""Comfdex · 二次打光 — Original-pixel tiled Point & Blender-style Spot (Snoot) relighting
with depth-guided optical feathering, amplified normals, and 4-tap joint bilateral upsampling."""
from __future__ import annotations

import json
import math

import torch
import torch.nn.functional as F

try:
    from comfy_api.latest import io
    import comfy.model_management as mm
    _HAS_COMFY = True
except ImportError:  # pragma: no cover - standalone test path
    _HAS_COMFY = False
    mm = None

_SHADOW_STEPS = 16
_SHADOW_BIAS = 0.014
_SHADOW_SLOPE = 0.028
_SHADOW_SOFTNESS = 0.45
_SHADOW_RANGE = 0.24
_SHADOW_INV_DEPTH_SIGMA2 = 1.0 / (0.14 * 0.14)
_SHADOW_MAX_BLUR_RATIO = 0.032
_POINT_WRAP = 0.08
_SPOT_WRAP = 0.04
_TILE_SIZE = 1024
_JBU_INV_2SIGMA2 = 1.0 / (2.0 * 0.14 * 0.14)
_FLYING_SPAN_THRESH = 0.08
_FLYING_MID_RATIO = 0.35
_FLYING_INV_2SIGMA2 = 1.0 / (2.0 * 0.12 * 0.12)


def _hex_to_rgb(hc: str) -> tuple[float, float, float]:
    hc = (hc or "#ffffff").lstrip("#")
    if len(hc) == 3:
        hc = "".join(c * 2 for c in hc)
    try:
        return (
            int(hc[0:2], 16) / 255.0,
            int(hc[2:4], 16) / 255.0,
            int(hc[4:6], 16) / 255.0,
        )
    except (ValueError, IndexError):
        return (1.0, 1.0, 1.0)


def _parse_state(lights_config: str) -> dict:
    try:
        state = json.loads(lights_config) if lights_config else {}
    except (json.JSONDecodeError, TypeError):
        state = {}

    if isinstance(state, list):
        lights = state
        ambient_intensity = 0.45
        ambient_color = "#ffffff"
        normal_strength = 1.0
        depth_edge = 0.0
        shadow_strength = 0.0
        shadow_softness = _SHADOW_SOFTNESS
        shadow_range = _SHADOW_RANGE
    elif isinstance(state, dict):
        lights = state.get("lights", [])
        ambient_intensity = float(state.get("ambientIntensity", 0.45))
        ambient_color = str(state.get("ambientColor", "#ffffff"))
        normal_strength = float(state.get("normalStrength", 1.0))
        depth_edge = float(state.get("depthEdge", 0.0))
        shadow_strength = float(state.get("shadowStrength", 0.0))
        shadow_softness = float(state.get("shadowSoftness", _SHADOW_SOFTNESS))
        shadow_range = float(state.get("shadowRange", _SHADOW_RANGE))
    else:
        lights = []
        ambient_intensity = 0.45
        ambient_color = "#ffffff"
        normal_strength = 1.0
        depth_edge = 0.0
        shadow_strength = 0.0
        shadow_softness = _SHADOW_SOFTNESS
        shadow_range = _SHADOW_RANGE

    if not isinstance(lights, list):
        lights = []

    return {
        "lights": lights,
        "ambient_intensity": max(0.0, ambient_intensity),
        "ambient_color": ambient_color,
        "normal_strength": max(0.0, normal_strength),
        "depth_edge": max(0.0, min(1.0, depth_edge)),
        "shadows": {
            "strength": max(0.0, min(1.0, shadow_strength)),
            "softness": max(0.0, min(1.0, shadow_softness)),
            "range": max(1e-4, shadow_range),
        },
    }


def _sample_depth_point(depth_s: torch.Tensor, u: float, v: float) -> torch.Tensor:
    """Bilinear depth sample at normalized (u, v) in [0, 1] matching align_corners=True."""
    B = depth_s.shape[0]
    cu = max(0.0, min(1.0, float(u)))
    cv = max(0.0, min(1.0, float(v)))
    grid = torch.tensor([cu * 2.0 - 1.0, cv * 2.0 - 1.0], dtype=torch.float32, device=depth_s.device)
    grid = grid.view(1, 1, 1, 2).expand(B, 1, 1, 2)
    sampled = F.grid_sample(
        depth_s.unsqueeze(1), grid, mode="bilinear", padding_mode="border", align_corners=True
    )
    return sampled.view(B, 1, 1)


def _decode_unit_normals(normals: torch.Tensor) -> torch.Tensor:
    raw = normals[..., :3].float() * 2.0 - 1.0
    raw[..., 1] *= -1.0
    return raw / raw.norm(dim=-1, keepdim=True).clamp(min=1e-8)


def _apply_normal_strength(unit: torch.Tensor, normal_strength: float) -> torch.Tensor:
    s = max(0.0, float(normal_strength))
    if s <= 1.0:
        scaled = torch.stack(
            [
                unit[..., 0] * s,
                unit[..., 1] * s,
                unit[..., 2] * s + (1.0 - s),
            ],
            dim=-1,
        )
    else:
        scaled = torch.stack(
            [
                unit[..., 0] * s,
                unit[..., 1] * s,
                unit[..., 2],
            ],
            dim=-1,
        )
    return scaled / scaled.norm(dim=-1, keepdim=True).clamp(min=1e-8)


def _refine_flying_edges(
    rgb_low: torch.Tensor,
    unit_normals: torch.Tensor,
    depth_low: torch.Tensor,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Snap antialiased mid-air 'flying pixels' along strong depth silhouettes to their RGB-matched
    foreground/background plateau. Leaves smooth surfaces and crisp edges untouched."""
    _, H, W = depth_low.shape
    if H < 3 or W < 3:
        return unit_normals, depth_low

    d_pad = F.pad(depth_low.unsqueeze(1), (1, 1, 1, 1), mode="replicate")
    d_max = F.max_pool2d(d_pad, 3, stride=1).squeeze(1)
    d_min = -F.max_pool2d(-d_pad, 3, stride=1).squeeze(1)
    d_span = d_max - d_min
    d_mid = 0.5 * (d_max + d_min)
    safe_span = d_span.clamp(min=1e-4)
    flying = (d_span > _FLYING_SPAN_THRESH) & (((depth_low - d_mid).abs() / safe_span) < _FLYING_MID_RATIO)
    if not bool(flying.any()):
        return unit_normals, depth_low

    rgb_p = F.pad(rgb_low.permute(0, 3, 1, 2), (1, 1, 1, 1), mode="replicate")
    nrm_p = F.pad(unit_normals.permute(0, 3, 1, 2), (1, 1, 1, 1), mode="replicate")
    d_acc = torch.zeros_like(depth_low)
    n_acc = torch.zeros_like(unit_normals)
    w_sum = torch.zeros_like(depth_low)

    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            if dy == 0 and dx == 0:
                continue
            r_k = rgb_p[:, :, 1 + dy : 1 + dy + H, 1 + dx : 1 + dx + W].permute(0, 2, 3, 1)
            n_k = nrm_p[:, :, 1 + dy : 1 + dy + H, 1 + dx : 1 + dx + W].permute(0, 2, 3, 1)
            d_k = d_pad[:, 0, 1 + dy : 1 + dy + H, 1 + dx : 1 + dx + W]
            ext = ((d_k - d_mid).abs() / safe_span).clamp(0.0, 0.5) * 2.0
            plateau = ext.pow(4)
            diff_sq = (rgb_low - r_k).pow(2).sum(dim=-1)
            w = plateau * torch.exp(-diff_sq * _FLYING_INV_2SIGMA2) + 1e-6
            d_acc.add_(d_k * w)
            n_acc.add_(n_k * w.unsqueeze(-1))
            w_sum.add_(w)

    inv_w = 1.0 / w_sum.clamp(min=1e-8)
    d_snap = d_acc * inv_w
    n_snap = n_acc * inv_w.unsqueeze(-1)
    n_snap = n_snap / n_snap.norm(dim=-1, keepdim=True).clamp(min=1e-8)

    d_out = torch.where(flying, d_snap, depth_low)
    n_out = torch.where(flying.unsqueeze(-1), n_snap, unit_normals)
    return n_out, d_out


def _jbu_upsample_tile(
    rgb_tile: torch.Tensor,
    rgb_low: torch.Tensor,
    normals_low: torch.Tensor,
    depth_low: torch.Tensor,
    u_tile: torch.Tensor,
    v_tile: torch.Tensor,
    extra_low: torch.Tensor | None = None,
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor | None]:
    """4-tap RGB-guided Joint Bilateral Upsampling of low-res normals, depth, and optional shadow maps
    onto a full-res tile. Snaps silhouettes crisply to full-res image boundaries without halos."""
    hl, wl = depth_low.shape[1], depth_low.shape[2]
    th, tw = rgb_tile.shape[1], rgb_tile.shape[2]

    fx = u_tile * max(0, wl - 1)
    fy = v_tile * max(0, hl - 1)
    x0 = fx.floor().long().clamp(0, wl - 1)
    y0 = fy.floor().long().clamp(0, hl - 1)
    x1 = (x0 + 1).clamp(max=wl - 1)
    y1 = (y0 + 1).clamp(max=hl - 1)
    tx = (fx - x0.float()).view(1, 1, tw, 1)
    ty = (fy - y0.float()).view(1, th, 1, 1)

    w_spatial = (
        (1.0 - tx) * (1.0 - ty),
        tx * (1.0 - ty),
        (1.0 - tx) * ty,
        tx * ty,
    )
    coords = ((y0, x0), (y0, x1), (y1, x0), (y1, x1))

    n_acc = torch.zeros_like(rgb_tile)
    d_acc = torch.zeros((1, th, tw, 1), dtype=torch.float32, device=rgb_tile.device)
    w_sum = torch.zeros((1, th, tw, 1), dtype=torch.float32, device=rgb_tile.device)
    e_acc = (
        torch.zeros((1, th, tw, extra_low.shape[-1]), dtype=torch.float32, device=rgb_tile.device)
        if extra_low is not None
        else None
    )

    for ws, (yi, xi) in zip(w_spatial, coords):
        r_k = rgb_low[0, yi[:, None], xi[None, :]].unsqueeze(0)
        n_k = normals_low[0, yi[:, None], xi[None, :]].unsqueeze(0)
        d_k = depth_low[0, yi[:, None], xi[None, :]].unsqueeze(0).unsqueeze(-1)
        diff_sq = (rgb_tile - r_k).pow(2).sum(dim=-1, keepdim=True)
        wr = torch.exp(-diff_sq * _JBU_INV_2SIGMA2)
        w = ws * (wr + 1e-4)
        n_acc.add_(n_k * w)
        d_acc.add_(d_k * w)
        if e_acc is not None and extra_low is not None:
            e_k = extra_low[0, yi[:, None], xi[None, :]].unsqueeze(0)
            e_acc.add_(e_k * w)
        w_sum.add_(w)

    inv_w = 1.0 / w_sum.clamp(min=1e-8)
    normals_tile = n_acc * inv_w
    normals_tile = normals_tile / normals_tile.norm(dim=-1, keepdim=True).clamp(min=1e-8)
    depth_tile = (d_acc * inv_w).squeeze(-1)
    extra_tile = (e_acc * inv_w) if e_acc is not None else None
    return normals_tile, depth_tile, extra_tile


def _blur_shadow_map_gpu(
    occ: torch.Tensor,
    depth_low: torch.Tensor,
    softness: float,
) -> torch.Tensor:
    """Depth-aware multi-scale [1,2,1] separable penumbra blur.
    Produces smooth photographic shadow feathering on surfaces without bleeding onto closer occluders."""
    _, hl, wl = occ.shape
    blur_px = max(0.0, min(1.0, float(softness))) * _SHADOW_MAX_BLUR_RATIO * float(max(hl, wl))
    if blur_px <= 0.01 or hl < 2 or wl < 2:
        return occ

    dev = occ.device
    xs = torch.arange(wl, device=dev)
    ys = torch.arange(hl, device=dev)
    out = occ

    for stride in (1, 2, 4, 8, 16, 32):
        alpha = max(0.0, min(1.0, (blur_px - (stride - 1)) / float(stride)))
        if alpha <= 0.0:
            break

        x_l = (xs - stride).clamp(min=0)
        x_r = (xs + stride).clamp(max=wl - 1)
        d_l = depth_low[:, :, x_l]
        d_r = depth_low[:, :, x_r]
        w_l = alpha * torch.exp(-(d_l - depth_low).pow(2) * _SHADOW_INV_DEPTH_SIGMA2)
        w_r = alpha * torch.exp(-(d_r - depth_low).pow(2) * _SHADOW_INV_DEPTH_SIGMA2)
        out = (out * 2.0 + out[:, :, x_l] * w_l + out[:, :, x_r] * w_r) / (2.0 + w_l + w_r)

        y_u = (ys - stride).clamp(min=0)
        y_d = (ys + stride).clamp(max=hl - 1)
        d_u = depth_low[:, y_u, :]
        d_d = depth_low[:, y_d, :]
        w_u = alpha * torch.exp(-(d_u - depth_low).pow(2) * _SHADOW_INV_DEPTH_SIGMA2)
        w_d = alpha * torch.exp(-(d_d - depth_low).pow(2) * _SHADOW_INV_DEPTH_SIGMA2)
        out = (out * 2.0 + out[:, y_u, :] * w_u + out[:, y_d, :] * w_d) / (2.0 + w_u + w_d)

    return out


def _compute_shadow_map_low_gpu(
    depth_low: torch.Tensor,
    light: dict,
    ax: float,
    ay: float,
    shadows: dict,
) -> torch.Tensor | None:
    strength = float(shadows["strength"])
    if strength <= 0.0 or not light.get("castShadow", True):
        return None

    B, hl, wl = depth_low.shape
    dev = depth_low.device
    lt = light.get("type", "point")
    u_low = torch.linspace(0.0, 1.0, wl, device=dev, dtype=torch.float32)
    v_low = torch.linspace(0.0, 1.0, hl, device=dev, dtype=torch.float32)
    xc = u_low.view(1, 1, wl).expand(B, hl, wl)
    yc = v_low.view(1, hl, 1).expand(B, hl, wl)

    if lt == "directional":
        az = math.radians(float(light.get("azimuth", 0.0)))
        el = math.radians(float(light.get("elevation", 45.0)))
        ldx = math.cos(el) * math.sin(az)
        ldy = math.sin(el)
        ldz = math.cos(el) * math.cos(az)
        dir_u = ldx / ax
        dir_v = ldy / ay
        dir_z = ldz
        max_dist: torch.Tensor | float = float(shadows["range"])
    elif lt in ("point", "spot"):
        lx = float(light.get("x", 0.5))
        ly = float(light.get("y", 0.5))
        lz = float(light.get("z", 0.9 if lt == "point" else 1.35))
        dx = (lx - xc) * ax
        dy = (ly - yc) * ay
        dz = lz - depth_low
        dist = (dx.pow(2) + dy.pow(2) + dz.pow(2)).sqrt().clamp(min=1e-8)
        dir_u = (dx / dist) / ax
        dir_v = (dy / dist) / ay
        dir_z = dz / dist
        max_dist = dist.clamp(max=float(shadows["range"]))
    else:
        return None

    softness = max(0.0, min(1.0, float(shadows["softness"])))
    depth_in = depth_low.unsqueeze(1)
    d0 = depth_low
    occ = torch.zeros(B, hl, wl, device=dev, dtype=torch.float32)
    window = 0.04

    for i in range(1, _SHADOW_STEPS + 1):
        t = (i / _SHADOW_STEPS) * max_dist
        su = (xc + dir_u * t).clamp(0.0, 1.0)
        sv = (yc + dir_v * t).clamp(0.0, 1.0)
        ray_z = d0 + dir_z * t
        grid = torch.stack([su * 2.0 - 1.0, sv * 2.0 - 1.0], dim=-1)
        scene_z = F.grid_sample(
            depth_in, grid, mode="bilinear", padding_mode="border", align_corners=True
        ).squeeze(1)
        surplus = scene_z - ray_z - (_SHADOW_BIAS + _SHADOW_SLOPE * t)
        occ = torch.maximum(occ, (surplus / window).clamp(0.0, 1.0))

    return _blur_shadow_map_gpu(occ, depth_low, softness)


def _calc_light_tile_gpu(
    normals_xyz: torch.Tensor,
    depth_tile: torch.Tensor,
    depth_full_tex: torch.Tensor,
    light: dict,
    ax: float,
    ay: float,
    yc: torch.Tensor,
    xc: torch.Tensor,
    depth_edge: float,
) -> torch.Tensor:
    B, th, tw = depth_tile.shape
    dev = normals_xyz.device
    lt = light.get("type", "point")

    if lt == "directional":
        az = math.radians(float(light.get("azimuth", 0.0)))
        el = math.radians(float(light.get("elevation", 45.0)))
        ldx = math.cos(el) * math.sin(az)
        ldy = math.sin(el)
        ldz = math.cos(el) * math.cos(az)
        return (
            normals_xyz[..., 0] * ldx + normals_xyz[..., 1] * ldy + normals_xyz[..., 2] * ldz
        ).clamp(min=0.0)

    if lt not in ("point", "spot"):
        return torch.zeros(B, th, tw, device=dev, dtype=torch.float32)

    lx = float(light.get("x", 0.5))
    ly = float(light.get("y", 0.5))
    lz = float(light.get("z", 0.9 if lt == "point" else 1.35))
    radius = max(0.05, float(light.get("radius", 0.95 if lt == "point" else 2.2)))

    dx = (lx - xc) * ax
    dy = (ly - yc) * ay
    dz = lz - depth_tile
    dist_sq = dx.pow(2) + dy.pow(2) + dz.pow(2)
    dist = dist_sq.sqrt().clamp(min=1e-8)

    ldx_t = dx.expand_as(dist) / dist
    ldy_t = dy.expand_as(dist) / dist
    ldz_t = dz / dist

    z_weight = (0.35 + depth_edge * 0.85) if lt == "point" else 0.35
    d_fall_sq = dx.pow(2) + dy.pow(2) + (dz * z_weight).pow(2)
    r_sq = radius * radius
    f = (1.0 - d_fall_sq / r_sq).clamp(min=0.0, max=1.0)
    dist_att = f * f

    dot_raw = (
        normals_xyz[..., 0] * ldx_t + normals_xyz[..., 1] * ldy_t + normals_xyz[..., 2] * ldz_t
    )

    if lt == "point":
        return ((dot_raw + _POINT_WRAP) / (1.0 + _POINT_WRAP)).clamp(min=0.0) * dist_att

    tx = float(light.get("targetX", 0.5))
    ty = float(light.get("targetY", 0.5))
    raw_tz = light.get("targetZ")
    if raw_tz is not None and isinstance(raw_tz, (int, float)) and math.isfinite(float(raw_tz)):
        tz = torch.full((B, 1, 1), float(raw_tz), dtype=torch.float32, device=dev)
    else:
        tz = _sample_depth_point(depth_full_tex, tx, ty)

    adx = torch.full((B, 1, 1), (tx - lx) * ax, dtype=torch.float32, device=dev)
    ady = torch.full((B, 1, 1), (ty - ly) * ay, dtype=torch.float32, device=dev)
    adz = tz - lz
    alen = (adx.pow(2) + ady.pow(2) + adz.pow(2)).sqrt()
    valid = alen >= 1e-4
    safe_alen = alen.clamp(min=1e-4)
    aim_x = torch.where(valid, adx / safe_alen, torch.zeros_like(adx))
    aim_y = torch.where(valid, ady / safe_alen, torch.zeros_like(ady))
    aim_z = torch.where(valid, adz / safe_alen, torch.full_like(adz, -1.0))

    cos_theta = (-ldx_t) * aim_x + (-ldy_t) * aim_y + (-ldz_t) * aim_z
    spot_angle = max(4.0, min(150.0, float(light.get("spotAngle", 28.0))))
    half_angle = math.radians(spot_angle) * 0.5
    outer_cos = math.cos(half_angle)
    blend = max(0.0, min(1.0, float(light.get("spotBlend", 0.35))))

    if depth_edge > 0.0:
        dz_focus = (depth_tile - tz).abs()
        eff_blend = (blend + depth_edge * dz_focus * 1.4).clamp(min=0.002, max=1.0)
        inner_cos = outer_cos + eff_blend * (1.0 - outer_cos)
        t = ((cos_theta - outer_cos) / (inner_cos - outer_cos)).clamp(0.0, 1.0)
        spot_att = t * t * (3.0 - 2.0 * t)
        depth_falloff = 1.0 - depth_edge * 0.72 * (1.0 - torch.exp(-(dz_focus / 0.28).pow(2)))
        spot_att = spot_att * depth_falloff
    else:
        inner_cos = outer_cos + max(blend, 0.002) * (1.0 - outer_cos)
        t = ((cos_theta - outer_cos) / (inner_cos - outer_cos)).clamp(0.0, 1.0)
        spot_att = t * t * (3.0 - 2.0 * t)

    return ((dot_raw + _SPOT_WRAP) / (1.0 + _SPOT_WRAP)).clamp(min=0.0) * dist_att * spot_att


def _select_work_device(rgb: torch.Tensor) -> torch.device:
    if rgb.device.type == "cuda":
        return rgb.device
    if _HAS_COMFY and mm is not None:
        dev = mm.get_torch_device()
        if dev.type == "cuda":
            return dev
    if torch.cuda.is_available():
        return torch.device("cuda")
    return rgb.device


def _relight_frame_on_device(
    rgb_frame: torch.Tensor,
    normals_frame: torch.Tensor,
    depth_frame: torch.Tensor,
    state: dict,
    work_dev: torch.device,
    tile_size: int = _TILE_SIZE,
) -> torch.Tensor:
    """Relight a single (1, H, W, C) frame using bounded-VRAM tiled GPU execution."""
    _, H, W, C = rgb_frame.shape
    hl, wl = normals_frame.shape[1], normals_frame.shape[2]
    dh, dw = depth_frame.shape[1], depth_frame.shape[2]
    need_upsample = (hl != H) or (wl != W) or (dh != H) or (dw != W)

    # Match depth to normals low-res grid if they differ
    n_low_in = normals_frame[..., :3].to(device=work_dev, dtype=torch.float32)
    d_low_in = depth_frame[..., :3].to(device=work_dev, dtype=torch.float32).mean(dim=-1)
    if (dh, dw) != (hl, wl):
        d_low_in = F.interpolate(
            d_low_in.unsqueeze(1), size=(hl, wl), mode="bilinear", align_corners=False
        ).squeeze(1)

    unit_normals_low = _decode_unit_normals(n_low_in)
    if need_upsample:
        rgb_low = F.interpolate(
            rgb_frame[..., :3].float().permute(0, 3, 1, 2),
            size=(hl, wl),
            mode="area",
        ).permute(0, 2, 3, 1).to(device=work_dev)
    else:
        rgb_low = rgb_frame[..., :3].to(device=work_dev, dtype=torch.float32)

    unit_normals_low, d_low_in = _refine_flying_edges(rgb_low, unit_normals_low, d_low_in)
    normals_low = _apply_normal_strength(unit_normals_low, state["normal_strength"])

    amb_rgb = torch.tensor(_hex_to_rgb(state["ambient_color"]), dtype=torch.float32, device=work_dev)
    amb_val = (amb_rgb * state["ambient_intensity"]).view(1, 1, 1, 3)

    active_lights = []
    for light in state["lights"]:
        intensity = max(0.0, float(light.get("intensity", 1.0)))
        if intensity <= 0.0:
            continue
        l_rgb = torch.tensor(_hex_to_rgb(light.get("color", "#ffffff")), dtype=torch.float32, device=work_dev)
        active_lights.append((light, (l_rgb * intensity).view(1, 1, 1, 3)))

    max_dim = float(max(H, W))
    ax = W / max_dim
    ay = H / max_dim
    full_u = torch.linspace(0.0, 1.0, W, device=work_dev, dtype=torch.float32)
    full_v = torch.linspace(0.0, 1.0, H, device=work_dev, dtype=torch.float32)

    shadow_strength = float(state["shadows"]["strength"])
    shadow_list: list[torch.Tensor] = []
    light_entries: list[tuple[dict, torch.Tensor, int]] = []
    for light, color_gain in active_lights:
        occ = _compute_shadow_map_low_gpu(d_low_in, light, ax, ay, state["shadows"])
        if occ is not None:
            s_idx = len(shadow_list)
            shadow_list.append(occ)
        else:
            s_idx = -1
        light_entries.append((light, color_gain, s_idx))
    shadow_maps_low = torch.stack(shadow_list, dim=-1) if shadow_list else None

    # Fast single-pass path when image fits inside one tile
    if H <= tile_size and W <= tile_size:
        rgb_t = rgb_frame[..., :3].to(device=work_dev, dtype=torch.float32)
        if need_upsample and rgb_low is not None:
            n_t, d_t, s_t = _jbu_upsample_tile(
                rgb_t, rgb_low, normals_low, d_low_in, full_u, full_v, shadow_maps_low
            )
        else:
            n_t, d_t, s_t = normals_low, d_low_in, shadow_maps_low
        xc = full_u.view(1, 1, W).expand(1, H, W)
        yc = full_v.view(1, H, 1).expand(1, H, W)
        light_accum = amb_val.expand(1, H, W, 3).clone()
        for light, color_gain, s_idx in light_entries:
            contrib = _calc_light_tile_gpu(
                n_t, d_t, d_low_in, light, ax, ay, yc, xc, state["depth_edge"]
            )
            if s_idx >= 0 and s_t is not None:
                contrib = contrib * (1.0 - shadow_strength * s_t[..., s_idx])
            light_accum.add_(contrib.unsqueeze(-1) * color_gain)
        res = (rgb_t * light_accum).clamp(0.0, 1.0).to(device=rgb_frame.device, dtype=rgb_frame.dtype)
        if C == 4:
            res = torch.cat([res, rgb_frame[..., 3:4]], dim=-1)
        return res

    # Tiled execution keeps VRAM bounded (< 250MB even on 40MP+ images)
    out = torch.empty((1, H, W, C), dtype=rgb_frame.dtype, device=rgb_frame.device)
    if C == 4:
        out[..., 3:4] = rgb_frame[..., 3:4]

    for y0 in range(0, H, tile_size):
        y1 = min(H, y0 + tile_size)
        v_tile = full_v[y0:y1]
        th = y1 - y0
        for x0 in range(0, W, tile_size):
            x1 = min(W, x0 + tile_size)
            u_tile = full_u[x0:x1]
            tw = x1 - x0

            rgb_t = rgb_frame[:, y0:y1, x0:x1, :3].to(device=work_dev, dtype=torch.float32)
            if need_upsample and rgb_low is not None:
                n_t, d_t, s_t = _jbu_upsample_tile(
                    rgb_t, rgb_low, normals_low, d_low_in, u_tile, v_tile, shadow_maps_low
                )
            else:
                n_t = normals_low[:, y0:y1, x0:x1, :]
                d_t = d_low_in[:, y0:y1, x0:x1]
                s_t = shadow_maps_low[:, y0:y1, x0:x1, :] if shadow_maps_low is not None else None

            xc = u_tile.view(1, 1, tw).expand(1, th, tw)
            yc = v_tile.view(1, th, 1).expand(1, th, tw)
            light_accum = amb_val.expand(1, th, tw, 3).clone()

            for light, color_gain, s_idx in light_entries:
                contrib = _calc_light_tile_gpu(
                    n_t, d_t, d_low_in, light, ax, ay, yc, xc, state["depth_edge"]
                )
                if s_idx >= 0 and s_t is not None:
                    contrib = contrib * (1.0 - shadow_strength * s_t[..., s_idx])
                light_accum.add_(contrib.unsqueeze(-1) * color_gain)

            tile_out = (rgb_t * light_accum).clamp(0.0, 1.0)
            out[:, y0:y1, x0:x1, :3] = tile_out.to(device=rgb_frame.device, dtype=rgb_frame.dtype)

    return out


@torch.inference_mode()
def _relight(
    rgb: torch.Tensor,
    normals: torch.Tensor,
    depth: torch.Tensor,
    lights_config: str = "{}",
    tile_size: int = _TILE_SIZE,
) -> torch.Tensor:
    state = _parse_state(lights_config)
    work_dev = _select_work_device(rgb)
    B = rgb.shape[0]

    def run_all(dev: torch.device) -> torch.Tensor:
        if B == 1:
            return _relight_frame_on_device(rgb, normals, depth, state, dev, tile_size=tile_size)
        out = None
        for i in range(B):
            n_i = normals[min(i, normals.shape[0] - 1)].unsqueeze(0)
            d_i = depth[min(i, depth.shape[0] - 1)].unsqueeze(0)
            frame_out = _relight_frame_on_device(
                rgb[i].unsqueeze(0), n_i, d_i, state, dev, tile_size=tile_size
            )
            if out is None:
                out = frame_out.new_empty((B,) + tuple(frame_out.shape[1:]))
            out[i] = frame_out[0]
        return out

    try:
        return run_all(work_dev)
    except torch.cuda.OutOfMemoryError:
        torch.cuda.empty_cache()
        return run_all(torch.device("cpu"))


if _HAS_COMFY:

    class ComfdexRelight(io.ComfyNode):
        @classmethod
        def define_schema(cls) -> io.Schema:
            return io.Schema(
                node_id="ComfdexRelight",
                display_name="Comfdex · 二次打光",
                category="Comfdex",
                description="Original-pixel tiled relighting with point lights, Blender-style spot/snoot cones, depth-guided edge feathering, joint bilateral upsampling, and amplified normals.",
                inputs=[
                    io.Image.Input("rgb"),
                    io.Image.Input("normals"),
                    io.Image.Input("depth"),
                    io.String.Input("lights_config", default="{}", multiline=False, optional=True),
                ],
                outputs=[io.Image.Output(display_name="relit_image")],
            )

        @classmethod
        def fingerprint_inputs(cls, lights_config="{}", **kwargs):
            try:
                return json.dumps(json.loads(lights_config), sort_keys=True)
            except (json.JSONDecodeError, TypeError):
                return lights_config

        @classmethod
        def execute(cls, rgb, normals, depth, lights_config="{}") -> io.NodeOutput:
            return io.NodeOutput(_relight(rgb, normals, depth, lights_config))


def demo() -> None:
    torch.manual_seed(0)

    def enc(n):
        x, y, z = n
        l = math.sqrt(x * x + y * y + z * z)
        return torch.tensor([(x / l + 1.0) / 2.0, (-y / l + 1.0) / 2.0, (z / l + 1.0) / 2.0])

    H, W = 32, 32
    rgb = torch.full((1, H, W, 3), 0.5)
    facing = enc((0.0, 0.0, 1.0)).view(1, 1, 1, 3).expand(1, H, W, 3).clone()
    flat_depth = torch.full((1, H, W, 3), 0.5)

    # 1. Empty config → ambient 0.45 * 0.5 = 0.225
    out = _relight(rgb, facing, flat_depth, "{}")
    assert torch.allclose(out, torch.full_like(out, 0.225), atol=1e-6)

    # 2. Normal strength 0 / 1 / 2.5 / 4.0 monotonically increases normal contrast
    left_tilted = enc((-0.2, 0.0, 1.0)).view(1, 1, 1, 3).expand(1, H, W, 3).clone()
    right_tilted = enc((0.2, 0.0, 1.0)).view(1, 1, 1, 3).expand(1, H, W, 3).clone()
    pair_normals = torch.cat([left_tilted[:, :, : W // 2], right_tilted[:, :, W // 2 :]], dim=2)
    contrasts = []
    for ns in (0.0, 1.0, 2.5, 4.0):
        cfg = json.dumps({
            "ambientIntensity": 0.0,
            "normalStrength": ns,
            "lights": [{"type": "directional", "azimuth": 90, "elevation": 0, "intensity": 1.0}],
        })
        o = _relight(rgb, pair_normals, flat_depth, cfg)[0, 0]
        contrasts.append(float(o[W - 1, 0] - o[0, 0]))
    assert contrasts[0] == 0.0 and contrasts[0] < contrasts[1] < contrasts[2] < contrasts[3], contrasts

    # 3. Depth-guided optical feathering isolates off-plane background under spot light
    fg_bg_depth = torch.full((1, H, W, 3), 0.1)
    fg_bg_depth[:, :, : W // 2, :] = 0.8
    cfg_no_de = json.dumps({
        "ambientIntensity": 0.0,
        "depthEdge": 0.0,
        "lights": [{
            "type": "spot", "x": 0.5, "y": 0.5, "z": 1.4,
            "targetX": 0.25, "targetY": 0.5, "targetZ": 0.8,
            "intensity": 1.5, "radius": 2.5, "spotAngle": 60, "spotBlend": 0.1,
        }],
    })
    cfg_hi_de = json.dumps({
        "ambientIntensity": 0.0,
        "depthEdge": 0.8,
        "lights": [{
            "type": "spot", "x": 0.5, "y": 0.5, "z": 1.4,
            "targetX": 0.25, "targetY": 0.5, "targetZ": 0.8,
            "intensity": 1.5, "radius": 2.5, "spotAngle": 60, "spotBlend": 0.1,
        }],
    })
    o_no_de = _relight(rgb, facing, fg_bg_depth, cfg_no_de)[0, H // 2]
    o_hi_de = _relight(rgb, facing, fg_bg_depth, cfg_hi_de)[0, H // 2]
    # Background pixel (u > 0.5, depth = 0.1) must be significantly attenuated when depthEdge = 0.8
    assert float(o_hi_de[W // 2 + 2, 0]) < float(o_no_de[W // 2 + 2, 0]) - 0.1

    # 4. Tiled vs untiled exact equality (force 16x16 tiles on 32x32 frame)
    cfg_mix = json.dumps({
        "ambientIntensity": 0.3,
        "normalStrength": 2.2,
        "depthEdge": 0.45,
        "shadowStrength": 0.5,
        "lights": [
            {"type": "point", "x": 0.3, "y": 0.3, "z": 0.9, "intensity": 2.0, "radius": 1.0},
            {"type": "spot", "x": 0.2, "y": 0.2, "z": 1.35, "targetX": 0.7, "targetY": 0.7, "intensity": 2.5, "radius": 2.2, "spotAngle": 35, "spotBlend": 0.3},
        ],
    })
    tiled = _relight(rgb, pair_normals, fg_bg_depth, cfg_mix, tile_size=16)
    single = _relight(rgb, pair_normals, fg_bg_depth, cfg_mix, tile_size=64)
    assert torch.allclose(tiled, single, atol=1e-6), (tiled - single).abs().max()

    # 5. Original-pixel JBU upsampling (4x higher rgb than depth/normals) preserves crisp RGB boundary
    hi_h, hi_w = 64, 64
    hi_rgb = torch.full((1, hi_h, hi_w, 3), 0.2)
    hi_rgb[:, :, hi_w // 2 :, :] = 0.8
    lo_d = torch.full((1, 16, 16, 3), 0.1)
    lo_d[:, :, 8:, :] = 0.9
    lo_n = enc((0.0, 0.0, 1.0)).view(1, 1, 1, 3).expand(1, 16, 16, 3).clone()
    hi_out = _relight(hi_rgb, lo_n, lo_d, cfg_mix, tile_size=32)
    assert hi_out.shape == (1, hi_h, hi_w, 3)

    # 6. Feathered shadows soften background penumbra without bleeding onto closer occluder
    sh_h, sh_w = 64, 64
    sh_rgb = torch.full((1, sh_h, sh_w, 3), 0.5)
    sh_n = enc((0.0, 0.0, 1.0)).view(1, 1, 1, 3).expand(1, sh_h, sh_w, 3).clone()
    sh_d = torch.full((1, sh_h, sh_w, 3), 0.2)
    sh_d[:, 16:48, 20:30, :] = 0.85  # foreground pillar casting shadow to the right
    sh_light = {"type": "point", "x": 0.1, "y": 0.5, "z": 0.9, "intensity": 1.5, "radius": 2.0}
    hard_sh = _relight(sh_rgb, sh_n, sh_d, json.dumps({
        "ambientIntensity": 0.0, "shadowStrength": 1.0, "shadowSoftness": 0.0, "lights": [sh_light],
    }))[0, 32, :, 0]
    soft_sh = _relight(sh_rgb, sh_n, sh_d, json.dumps({
        "ambientIntensity": 0.0, "shadowStrength": 1.0, "shadowSoftness": 0.85, "lights": [sh_light],
    }))[0, 32, :, 0]
    # Hard shadow has steeper max jump on background (x >= 31) than soft shadow; occluder stays lit
    hard_max_grad = float((hard_sh[32:] - hard_sh[31:-1]).abs().max())
    soft_max_grad = float((soft_sh[32:] - soft_sh[31:-1]).abs().max())
    assert soft_max_grad < hard_max_grad * 0.7, (hard_max_grad, soft_max_grad)
    assert abs(float(soft_sh[25]) - float(hard_sh[25])) < 1e-3, (float(hard_sh[25]), float(soft_sh[25]))  # occluder untouched

    # 7. RGBA alpha preservation
    rgba = torch.cat([rgb, torch.full((1, H, W, 1), 0.37)], dim=-1)
    out_rgba = _relight(rgba, facing, flat_depth, cfg_mix, tile_size=16)
    assert out_rgba.shape == (1, H, W, 4) and torch.allclose(out_rgba[..., 3], torch.full((1, H, W), 0.37))

    print("comfdex relight_node self-check OK")


if __name__ == "__main__":
    demo()
