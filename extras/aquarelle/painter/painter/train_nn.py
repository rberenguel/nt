"""Zero-Shot Universal Neural Watercolor Painter (Self-Supervised Paint-Transformer Style).

Trained WITHOUT needing a real photo dataset (zero overfitting to a small photo set!) so it
generalizes to ANY arbitrary image dropped into extras/aquarelle/photos/:
  - 60% Self-Supervised Inverse-Renderer batches: renders random ground-truth K-M chisel
    strokes onto random partially-painted canvases and supervises BOTH exact stroke params
    (with 180°-invariant double-angle cos2θ/sin2θ) AND differentiable K-M Lab rendering.
  - 40% Arbitrary Non-Stroke Abstract/Geometric batches: smooth gradients, rotated shapes,
    window grids, nocturnes, curves, and textures rendered through differentiable K-M optics
    so the NN learns to abstract arbitrary real-world photos into expressive watercolor strokes.

Exports a single compact ONNX file (~8 MB) that extras/aquarelle/index.html runs LIVE in the
browser with adaptive error-guided tiling (1x1 -> 2x2 -> 4x4 -> 6x6 focal details).

Tensor contract (shared with extras/aquarelle/aquarelle.js):
  Input  'image_pair': float32[B, 10, 128, 128]
      ch 0..2: target_patch RGB in [0, 1]
      ch 3..5: canvas_patch RGB in [0, 1]
      ch 6..8: target_patch - canvas_patch
      ch 9:    progress scalar in [0, 1] broadcast over 128x128
  Output 'strokes':    float32[B, 16, 10 + P]  (P = 9 pigments -> [B, 16, 19])
      0..1:   cx, cy in patch-local [0, 1]^2
      2..3:   cos(2*angle), sin(2*angle)  (180°-symmetric unit vector -> angle = 0.5*atan2)
      4..5:   half_len, half_wid (patch-local units)
      6:      bend in [-0.18, 0.18]
      7:      flatness in [0.15, 0.60]
      8..8+P: pigment simplex weights (Titanium White unlocked when progress >= 0.60)
      8+P:    load (optical thickness; 0 when cell matches target)
      9+P:    wetness in [0, 1]
"""

from __future__ import annotations

import argparse
import json
import math
import random
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image, ImageDraw, ImageFilter

from .km import PigmentPalette
from .losses import compute_edge_saliency, srgb_to_lab, stroke_regularization_loss, watercolor_image_loss
from .paint import dicts_to_stroke_batch, load_target_image, save_rgb_png, select_device, stroke_batch_to_dicts
from .renderer import DifferentiableWatercolorRenderer, StrokeBatch

PATCH_SIZE = 128


class ResBlock(nn.Module):
    def __init__(self, in_ch: int, out_ch: int, stride: int = 1):
        super().__init__()
        self.conv1 = nn.Conv2d(in_ch, out_ch, 3, stride=stride, padding=1, bias=False)
        self.gn1 = nn.GroupNorm(8, out_ch)
        self.conv2 = nn.Conv2d(out_ch, out_ch, 3, stride=1, padding=1, bias=False)
        self.gn2 = nn.GroupNorm(8, out_ch)
        self.skip = (
            nn.Sequential(nn.Conv2d(in_ch, out_ch, 1, stride=stride, bias=False), nn.GroupNorm(8, out_ch))
            if stride != 1 or in_ch != out_ch
            else nn.Identity()
        )

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        h = F.silu(self.gn1(self.conv1(x)))
        h = self.gn2(self.conv2(h))
        return F.silu(h + self.skip(x))


