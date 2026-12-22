"""Comfdex 4K portrait finishing & hardware-aware VRAM auto-tuning nodes.

- ComfdexAutoVRAMProfile: detects GPU total VRAM at runtime to choose optimal
  SeedVR2 block-swap, VAE tile size, CLIP quantization switch, and Qwen working
  VRAM budget so 12 GB GPUs run safely without OOM while 24 GB GPUs run at full
  unthrottled speed.
- ComfdexSkinPolish: float32 CIE Lab frequency-aware portrait finisher with:
  1) shading_smoothness: automatically detects uneven/blotchy mid-frequency
     shading transitions (especially across shadow terminators down to L*=5)
     and smooths only non-smooth skin zones while preserving macro directional
     lighting, contrast, eyes, lashes, makeup markings, hair, and 4K pores.
  2) skin_texture: continuous 0.0..1.0 luminance micro-contrast slider strictly
     gated to skin planes (0.0 creamy soft, 0.50 neutral 4K natural pores,
     1.0 rich crisp photographic pores without harsh clipping).
"""
from __future__ import annotations

import logging
import torch
import torch.nn.functional as F
from comfy_api.latest import io

log = logging.getLogger(__name__)


def _smoothstep(edge0: float, edge1: float, x: torch.Tensor) -> torch.Tensor:
    t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _box_blur(x: torch.Tensor, radius: int) -> torch.Tensor:
    """Separable O(1)-like average blur with reflect padding; x is (1, C, H, W)."""
    h, w = x.shape[-2], x.shape[-1]
    if radius <= 0 or (h <= 1 and w <= 1):
        return x
    ry = min(radius, h - 1)
    rx = min(radius, w - 1)
    out = x
    if rx > 0:
        out = F.pad(out, (rx, rx, 0, 0), mode="reflect")
        out = F.avg_pool2d(out, kernel_size=(1, 2 * rx + 1), stride=1)
    if ry > 0:
        out = F.pad(out, (0, 0, ry, ry), mode="reflect")
        out = F.avg_pool2d(out, kernel_size=(2 * ry + 1, 1), stride=1)
    return out


