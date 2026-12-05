"""Painterly watercolor losses: multi-scale CIELAB, Sobel edge saliency, and stroke priors."""

from __future__ import annotations

import torch
import torch.nn.functional as F

from .renderer import StrokeBatch


def srgb_to_lab(rgb: torch.Tensor) -> torch.Tensor:
    """Differentiable sRGB [..., 3] in [0, 1] -> CIELAB (L* in [0, 100], a*, b* ~ [-100, 100])."""
    rgb = rgb.clamp(1e-6, 1.0)
    # Approximate sRGB gamma -> linear (smooth for gradients)
    lin = torch.where(
        rgb <= 0.04045,
        rgb / 12.92,
        ((rgb + 0.055) / 1.055).clamp_min(1e-6) ** 2.4,
    )

    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    # D65 RGB -> XYZ
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = (0.2126729 * r + 0.7151522 * g + 0.0721750 * b) / 1.00000
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    delta = 6.0 / 29.0
    delta3 = delta ** 3

    def _f(t: torch.Tensor) -> torch.Tensor:
        return torch.where(
            t > delta3,
            t.clamp_min(1e-6) ** (1.0 / 3.0),
            t / (3.0 * delta * delta) + 4.0 / 29.0,
        )

    fx, fy, fz = _f(x), _f(y), _f(z)
    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    b_ch = 200.0 * (fy - fz)
    return torch.stack([L, a, b_ch], dim=-1)