class UniversalWatercolorNet(nn.Module):
    """Fully-convolutional 4x4 spatial-anchor universal inverse watercolor renderer (~2.1M params)."""

    def __init__(self, num_pigments: int = 9, opaque_indices: tuple[int, ...] = (8,)):
        super().__init__()
        self.num_pigments = num_pigments
        self.out_dim = 10 + num_pigments

        # Fixed Sobel edge filters on target & residual luminance -> instant orientation cues!
        sobel_x = torch.tensor([[-1.0, 0.0, 1.0], [-2.0, 0.0, 2.0], [-1.0, 0.0, 1.0]]) * 0.25
        sobel_y = sobel_x.t()
        sobel_k = torch.stack([sobel_x, sobel_y], dim=0).unsqueeze(1)  # [2, 1, 3, 3]
        self.register_buffer("sobel_k", sobel_k)

        # 10 input channels + 4 Sobel (tgt_gx, tgt_gy, diff_gx, diff_gy) = 14 channels
        self.backbone = nn.Sequential(
            nn.Conv2d(14, 48, 3, stride=2, padding=1, bias=False),
            nn.GroupNorm(8, 48),
            nn.SiLU(),
            ResBlock(48, 80, stride=2),
            ResBlock(80, 128, stride=2),
            ResBlock(128, 160, stride=2),
            ResBlock(160, 192, stride=2),
            ResBlock(192, 192, stride=1),
        )
        self.head = nn.Conv2d(192, self.out_dim, kernel_size=1)

        gy, gx = torch.meshgrid(
            (torch.arange(4, dtype=torch.float32) + 0.5) / 4.0,
            (torch.arange(4, dtype=torch.float32) + 0.5) / 4.0,
            indexing="ij",
        )
        centers = torch.stack([gx.reshape(-1), gy.reshape(-1)], dim=-1).unsqueeze(0)
        self.register_buffer("cell_centers", centers)

        opaque_vec = torch.zeros(1, 1, num_pigments, dtype=torch.float32)
        for idx in opaque_indices:
            if 0 <= idx < num_pigments:
                opaque_vec[0, 0, idx] = 1.0
        self.register_buffer("opaque_vec", opaque_vec)

    def forward(self, image_pair: torch.Tensor) -> torch.Tensor:
        """Predict 16 decoded patch-local chisel/round strokes [B, 16, 10 + P]."""
        tgt_lum = 0.299 * image_pair[:, 0:1] + 0.587 * image_pair[:, 1:2] + 0.114 * image_pair[:, 2:3]
        diff_lum = 0.299 * image_pair[:, 6:7] + 0.587 * image_pair[:, 7:8] + 0.114 * image_pair[:, 8:9]
        tgt_edges = F.conv2d(tgt_lum, self.sobel_k, padding=1)    # [B, 2, 128, 128]
        diff_edges = F.conv2d(diff_lum, self.sobel_k, padding=1)  # [B, 2, 128, 128]
        x = torch.cat([image_pair, tgt_edges, diff_edges], dim=1) # [B, 14, 128, 128]

        feat = self.backbone(x)
        raw = self.head(feat).flatten(2).transpose(1, 2)  # [B, 16, D]
        prog = image_pair[:, 9:10, 0:1, 0:1].squeeze(-1) # [B, 1, 1]

        center = (self.cell_centers + 0.16 * torch.tanh(raw[:, :, 0:2])).clamp(0.0, 1.0)
        # 180°-invariant double-angle unit vector (cos 2θ, sin 2θ)
        dir_raw = raw[:, :, 2:4]
        dir_norm = torch.sqrt((dir_raw * dir_raw).sum(dim=-1, keepdim=True) + 1e-6)
        dir2 = dir_raw / dir_norm

        # Elongated painterly brush proportions (prevents square window-stamp dabs!)
        len_lo = 0.12 * (1.0 - prog) + 0.08 * prog
        len_hi = 0.48 * (1.0 - prog) + 0.40 * prog
        wid_lo = 0.05 * (1.0 - prog) + 0.016 * prog
        wid_hi = 0.24 * (1.0 - prog) + 0.10 * prog

        hl = len_lo + (len_hi - len_lo) * torch.sigmoid(raw[:, :, 4:5])
        hw = wid_lo + (wid_hi - wid_lo) * torch.sigmoid(raw[:, :, 5:6])
        bend = (0.18 * (1.0 - prog) + 0.10 * prog) * torch.tanh(raw[:, :, 6:7])
        flat = 0.12 + 0.42 * torch.sigmoid(raw[:, :, 7:8])

        pig_logits = raw[:, :, 8 : 8 + self.num_pigments]
        allow_opaque = torch.sigmoid((prog - 0.52) * 40.0)
        pig_logits = pig_logits - (1.0 - allow_opaque) * self.opaque_vec * 25.0
        pigments = F.softmax(pig_logits, dim=-1)

        # Higher late load capacity so Titanium White gouache highlights pop crisply over dark washes
        load_max = 1.65 * (1.0 - prog) + 2.40 * prog
        load = load_max * torch.sigmoid(raw[:, :, 8 + self.num_pigments : 9 + self.num_pigments] - 0.75)

        wet_lo = 0.60 * (1.0 - prog) + 0.06 * prog
        wet_hi = 0.92 * (1.0 - prog) + 0.34 * prog
        wetness = wet_lo + (wet_hi - wet_lo) * torch.sigmoid(
            raw[:, :, 9 + self.num_pigments : 10 + self.num_pigments]
        )

        return torch.cat([center, dir2, hl, hw, bend, flat, pigments, load, wetness], dim=-1)


def decode_tile_strokes(
    pred_16: torch.Tensor,
    num_pigments: int,
    tile_x: float,
    tile_y: float,
    tile_w: float,
    tile_h: float,
    aspect: float = 1.0,
    min_load: float = 0.0,
) -> StrokeBatch:
    """Map [16, 10+P] patch-local strokes (with double-angle cos2θ/sin2θ) to full-canvas StrokeBatch."""
    if min_load > 0.0:
        keep = pred_16[:, 8 + num_pigments] >= min_load
        pred_16 = pred_16[keep]

    sx_iso = tile_w * aspect
    sy_iso = tile_h

    cx = tile_x + pred_16[:, 0] * tile_w
    cy = tile_y + pred_16[:, 1] * tile_h
    angle_local = 0.5 * torch.atan2(pred_16[:, 3], pred_16[:, 2])
    cos_a = torch.cos(angle_local)
    sin_a = torch.sin(angle_local)

    vx = cos_a * sx_iso
    vy = sin_a * sy_iso
    nx = -sin_a * sx_iso
    ny = cos_a * sy_iso

    angle = torch.atan2(vy, vx)
    hl = pred_16[:, 4] * torch.sqrt(vx * vx + vy * vy + 1e-8)
    hw = pred_16[:, 5] * torch.sqrt(nx * nx + ny * ny + 1e-8)
    bend = pred_16[:, 6]
    flat = pred_16[:, 7]
    pigments = pred_16[:, 8 : 8 + num_pigments]
    load = pred_16[:, 8 + num_pigments]
    wetness = pred_16[:, 9 + num_pigments]

    return StrokeBatch(
        cx=cx, cy=cy, angle=angle, half_len=hl, half_wid=hw,
        bend=bend, flatness=flat, pigments=pigments, load=load, wetness=wetness,
    )