def _fast_guided_filter(guide: torch.Tensor, src: torch.Tensor, radius: int, eps: float,
                        subsample: int = 1) -> torch.Tensor:
    """Fast edge-preserving guided filter in float32; guide is (1,1,H,W), src is (1,C,H,W)."""
    h, w = guide.shape[-2], guide.shape[-1]
    if subsample > 1 and min(h, w) >= subsample * 32:
        sh, sw = max(16, h // subsample), max(16, w // subsample)
        r_sub = max(1, round(radius / subsample))
        g_sub = F.interpolate(guide, size=(sh, sw), mode="area")
        p_sub = F.interpolate(src, size=(sh, sw), mode="area")
        mean_g = _box_blur(g_sub, r_sub)
        mean_p = _box_blur(p_sub, r_sub)
        corr_gg = _box_blur(g_sub * g_sub, r_sub)
        corr_gp = _box_blur(g_sub * p_sub, r_sub)
        var_g = (corr_gg - mean_g * mean_g).clamp_min(0.0)
        cov_gp = corr_gp - mean_g * mean_p
        a_sub = cov_gp / (var_g + eps)
        b_sub = mean_p - a_sub * mean_g
        mean_a = F.interpolate(_box_blur(a_sub, r_sub), size=(h, w), mode="bilinear", align_corners=False)
        mean_b = F.interpolate(_box_blur(b_sub, r_sub), size=(h, w), mode="bilinear", align_corners=False)
        return mean_a * guide + mean_b

    mean_g = _box_blur(guide, radius)
    mean_p = _box_blur(src, radius)
    var_g = (_box_blur(guide * guide, radius) - mean_g * mean_g).clamp_min(0.0)
    cov_gp = _box_blur(guide * src, radius) - mean_g * mean_p
    a = cov_gp / (var_g + eps)
    b = mean_p - a * mean_g
    return _box_blur(a, radius) * guide + _box_blur(b, radius)


def _srgb_to_lab(rgb: torch.Tensor) -> torch.Tensor:
    """Float32 sRGB (1, 3, H, W) in [0, 1] -> CIE Lab (L in [0,100], a/b in [-128,127])."""
    rgb_c = rgb.clamp(0.0, 1.0)
    lin = torch.where(rgb_c <= 0.04045, rgb_c / 12.92, ((rgb_c + 0.055) / 1.055).clamp_min(1e-7).pow(2.4))
    r, g, b = lin[:, 0:1], lin[:, 1:2], lin[:, 2:3]
    # sRGB D65 -> XYZ normalized by D65 reference white (0.95047, 1.0, 1.08883)
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    fx = torch.where(x > eps, x.clamp_min(1e-7).pow(1.0 / 3.0), (kappa * x + 16.0) / 116.0)
    fy = torch.where(y > eps, y.clamp_min(1e-7).pow(1.0 / 3.0), (kappa * y + 16.0) / 116.0)
    fz = torch.where(z > eps, z.clamp_min(1e-7).pow(1.0 / 3.0), (kappa * z + 16.0) / 116.0)

    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    bb = 200.0 * (fy - fz)
    return torch.cat((L, a, bb), dim=1)


def _lab_to_srgb(lab: torch.Tensor) -> torch.Tensor:
    """Float32 CIE Lab (1, 3, H, W) -> sRGB (1, 3, H, W) in [0, 1]."""
    L, a, bb = lab[:, 0:1], lab[:, 1:2], lab[:, 2:3]
    fy = (L + 16.0) / 116.0
    fx = a / 500.0 + fy
    fz = fy - bb / 200.0

    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    fx3 = fx * fx * fx
    fz3 = fz * fz * fz
    x = torch.where(fx3 > eps, fx3, (116.0 * fx - 16.0) / kappa) * 0.95047
    y = torch.where(L > kappa * eps, ((L + 16.0) / 116.0).pow(3.0), L / kappa)
    z = torch.where(fz3 > eps, fz3, (116.0 * fz - 16.0) / kappa) * 1.08883

    r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z
    g = -0.9692660 * x + 1.8760108 * y + 0.0415560 * z
    b = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z
    lin = torch.cat((r, g, b), dim=1).clamp(0.0, 1.0)
    srgb = torch.where(lin <= 0.0031308, lin * 12.92, 1.055 * lin.clamp_min(1e-7).pow(1.0 / 2.4) - 0.055)
    return srgb.clamp(0.0, 1.0)


def _sobel_mag(x: torch.Tensor) -> torch.Tensor:
    """Gradient magnitude on (1, C, H, W) -> (1, 1, H, W)."""
    c = x.shape[1]
    kx = torch.tensor([[-1.0, 0.0, 1.0], [-2.0, 0.0, 2.0], [-1.0, 0.0, 1.0]],
                      device=x.device, dtype=x.dtype).view(1, 1, 3, 3) / 8.0
    ky = kx.transpose(-1, -2)
    xp = F.pad(x, (1, 1, 1, 1), mode="reflect")
    gx = F.conv2d(xp, kx.expand(c, 1, 3, 3), groups=c)
    gy = F.conv2d(xp, ky.expand(c, 1, 3, 3), groups=c)
    return torch.sqrt((gx * gx + gy * gy).sum(dim=1, keepdim=True).clamp_min(1e-12))


def _skin_plane_mask(lab: torch.Tensor) -> torch.Tensor:
    """Shadow-inclusive skin plane mask protecting eyes, lashes, hair, lips, and makeup markings.

    Unlike legacy Lab skin masks that cut off at L*=26..40 (causing banding across shadowed cheeks),
    luminance smoothly extends down to L*=5..14 and chroma bounds normalize gently in dark shadows.
    """
    L, a, b = lab[:, 0:1], lab[:, 1:2], lab[:, 2:3]
    h, w = L.shape[-2], L.shape[-1]
    short = min(h, w)

    # 1. Shadow-inclusive luminance window (includes deep shadowed cheeks down to L*~8, rejects pure black hair)
    w_l = _smoothstep(6.5, 16.0, L) * _smoothstep(98.5, 92.0, L)

    # 2. Luminance-adaptive chromatic skin likelihood (rejects neutral gray walls & black/white hair!)
    # Human skin always has positive red-warm a* and nonzero chroma C=sqrt(a^2+b^2), even in cool backlit shadows.
    shadow_factor = _smoothstep(40.0, 14.0, L)
    chroma = torch.sqrt((a * a + b * b).clamp_min(1e-8))
    c_floor = 4.2 - 2.4 * shadow_factor     # >=4.2 in midtones/highlights (rejects gray wall!), >=1.8 in deep shadows
    w_chroma = _smoothstep(c_floor - 1.5, c_floor + 2.5, chroma)

    a_lo = 2.6 - 1.8 * shadow_factor        # >=2.6 in lit/midtone skin, >=0.8 in deep shadow skin
    b_lo = 0.5 - 2.5 * shadow_factor        # allows slightly cool outdoor backlit shadows (Skadi) while rejecting blue/cyan
    w_a = _smoothstep(a_lo - 1.8, a_lo + 2.4, a) * _smoothstep(34.0, 24.0, a)
    w_b = _smoothstep(b_lo - 2.5, b_lo + 3.0, b) * _smoothstep(34.0, 24.0, b)

    # Reject vivid green/cyan/blue wig hair, yellow-gold metal/blonde hair, and vivid crimson lips/ribbons
    w_not_cyan = _smoothstep(-2.0, 1.5, a)
    w_not_yellow_hair = _smoothstep(16.0, 8.0, b - 1.55 * a)
    w_not_crimson = _smoothstep(23.0, 14.5, a - 0.50 * b)

    skin_raw = w_l * w_chroma * w_a * w_b * w_not_cyan * w_not_yellow_hair * w_not_crimson
    r_skin = max(2, round(short * 0.006))
    skin_soft = _box_blur(skin_raw, r_skin).clamp(0.0, 1.0)

    # 3. Multi-scale structural edge protection (eyes, eyelashes, hair strands, red facepaint lines)
    # Compute at ~1024px working scale so edge thresholds are resolution-invariant from 512px to 4096px.
    work_scale = min(1.0, 1024.0 / max(1, short))
    if work_scale < 0.99:
        wh, ww = max(32, round(h * work_scale)), max(32, round(w * work_scale))
        lab_w = F.interpolate(lab, size=(wh, ww), mode="area")
    else:
        lab_w = lab

    g_l_fine = _sobel_mag(_box_blur(lab_w[:, 0:1], 1))
    g_l_med = _sobel_mag(_box_blur(lab_w[:, 0:1], 3))
    g_ab_fine = _sobel_mag(_box_blur(lab_w[:, 1:3], 1))
    # Strong luminance edges (eyelashes, irises, wig strands, hairpins) OR strong chroma edges (red makeup!)
    struct = torch.maximum(torch.maximum(g_l_fine, g_l_med * 1.25), g_ab_fine * 1.65)
    # Skin pores & gentle shadow rolloff have struct < 2.5; lashes/hair/eyeliner/red-makeup have struct > 5.0
    flat_w = 1.0 - _smoothstep(2.4, 6.8, struct)
    flat_w = _box_blur(flat_w, 2).clamp(0.0, 1.0)
    if work_scale < 0.99:
        flat_w = F.interpolate(flat_w, size=(h, w), mode="bilinear", align_corners=False)

    return (skin_soft * flat_w).clamp(0.0, 1.0)


@torch.no_grad()
def polish_skin_frame(rgb_hwc: torch.Tensor, skin_texture: float, shading_smoothness: float) -> torch.Tensor:
    """Process one (H, W, 3) float32 RGB frame in [0, 1]."""
    tex = float(max(0.0, min(1.0, skin_texture)))
    smooth = float(max(0.0, min(1.0, shading_smoothness)))
    if abs(tex - 0.5) < 1e-5 and smooth < 1e-5:
        return rgb_hwc

    device = torch.device("cuda") if torch.cuda.is_available() else torch.device("cpu")
    x = rgb_hwc.to(device=device, dtype=torch.float32).permute(2, 0, 1).unsqueeze(0).contiguous()
    h, w = x.shape[-2], x.shape[-1]
    short = min(h, w)

    lab = _srgb_to_lab(x)
    del x
    w_skin = _skin_plane_mask(lab)
    L = lab[:, 0:1].contiguous()
    ab = lab[:, 1:3].contiguous()
    del lab

    # Micro-pore separation (scale-aware; ~8 px at 4096px, ~3 px at 1440px)
    r_pore = max(2, round(short * 0.0020))
    sub_pore = 2 if short >= 2800 else 1
    L_base = _fast_guided_filter(L, L, radius=r_pore, eps=5.0 * 5.0, subsample=sub_pore)
    H_pore = L - L_base
    del L

    L_base_out = L_base
    ab_out = ab

    # 1) Adaptive non-smooth shading transition smoothing (automatic blotch/rolloff detector)
    if smooth > 1e-5:
        r1 = max(6, round(short * 0.015))
        r2 = max(14, round(short * 0.036))
        sub_mid = 4 if short >= 2400 else (2 if short >= 1000 else 1)

        # Edge-preserving multi-scale smooth shading surface (respects strong jaw/nose boundaries)
        L_even = 0.55 * _fast_guided_filter(L_base, L_base, radius=r1, eps=10.5 * 10.5, subsample=sub_mid)
        L_even.add_(_fast_guided_filter(L_base, L_base, radius=r2, eps=12.5 * 12.5, subsample=sub_mid), alpha=0.45)

        # Residual R measures strictly mid-frequency shading unevenness (0 where transition is already smooth!)
        R = L_base - L_even
        del L_even

        # Local non-smoothness energy E activates automatically where transitions are uneven/blotchy
        r_det = max(4, round(short * 0.016))
        if sub_mid > 1:
            sh, sw = max(16, h // sub_mid), max(16, w // sub_mid)
            R_sub = F.interpolate(R, size=(sh, sw), mode="area")
            E_sub = torch.sqrt(_box_blur(R_sub * R_sub, max(2, round(r_det / sub_mid))).clamp_min(1e-8))
            E = F.interpolate(E_sub, size=(h, w), mode="bilinear", align_corners=False)
            del R_sub, E_sub
        else:
            E = torch.sqrt(_box_blur(R * R, r_det).clamp_min(1e-8))

        # Gently prioritize shadow & terminator zones (L* < 60) where blotchy transitions stand out most
        eff_w = (w_skin * (_smoothstep(0.35, 2.4, E) * (1.0 + 0.35 * _smoothstep(62.0, 20.0, L_base))).clamp(0.0, 1.0)).clamp(0.0, 1.0)
        del E

        # Smooth non-smooth luminance patches while leaving macro directional light & contrast intact
        L_base_out = L_base - (0.88 * smooth) * eff_w * R.clamp(-11.0, 11.0)
        del R

        # Also clean uneven dark-skin chroma mottling (a*, b*) in the exact same uneven zones
        ab_even = _fast_guided_filter(L_base, ab, radius=r1, eps=11.0 * 11.0, subsample=sub_mid)
        ab_out = ab - (0.68 * smooth) * eff_w * (ab - ab_even).clamp(-6.5, 6.5)
        del ab_even, eff_w, ab
    del L_base

    # 2) Skin texture micro-contrast control (0.0 creamy soft, 0.50 neutral, 1.0 crisp 4K pores)
    if abs(tex - 0.5) >= 1e-5:
        if tex < 0.5:
            gain = 0.42 + (tex / 0.5) * 0.58  # 0.0 -> 0.42, 0.5 -> 1.00
            H_scaled = H_pore * gain
        else:
            gain = 1.0 + ((tex - 0.5) / 0.5) * 0.65  # 0.5 -> 1.00, 1.0 -> 1.65
            # Soft tanh compression prevents bright white speckles or over-crunchy black dots
            H_scaled = H_pore + (gain - 1.0) * 4.2 * torch.tanh(H_pore / 4.2)
        H_out = H_pore + w_skin * (H_scaled - H_pore)
        del H_scaled
    else:
        H_out = H_pore
    del H_pore, w_skin

    L_final = (L_base_out + H_out).clamp(0.0, 100.0)
    del L_base_out, H_out
    out_rgb = _lab_to_srgb(torch.cat((L_final, ab_out), dim=1))
    del L_final, ab_out
    return out_rgb.squeeze(0).permute(1, 2, 0).to(device=rgb_hwc.device, dtype=rgb_hwc.dtype)


class ComfdexSkinPolish(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ComfdexSkinPolish",
            display_name="Comfdex · 皮肤纹理与光影顺滑",
            category="Comfdex/image",
            description=(
                "float32 CIE Lab 商业精修精调：1) 光影过渡平滑自动检测暗部与明暗交界处不均匀过渡并顺滑衔接，"
                "不改变主光方向与宏观反差、不糊眼睫发丝与彩绘；2) 皮肤纹理独立控制皮肤毛孔反差（0.0 柔润奶油肌，"
                "0.50 自然真实 4K 肤质，1.0 强反差立体毛孔）。"
            ),
            inputs=[
                io.Image.Input("image"),
                io.Float.Input("skin_texture", default=0.50, min=0.0, max=1.0, step=0.05,
                               tooltip="皮肤纹理反差：0.0 柔润细腻；0.50 默认自然 4K 真实毛孔；1.0 强反差立体摄影质感。"),
                io.Float.Input("shading_smoothness", default=0.55, min=0.0, max=1.0, step=0.05,
                               tooltip="光影过渡平滑：自动平滑暗部与明暗交界线的不均匀过渡，保留原片影调对比与锐利五官；0.0 关闭。"),
            ],
            outputs=[io.Image.Output()],
        )

    @classmethod
    def execute(cls, image: torch.Tensor, skin_texture: float = 0.50, shading_smoothness: float = 0.55) -> io.NodeOutput:
        if abs(skin_texture - 0.5) < 1e-5 and shading_smoothness < 1e-5:
            return io.NodeOutput(image)
        frames = []
        for idx in range(image.shape[0]):
            frame = image[idx]
            polished_rgb = polish_skin_frame(frame[..., :3], skin_texture, shading_smoothness)
            if frame.shape[-1] == 4:
                frames.append(torch.cat((polished_rgb, frame[..., 3:4]), dim=-1))
            else:
                frames.append(polished_rgb)
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        return io.NodeOutput(torch.stack(frames, dim=0))


class ComfdexAutoVRAMProfile(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ComfdexAutoVRAMProfile",
            display_name="Comfdex · 显存自适应性能档位",
            category="Comfdex/performance",
            description=(
                "运行时自动检测显卡总显存，为 12G / 16G / 24G+ 自动匹配最优 CLIP 量化、Qwen 动态显存预算、"
                "VAE 分块与 SeedVR2 卸载块数：12G 稳跑不 OOM，24G 零卸载全速释放性能。"
            ),
            inputs=[
                io.Float.Input("override_vram_gb", default=0.0, min=0.0, max=48.0, step=1.0, optional=True,
                               tooltip="0 表示自动检测本机显卡总显存；可手动输入如 12 用于模拟 12G 显卡档位测试。"),
            ],
            outputs=[
                io.Boolean.Output(display_name="低显存W4A8编码器"),
                io.Float.Output(display_name="Qwen工作显存GiB"),
                io.Int.Output(display_name="Qwen_VAE分块"),
                io.Int.Output(display_name="SeedVR2卸载块数"),
                io.Boolean.Output(display_name="SeedVR2卸载IO"),
                io.Int.Output(display_name="SeedVR2_VAE分块"),
                io.String.Output(display_name="档位说明"),
            ],
        )

    @classmethod
    def execute(cls, override_vram_gb: float = 0.0) -> io.NodeOutput:
        if override_vram_gb > 0.0:
            vram_gb = float(override_vram_gb)
            source = "override"
        elif torch.cuda.is_available():
            vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024.0 ** 3)
            source = "cuda:0"
        else:
            vram_gb = 12.0
            source = "cpu-fallback"

        if vram_gb >= 20.0:
            # 24GB+ (RTX 3090/4090/5090): full INT8 CLIP, zero block swap, 1024 VAE tiles -> max speed!
            use_w4a8, qwen_budget, qwen_tile = False, 0.0, 1024
            swap_blocks, swap_io, svr_tile = 0, False, 1024
            label = f"24G+ 满血全速 ({vram_gb:.1f}GB {source} | INT8 | swap0 | tile1024)"
        elif vram_gb >= 14.5:
            # 16GB (RTX 4060 Ti 16G / 4080 / 5070 Ti): INT8 CLIP, light swap 10, 768 VAE tiles
            use_w4a8, qwen_budget, qwen_tile = False, 10.5, 768
            swap_blocks, swap_io, svr_tile = 10, True, 768
            label = f"16G 均衡高速 ({vram_gb:.1f}GB {source} | INT8 | swap10 | tile768)"
        elif vram_gb >= 10.5:
            # 12GB (RTX 3060 12G / 4070 / 4070S): W4A8 CLIP, 6.2 GiB Qwen working budget, swap 24, 512 VAE tiles
            use_w4a8, qwen_budget, qwen_tile = True, 6.2, 512
            swap_blocks, swap_io, svr_tile = 24, True, 512
            label = f"12G 稳跑优化 ({vram_gb:.1f}GB {source} | W4A8 | budget6.2G | swap24 | tile512)"
        else:
            # 8GB fallback: W4A8 CLIP, 4.5 GiB budget, swap 30, 512 VAE tiles
            use_w4a8, qwen_budget, qwen_tile = True, 4.5, 512
            swap_blocks, swap_io, svr_tile = 30, True, 512
            label = f"8G 极限低显存 ({vram_gb:.1f}GB {source} | W4A8 | budget4.5G | swap30 | tile512)"

        log.info("[ComfdexAutoVRAMProfile] %s", label)
        return io.NodeOutput(use_w4a8, qwen_budget, qwen_tile, swap_blocks, swap_io, svr_tile, label)