def _sobel_gradients(img_nchw: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """Compute Sobel spatial gradients (gx, gy) on [N, C, H, W]."""
    C = img_nchw.shape[1]
    kx = torch.tensor(
        [[-1.0, 0.0, 1.0], [-2.0, 0.0, 2.0], [-1.0, 0.0, 1.0]],
        device=img_nchw.device,
        dtype=img_nchw.dtype,
    ).view(1, 1, 3, 3).expand(C, 1, 3, 3)
    ky = torch.tensor(
        [[-1.0, -2.0, -1.0], [0.0, 0.0, 0.0], [1.0, 2.0, 1.0]],
        device=img_nchw.device,
        dtype=img_nchw.dtype,
    ).view(1, 1, 3, 3).expand(C, 1, 3, 3)

    gx = F.conv2d(img_nchw, kx, padding=1, groups=C)
    gy = F.conv2d(img_nchw, ky, padding=1, groups=C)
    return gx, gy


def compute_edge_saliency(target_rgb: torch.Tensor) -> torch.Tensor:
    """Compute a soft edge-saliency map [H, W] in [1.0, 2.4] to prioritize silhouettes."""
    # Convert to luminance [1, 1, H, W]
    lum = (
        0.299 * target_rgb[..., 0]
        + 0.587 * target_rgb[..., 1]
        + 0.114 * target_rgb[..., 2]
    ).unsqueeze(0).unsqueeze(0)
    gx, gy = _sobel_gradients(lum)
    mag = torch.sqrt(gx * gx + gy * gy + 1e-6)
    # Dilate slightly via avg_pool so edges have a smooth capture basin
    mag = F.avg_pool2d(mag, kernel_size=5, stride=1, padding=2)
    norm = mag / (mag.mean() + 1e-5)
    return (1.0 + 0.7 * norm.clamp(0.0, 2.0)).squeeze(0).squeeze(0)


def watercolor_image_loss(
    rendered_rgb: torch.Tensor,
    target_rgb: torch.Tensor,
    edge_weight_map: torch.Tensor | None = None,
    stage: int = 1,
) -> dict[str, torch.Tensor]:
    """Multi-scale perceptual CIELAB + edge-gradient + bare-paper highlight loss.

    Args:
        rendered_rgb: [H, W, 3] in [0, 1]
        target_rgb: [H, W, 3] in [0, 1]
        edge_weight_map: optional [H, W] saliency weights
        stage: 0 (coarse wash), 1 (midtones), 2 (crisp details)
    """
    ren_lab = srgb_to_lab(rendered_rgb) / torch.tensor(
        [100.0, 128.0, 128.0], device=rendered_rgb.device, dtype=rendered_rgb.dtype
    )
    tgt_lab = srgb_to_lab(target_rgb) / torch.tensor(
        [100.0, 128.0, 128.0], device=target_rgb.device, dtype=target_rgb.dtype
    )

    ren_nchw = ren_lab.permute(2, 0, 1).unsqueeze(0)
    tgt_nchw = tgt_lab.permute(2, 0, 1).unsqueeze(0)

    # Multi-scale pyramid weights depend on painting stage:
    # Stage 0 emphasizes broad coarse color harmony; Stage 2 sharpens fine architectural structure.
    if stage == 0:
        scale_weights = [(1, 0.30), (2, 0.30), (4, 0.25), (8, 0.15)]
        edge_w = 0.14
    elif stage == 1:
        scale_weights = [(1, 0.45), (2, 0.28), (4, 0.18), (8, 0.09)]
        edge_w = 0.28
    else:
        scale_weights = [(1, 0.62), (2, 0.22), (4, 0.11), (8, 0.05)]
        edge_w = 0.42

    lab_loss = torch.zeros((), device=rendered_rgb.device)
    for scale, weight in scale_weights:
        if scale == 1:
            r_s, t_s = ren_nchw, tgt_nchw
            ew = edge_weight_map
        else:
            r_s = F.avg_pool2d(ren_nchw, kernel_size=scale, stride=scale)
            t_s = F.avg_pool2d(tgt_nchw, kernel_size=scale, stride=scale)
            ew = (
                F.avg_pool2d(
                    edge_weight_map.unsqueeze(0).unsqueeze(0),
                    kernel_size=scale,
                    stride=scale,
                ).squeeze(0).squeeze(0)
                if edge_weight_map is not None
                else None
            )
        # Smooth L1 in Lab space (robust to small texture noise, strong on hue/value)
        diff = torch.sqrt(((r_s - t_s) ** 2).sum(dim=1) + 1e-5)  # [1, h, w]
        if ew is not None:
            diff = diff * ew.unsqueeze(0)
        lab_loss = lab_loss + weight * diff.mean()

    # Gradient / silhouette alignment loss (luminance + chroma gradients)
    rgx, rgy = _sobel_gradients(ren_nchw)
    tgx, tgy = _sobel_gradients(tgt_nchw)
    grad_loss = (F.l1_loss(rgx, tgx) + F.l1_loss(rgy, tgy)) * 0.5

    # Bare-paper highlight preservation: watercolor cannot easily paint white over dark,
    # so strongly penalize over-darkening bright target highlights (> 0.72 luminance)
    tgt_lum = tgt_lab[..., 0]
    ren_lum = ren_lab[..., 0]
    bright_mask = torch.sigmoid((tgt_lum - 0.72) * 18.0)
    over_dark = F.relu(tgt_lum - ren_lum)
    highlight_loss = (bright_mask * over_dark * over_dark).mean()

    total = lab_loss + edge_w * grad_loss + 1.25 * highlight_loss
    return {
        "total": total,
        "lab": lab_loss,
        "grad": grad_loss,
        "highlight": highlight_loss,
    }


def stroke_regularization_loss(
    strokes: StrokeBatch,
    min_length: float = 0.025,
    max_length: float = 0.65,
    aspect: float = 1.5,
) -> torch.Tensor:
    """Painterly heuristics discouraging tiny dots, muddy 9-pigment mixes, and off-canvas drift."""
    full_len = 2.0 * strokes.half_len
    short_pen = F.relu(min_length - full_len).pow(2).mean()
    long_pen = F.relu(full_len - max_length).pow(2).mean()

    # Pigment purity: real watercolorists mix 1-3 pigments per stroke, not all 9
    p = strokes.pigments.clamp_min(1e-6)
    entropy = -(p * torch.log(p)).sum(dim=-1).mean()
    mud_pen = F.relu(entropy - 0.85)

    # Keep centers near canvas bounds (allow slight natural wash bleed off edges)
    oob_pen = (
        F.relu(-strokes.cx - 0.08).pow(2)
        + F.relu(strokes.cx - 1.08).pow(2)
        + F.relu(-strokes.cy - 0.08).pow(2)
        + F.relu(strokes.cy - 1.08).pow(2)
    ).mean()

    return 2.0 * short_pen + 0.5 * long_pen + 0.015 * mud_pen + 2.0 * oob_pen