def pack_patch_input(
    target_128: torch.Tensor, canvas_128: torch.Tensor, progress: float
) -> torch.Tensor:
    """Pack [128, 128, 3] target & canvas + progress -> [1, 10, 128, 128]."""
    tgt = target_128.permute(2, 0, 1).unsqueeze(0)
    can = canvas_128.permute(2, 0, 1).unsqueeze(0)
    diff = tgt - can
    prog = torch.full((1, 1, PATCH_SIZE, PATCH_SIZE), progress, device=target_128.device, dtype=target_128.dtype)
    return torch.cat([tgt, can, diff, prog], dim=1)


# ── Self-Supervised Infinite Training Data Generators (Zero Dataset Required!) ─

def _sample_random_pigment_weights_cpu(
    n: int,
    num_pigments: int,
    allow_opaque: bool,
    opaque_flags: list[bool],
    prefer_gouache_highlights: bool = False,
) -> torch.Tensor:
    """Build pigment mixes on CPU first (avoids 100+ synchronous MPS scalar stalls per step!)."""
    allowed = [i for i in range(num_pigments) if allow_opaque or not opaque_flags[i]]
    opaque_ids = [i for i in range(num_pigments) if opaque_flags[i]]
    trans_ids = [i for i in range(num_pigments) if not opaque_flags[i]]
    w = torch.zeros(n, num_pigments, dtype=torch.float32)
    for i in range(n):
        if prefer_gouache_highlights and opaque_ids and random.random() < 0.72:
            white_idx = opaque_ids[0]
            if random.random() < 0.45:
                w[i, white_idx] = 1.0
            else:
                tint = random.choice(trans_ids)
                a = random.uniform(0.65, 0.90)
                w[i, white_idx] = a
                w[i, tint] = 1.0 - a
        elif random.random() < 0.45:
            w[i, random.choice(allowed)] = 1.0
        else:
            p1, p2 = random.sample(allowed, 2)
            a = random.uniform(0.25, 0.75)
            w[i, p1] = a
            w[i, p2] = 1.0 - a
    return w


@torch.no_grad()
def sample_self_supervised_batch(
    renderer: DifferentiableWatercolorRenderer,
    palette: PigmentPalette,
    cell_centers: torch.Tensor,
    progress_list: list[float],
    opaque_flags: list[bool],
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor]:
    """Vectorized GPU batch generator with CPU-built tables -> zero MPS scalar sync stalls!"""
    device = renderer.device
    B = len(progress_list)
    P = palette.num_pigments

    # 1. Build background pigment & load tables on CPU, transfer ONCE to GPU
    n_bg = 16
    bg_pig_cpu = torch.zeros(B, n_bg, P, dtype=torch.float32)
    bg_load_cpu = torch.zeros(B, n_bg, dtype=torch.float32)
    gouache_flags: list[bool] = []

    for b, prog in enumerate(progress_list):
        allow_opaque = prog >= 0.55
        g_mode = allow_opaque and (random.random() < 0.45)
        gouache_flags.append(g_mode)
        if g_mode or random.random() < 0.65:
            k_active = random.randint(10, n_bg) if g_mode else random.randint(4, n_bg)
            if g_mode:
                dark_ids = [0, 4, 5, 7]
                for k in range(k_active):
                    p1, p2 = random.sample(dark_ids, 2)
                    a = random.uniform(0.3, 0.8)
                    bg_pig_cpu[b, k, p1] = a
                    bg_pig_cpu[b, k, p2] = 1.0 - a
                bg_load_cpu[b, :k_active] = 0.8 + 1.8 * torch.rand(k_active)
            else:
                bg_pig_cpu[b, :k_active] = _sample_random_pigment_weights_cpu(k_active, P, False, opaque_flags)
                bg_load_cpu[b, :k_active] = 0.15 + 1.4 * torch.rand(k_active)
        empty = bg_pig_cpu[b].sum(dim=-1) < 1e-4
        bg_pig_cpu[b, empty, 0] = 1.0

    # Active mask & GT pigments built on CPU -> single GPU transfer
    active_cpu = (torch.rand(B, 16) < 0.55).float()
    for b in range(B):
        if active_cpu[b].sum() < 2:
            active_cpu[b, random.sample(range(16), 3)] = 1.0
    pigments_cpu = torch.stack(
        [
            _sample_random_pigment_weights_cpu(
                16, P, progress_list[b] >= 0.55, opaque_flags, prefer_gouache_highlights=gouache_flags[b]
            )
            for b in range(B)
        ],
        dim=0,
    )

    c0 = renderer.blank_canvas().unsqueeze(0).expand(B, -1, -1, -1).clone()
    bg_batch = StrokeBatch(
        cx=torch.rand(B, n_bg, device=device),
        cy=torch.rand(B, n_bg, device=device),
        angle=(torch.rand(B, n_bg, device=device) - 0.5) * math.pi,
        half_len=0.14 + 0.40 * torch.rand(B, n_bg, device=device),
        half_wid=0.08 + 0.25 * torch.rand(B, n_bg, device=device),
        bend=(torch.rand(B, n_bg, device=device) - 0.5) * 0.22,
        flatness=0.12 + 0.40 * torch.rand(B, n_bg, device=device),
        pigments=bg_pig_cpu.to(device),
        load=bg_load_cpu.to(device),
        wetness=0.50 + 0.42 * torch.rand(B, n_bg, device=device),
    )
    c0 = renderer.render_batch(bg_batch, base_canvases=c0)

    # 2. Generate all B x 16 ground-truth cell strokes & render targets in ONE batched GPU pass
    prog_t = torch.tensor(progress_list, device=device, dtype=torch.float32).view(B, 1)
    centers = cell_centers.expand(B, 16, 2).to(device)
    active = active_cpu.to(device)

    cx = (centers[:, :, 0] + (torch.rand(B, 16, device=device) - 0.5) * 0.28).clamp(0.02, 0.98)
    cy = (centers[:, :, 1] + (torch.rand(B, 16, device=device) - 0.5) * 0.28).clamp(0.02, 0.98)
    angle = (torch.rand(B, 16, device=device) - 0.5) * math.pi
    cos2 = torch.cos(2.0 * angle)
    sin2 = torch.sin(2.0 * angle)

    len_lo = 0.12 * (1.0 - prog_t) + 0.08 * prog_t
    len_hi = 0.45 * (1.0 - prog_t) + 0.36 * prog_t
    wid_lo = 0.05 * (1.0 - prog_t) + 0.018 * prog_t
    wid_hi = 0.22 * (1.0 - prog_t) + 0.09 * prog_t

    hl = len_lo + (len_hi - len_lo) * torch.rand(B, 16, device=device)
    hw = wid_lo + (wid_hi - wid_lo) * torch.rand(B, 16, device=device)
    hl = torch.maximum(hl, hw * 1.6)
    bend = (0.16 * (1.0 - prog_t) + 0.09 * prog_t) * (2.0 * torch.rand(B, 16, device=device) - 1.0)
    flat = 0.12 + 0.42 * torch.rand(B, 16, device=device)

    pigments = pigments_cpu.to(device)
    load_hi = 1.60 * (1.0 - prog_t) + 2.30 * prog_t
    load_lo = torch.tensor([0.70 if g else 0.20 for g in gouache_flags], device=device).view(B, 1)
    load = (load_lo + (load_hi - load_lo) * torch.rand(B, 16, device=device)) * active
    wet_lo = 0.60 * (1.0 - prog_t) + 0.06 * prog_t
    wet_hi = 0.92 * (1.0 - prog_t) + 0.34 * prog_t
    wet = wet_lo + (wet_hi - wet_lo) * torch.rand(B, 16, device=device)

    gt_batch = StrokeBatch(
        cx=cx, cy=cy, angle=angle, half_len=hl, half_wid=hw,
        bend=bend, flatness=flat, pigments=pigments, load=load, wetness=wet,
    )
    targets = renderer.render_batch(gt_batch, base_canvases=c0)

    gt_vecs = torch.cat(
        [
            cx.unsqueeze(-1), cy.unsqueeze(-1),
            cos2.unsqueeze(-1), sin2.unsqueeze(-1),
            hl.unsqueeze(-1), hw.unsqueeze(-1),
            bend.unsqueeze(-1), flat.unsqueeze(-1),
            pigments,
            load.unsqueeze(-1), wet.unsqueeze(-1),
        ],
        dim=-1,
    )
    return c0, targets, gt_vecs, active


def make_arbitrary_diverse_patch(size: int = PATCH_SIZE) -> torch.Tensor:
    """Synthesize diverse arbitrary visual patterns (gradients, architecture, curves, night lights, nature)
    so the NN learns to paint ANY non-stroke real-world photo patch!"""
    img = Image.new("RGB", (size, size))
    draw = ImageDraw.Draw(img)

    # Background linear gradient (random dark/bright/warm/cool)
    c1 = tuple(random.randint(10, 245) for _ in range(3))
    c2 = tuple(random.randint(10, 245) for _ in range(3))
    horiz = random.random() < 0.35
    for i in range(size):
        t = i / max(1, size - 1)
        col = tuple(int(c1[k] * (1 - t) + c2[k] * t) for k in range(3))
        if horiz:
            draw.line([(i, 0), (i, size)], fill=col)
        else:
            draw.line([(0, i), (size, i)], fill=col)

    # Layer 4..14 diverse geometric / architectural / organic elements
    for _ in range(random.randint(4, 14)):
        col = tuple(random.randint(8, 250) for _ in range(3))
        kind = random.random()
        x0, y0 = random.randint(-15, size - 10), random.randint(-15, size - 10)
        w, h = random.randint(10, size // 2), random.randint(10, size // 2)
        if kind < 0.40:
            draw.rectangle([x0, y0, x0 + w, y0 + h], fill=col)
        elif kind < 0.65:
            draw.ellipse([x0, y0, x0 + w, y0 + h], fill=col)
        elif kind < 0.85:
            pts = [(x0, y0), (x0 + w, y0 + random.randint(-15, h)), (x0 + random.randint(-15, w), y0 + h)]
            draw.polygon(pts, fill=col)
        else:
            # Fine architectural lines / lit window bars
            x1, y1 = x0 + random.randint(-40, 40), y0 + random.randint(-40, 40)
            draw.line([(x0, y0), (x1, y1)], fill=col, width=random.randint(2, 6))

    if random.random() < 0.35:
        img = img.filter(ImageFilter.GaussianBlur(radius=random.uniform(0.8, 2.5)))

    arr = np.asarray(img, dtype=np.float32) / 255.0
    return torch.from_numpy(arr)


def collect_image_paths(data_dir: Path | None) -> list[Path]:
    if data_dir is None:
        return []
    exts = {".jpg", ".jpeg", ".png", ".webp"}
    return sorted(p for p in data_dir.rglob("*") if p.suffix.lower() in exts and p.is_file())


def sample_arbitrary_pair(
    renderer: DifferentiableWatercolorRenderer,
    image_paths: list[Path],
    progress: float,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Generate an arbitrary (canvas_0, target) pair for non-stroke image abstraction."""
    device = renderer.device
    if image_paths and random.random() < 0.45:
        img = Image.open(random.choice(image_paths)).convert("RGB")
        w, h = img.size
        crop_frac = random.uniform(0.25, 1.0)
        cw = max(32, int(min(w, h) * crop_frac))
        cx = random.randint(0, max(0, w - cw))
        cy = random.randint(0, max(0, h - cw))
        img = img.crop((cx, cy, cx + cw, cy + cw)).resize((PATCH_SIZE, PATCH_SIZE), Image.Resampling.LANCZOS)
        if random.random() < 0.5:
            img = img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        target = torch.from_numpy(np.asarray(img, dtype=np.float32) / 255.0).to(device)
    else:
        target = make_arbitrary_diverse_patch(PATCH_SIZE).to(device)

    # Starting canvas: blank paper at low progress, or blurred coarse underpainting at higher progress!
    if progress < 0.25 or random.random() < 0.35:
        c0 = renderer.blank_canvas()
    else:
        k = 21 if progress < 0.65 else 9
        t_nchw = target.permute(2, 0, 1).unsqueeze(0)
        blurred = F.avg_pool2d(t_nchw, kernel_size=k, stride=1, padding=k // 2).squeeze(0).permute(1, 2, 0)
        # Mix slightly toward blank paper (simulating unfinished lighter watercolor underpainting)
        mix_w = random.uniform(0.10, 0.45)
        c0 = (blurred * (1.0 - mix_w) + renderer.blank_canvas() * mix_w).clamp(0.0, 1.0)
    return c0, target


def export_onnx(model: UniversalWatercolorNet, onnx_path: Path) -> None:
    onnx_path.parent.mkdir(parents=True, exist_ok=True)
    model_cpu = model.to("cpu").eval()
    dummy = torch.randn(1, 10, PATCH_SIZE, PATCH_SIZE, dtype=torch.float32)
    torch.onnx.export(
        model_cpu,
        (dummy,),
        str(onnx_path),
        input_names=["image_pair"],
        output_names=["strokes"],
        opset_version=17,
        do_constant_folding=True,
        dynamo=False,
    )
    size_mb = onnx_path.stat().st_size / (1024 * 1024)
    print(f"[aquarelle-train] Exported universal browser ONNX -> {onnx_path} ({size_mb:.2f} MB)")


def train(
    data_dir: Path | None,
    save_path: Path,
    onnx_path: Path | None = None,
    steps: int = 800,
    batch_size: int = 4,
    lr: float = 8e-4,
    device_str: str = "auto",
) -> None:
    """Train UniversalWatercolorNet via self-supervised Paint-Transformer + arbitrary-scene abstraction."""
    device = select_device(device_str)
    palette = PigmentPalette(device=device)
    opaque_flags = [bool(x) for x in palette.opaque_mask.tolist()]
    opaque_idxs = tuple(i for i, flag in enumerate(opaque_flags) if flag)
    renderer = DifferentiableWatercolorRenderer(palette, PATCH_SIZE, PATCH_SIZE, device=device)

    model = UniversalWatercolorNet(num_pigments=palette.num_pigments, opaque_indices=opaque_idxs).to(device)
    n_params = sum(p.numel() for p in model.parameters())
    image_paths = collect_image_paths(data_dir)
    print(
        f"[aquarelle-train] Universal Zero-Shot Trainer | Device: {device} | "
        f"Params: {n_params / 1e6:.2f}M | Steps: {steps} x B={batch_size}",
        flush=True,
    )
    if image_paths:
        print(f"[aquarelle-train] Mixing optional real photo crops from {data_dir} ({len(image_paths)} images)", flush=True)
    else:
        print("[aquarelle-train] Pure zero-dataset mode (self-supervised K-M strokes + arbitrary diverse scenes)", flush=True)

    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=steps, eta_min=lr * 0.08)

    t0 = time.perf_counter()
    log_interval = min(25, max(1, steps // 40))
    run_loss = 0.0
    run_render = 0.0
    run_param = 0.0
    run_count = 0

    for step in range(1, steps + 1):
        optimizer.zero_grad()

        # Split mini-batch: ~60% batched self-supervised K-M strokes, ~40% arbitrary scenes
        n_ss = max(1, int(round(batch_size * 0.6)))
        n_arb = batch_size - n_ss
        ss_progs = [
            random.choice([0.0, 0.25, 0.50, 0.75, 1.0]) if random.random() < 0.5 else random.random()
            for _ in range(n_ss)
        ]
        c0_ss, tgt_ss, gt_vecs, actives = sample_self_supervised_batch(
            renderer, palette, model.cell_centers, ss_progs, opaque_flags
        )

        inputs = []
        c0_list = []
        meta = []
        for b in range(n_ss):
            c0_list.append(c0_ss[b])
            inputs.append(pack_patch_input(tgt_ss[b], c0_ss[b], ss_progs[b]))
            meta.append(("ss", tgt_ss[b], gt_vecs[b], actives[b], ss_progs[b]))
        for _ in range(n_arb):
            progress = random.choice([0.0, 0.25, 0.50, 0.75, 1.0]) if random.random() < 0.5 else random.random()
            c0, target = sample_arbitrary_pair(renderer, image_paths, progress)
            c0_list.append(c0)
            inputs.append(pack_patch_input(target, c0, progress))
            meta.append(("arb", target, None, None, progress))

        batch_in = torch.cat(inputs, dim=0)    # [B, 10, 128, 128]
        c0_batch = torch.stack(c0_list, dim=0) # [B, 128, 128, 3]
        preds = model(batch_in)                # [B, 16, 10 + P]

        # Decode all B x 16 strokes in one vectorized tensor & render all B canvases in parallel on GPU!
        P = palette.num_pigments
        angle_bk = 0.5 * torch.atan2(preds[:, :, 3], preds[:, :, 2])
        strokes_bk = StrokeBatch(
            cx=preds[:, :, 0],
            cy=preds[:, :, 1],
            angle=angle_bk,
            half_len=preds[:, :, 4],
            half_wid=preds[:, :, 5],
            bend=preds[:, :, 6],
            flatness=preds[:, :, 7],
            pigments=preds[:, :, 8 : 8 + P],
            load=preds[:, :, 8 + P],
            wetness=preds[:, :, 9 + P],
        )
        rendered_batch = renderer.render_batch(strokes_bk, base_canvases=c0_batch)  # [B, 128, 128, 3]

        total_loss = torch.zeros((), device=device)
        render_sum = torch.zeros((), device=device)
        param_sum = torch.zeros((), device=device)

        for b, (kind, target, gt_vec, active, progress) in enumerate(meta):
            pred_b = preds[b]
            rendered = rendered_batch[b]
            strokes_b = StrokeBatch(*(t[b] for t in strokes_bk))

            stage_idx = 0 if progress < 0.34 else (1 if progress < 0.68 else 2)
            edge_map = compute_edge_saliency(target)
            img_l = watercolor_image_loss(rendered, target, edge_weight_map=edge_map, stage=stage_idx)["total"]
            reg_l = stroke_regularization_loss(strokes_b, min_length=0.06, max_length=0.75, aspect=1.0)

            loss_b = img_l + 0.08 * reg_l
            render_sum = render_sum + img_l.detach()

            if kind == "ss":
                assert gt_vec is not None and active is not None
                act_sum = active.sum().clamp_min(1.0)
                act_w = active.unsqueeze(-1)
                geom_l = (F.smooth_l1_loss(pred_b[:, :8], gt_vec[:, :8], reduction="none") * act_w).sum() / (act_sum * 8.0)
                pig_l = (F.l1_loss(pred_b[:, 8 : 8 + P], gt_vec[:, 8 : 8 + P], reduction="none") * act_w).sum() / (act_sum * P)
                load_l = F.smooth_l1_loss(pred_b[:, 8 + P], gt_vec[:, 8 + P])
                wet_l = (F.l1_loss(pred_b[:, 9 + P], gt_vec[:, 9 + P], reduction="none") * active).sum() / act_sum

                p_loss = 2.0 * geom_l + 1.2 * pig_l + 1.5 * load_l + 0.4 * wet_l
                loss_b = loss_b + 0.65 * p_loss
                param_sum = param_sum + p_loss.detach()
            else:
                loss_b = loss_b + 0.01 * strokes_b.load.mean()

            total_loss = total_loss + loss_b / batch_size

        total_loss.backward()
        torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
        optimizer.step()
        scheduler.step()

        run_loss += total_loss.detach()
        run_render += render_sum / batch_size
        run_param += param_sum / max(1, n_ss)
        run_count += 1

        if step == 1 or step % log_interval == 0 or step == steps:
            elapsed = time.perf_counter() - t0
            sps = step / max(elapsed, 1e-3)
            eta = (steps - step) / max(sps, 1e-3)
            print(
                f"  step {step:4d}/{steps} | total={float(run_loss) / run_count:.4f} "
                f"render={float(run_render) / run_count:.4f} param={float(run_param) / run_count:.4f} "
                f"| {sps:.1f} step/s | elapsed {elapsed:.0f}s | ETA {eta:.0f}s",
                flush=True,
            )
            run_loss = 0.0
            run_render = 0.0
            run_param = 0.0
            run_count = 0

    save_path.parent.mkdir(parents=True, exist_ok=True)
    torch.save(
        {
            "state_dict": model.state_dict(),
            "num_pigments": palette.num_pigments,
            "opaque_indices": opaque_idxs,
        },
        save_path,
    )
    print(f"[aquarelle-train] Saved universal checkpoint -> {save_path}")

    if onnx_path is not None:
        export_onnx(model, onnx_path)


@torch.no_grad()
def predict(
    image_path: Path,
    checkpoint_path: Path,
    out_prefix: Path,
    device_str: str = "auto",
) -> None:
    """Zero-shot paint ANY photo using adaptive error-guided hierarchical tiling (1x1 -> 2x2 -> 4x4 -> 6x6)."""
    device = select_device(device_str)
    ckpt = torch.load(checkpoint_path, map_location=device, weights_only=True)
    palette = PigmentPalette(device=device)

    model = UniversalWatercolorNet(
        num_pigments=ckpt["num_pigments"],
        opaque_indices=tuple(ckpt.get("opaque_indices", (8,))),
    ).to(device)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()

    target_cpu, H, W = load_target_image(image_path, max_dim=320)
    aspect = W / H
    target = target_cpu.to(device)
    renderer = DifferentiableWatercolorRenderer(palette, H, W, device=device)

    t0 = time.perf_counter()
    canvas = renderer.blank_canvas()
    all_dicts: list[dict] = []

    # Adaptive coarse-to-fine schedule (avoid tiny 6x6 dot-stamps on smooth zones;
    # keep strokes sweeping and expressive!)
    passes = [
        (1, 0.00, 0, 1,  0.00),
        (2, 0.35, 1, 4,  0.03),
        (3, 0.72, 2, 9,  0.055),
        (4, 0.98, 3, 12, 0.075),
    ]

    for grid_n, progress, stage_idx, max_tiles, min_err in passes:
        tw, th = 1.0 / grid_n, 1.0 / grid_n
        scored_tiles = []
        for gy in range(grid_n):
            for gx in range(grid_n):
                tx, ty = gx * tw, gy * th
                x0, y0 = int(round(tx * W)), int(round(ty * H))
                x1, y1 = min(W, max(x0 + 2, int(round((tx + tw) * W)))), min(H, max(y0 + 2, int(round((ty + th) * H))))
                err = float((target[y0:y1, x0:x1] - canvas[y0:y1, x0:x1]).abs().mean().item())
                if err >= min_err:
                    scored_tiles.append((err, tx, ty))
        scored_tiles.sort(key=lambda item: item[0], reverse=True)

        for _, tx, ty in scored_tiles[:max_tiles]:
            x0, y0 = int(round(tx * W)), int(round(ty * H))
            x1, y1 = min(W, max(x0 + 4, int(round((tx + tw) * W)))), min(H, max(y0 + 4, int(round((ty + th) * H))))
            tgt_p = F.interpolate(
                target[y0:y1, x0:x1].permute(2, 0, 1).unsqueeze(0), size=(PATCH_SIZE, PATCH_SIZE), mode="bilinear", align_corners=False
            ).squeeze(0).permute(1, 2, 0)
            can_p = F.interpolate(
                canvas[y0:y1, x0:x1].permute(2, 0, 1).unsqueeze(0), size=(PATCH_SIZE, PATCH_SIZE), mode="bilinear", align_corners=False
            ).squeeze(0).permute(1, 2, 0)

            pred = model(pack_patch_input(tgt_p, can_p, progress))[0]
            batch = decode_tile_strokes(
                pred, palette.num_pigments, tx, ty, tw, th, aspect=aspect, min_load=0.09
            )
            if batch.cx.shape[0] > 0:
                # Keep only strokes that genuinely reduce Lab error (prevents stray dabs!)
                tgt_lab = srgb_to_lab(target)
                cur_err = ((srgb_to_lab(canvas) - tgt_lab) ** 2).mean().item()
                kept = []
                for idx_s in range(batch.cx.shape[0]):
                    s1 = StrokeBatch(*(t[idx_s : idx_s + 1] for t in batch))
                    cand = renderer.render(s1, base_canvas=canvas, chunk_size=1)
                    cand_err = ((srgb_to_lab(cand) - tgt_lab) ** 2).mean().item()
                    if cand_err < cur_err:
                        canvas = cand
                        cur_err = cand_err
                        kept.append(idx_s)
                if kept:
                    idx_t = torch.tensor(kept, device=device, dtype=torch.long)
                    kept_batch = StrokeBatch(*(t[idx_t] for t in batch))
                    all_dicts.extend(stroke_batch_to_dicts(kept_batch, stage_idx=stage_idx, min_load=0.09))

    elapsed = time.perf_counter() - t0
    out_prefix.parent.mkdir(parents=True, exist_ok=True)
    json_path = out_prefix.with_suffix(".strokes.json")
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "version": 2,
                "brush_model": "chisel_sdf",
                "title": image_path.stem.replace("_", " ").title(),
                "aspect": round(aspect, 5),
                "paper": palette.raw["paper"],
                "pigment_ids": palette.ids,
                "stroke_count": len(all_dicts),
                "strokes": all_dicts,
            },
            f,
            separators=(",", ":"),
        )

    hi_w = 960 if aspect >= 1.0 else int(round(960 * aspect))
    hi_h = int(round(960 / aspect)) if aspect >= 1.0 else 960
    hi_ren = DifferentiableWatercolorRenderer(palette, hi_h, hi_w, device=device)
    hi_img = hi_ren.render(dicts_to_stroke_batch(all_dicts, device=device), chunk_size=8)
    preview_path = out_prefix.with_suffix(".preview.png")
    save_rgb_png(hi_img, preview_path)

    orig_img = Image.open(image_path).convert("RGB").resize((hi_w, hi_h), Image.Resampling.LANCZOS)
    wc_img = Image.open(preview_path).convert("RGB")
    comp = Image.new("RGB", (hi_w * 2 + 12, hi_h), (245, 240, 232))
    comp.paste(orig_img, (0, 0))
    comp.paste(wc_img, (hi_w + 12, 0))
    compare_path = out_prefix.with_suffix(".compare.png")
    comp.save(compare_path)

    print(f"[aquarelle-nn] Zero-shot painted {len(all_dicts)} strokes in {elapsed:.2f}s -> {compare_path}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Train/export/run the universal zero-shot ONNX neural watercolor painter.")
    parser.add_argument("--data-dir", type=Path, default=None, help="Optional extra photo folder to mix in (not required!)")
    parser.add_argument("--save", type=Path, default=Path("checkpoints/universal_nn.pt"), help="PyTorch checkpoint output")
    parser.add_argument("--export-onnx", type=Path, default=None, help="Export ONNX model (e.g. ../models/aquarelle_nn.onnx)")
    parser.add_argument("--steps", type=int, default=800, help="Training steps (800 ~ quick CPU, 4000+ ~ sharp MPS)")
    parser.add_argument("--batch-size", type=int, default=4)
    parser.add_argument("--lr", type=float, default=8e-4)
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "mps", "cuda", "cpu"])
    parser.add_argument("--predict", type=Path, default=None, help="Zero-shot paint this photo using --checkpoint")
    parser.add_argument("--eval-dir", type=Path, default=None, help="After training (or with --checkpoint), zero-shot evaluate all photos in this folder")
    parser.add_argument("--checkpoint", type=Path, default=None, help="Checkpoint for --predict, --eval-dir, or --export-onnx")
    parser.add_argument("--out", type=Path, default=None, help="Output prefix (or output dir for --eval-dir)")
    args = parser.parse_args()

    if args.predict is not None:
        if args.checkpoint is None:
            raise SystemExit("--checkpoint is required when using --predict")
        out_prefix = args.out if args.out is not None else args.predict.with_suffix(".nn")
        predict(args.predict, args.checkpoint, out_prefix, device_str=args.device)
    elif args.checkpoint is not None and args.eval_dir is not None:
        out_dir = args.out if args.out is not None else Path("../samples/zeroshot")
        for img_path in collect_image_paths(args.eval_dir):
            predict(img_path, args.checkpoint, out_dir / img_path.stem, device_str=args.device)
    elif args.checkpoint is not None and args.export_onnx is not None:
        ckpt = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
        model = UniversalWatercolorNet(
            num_pigments=ckpt["num_pigments"],
            opaque_indices=tuple(ckpt.get("opaque_indices", (8,))),
        )
        model.load_state_dict(ckpt["state_dict"])
        export_onnx(model, args.export_onnx)
    else:
        train(
            data_dir=args.data_dir,
            save_path=args.save,
            onnx_path=args.export_onnx,
            steps=args.steps,
            batch_size=args.batch_size,
            lr=args.lr,
            device_str=args.device,
        )
        if args.eval_dir is not None:
            out_dir = args.out if args.out is not None else Path("../samples/zeroshot")
            for img_path in collect_image_paths(args.eval_dir):
                predict(img_path, args.save, out_dir / img_path.stem, device_str=args.device)


if __name__ == "__main__":
    main()
