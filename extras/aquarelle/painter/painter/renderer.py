"""Fast Differentiable Analytical Chisel/Round Kubelka-Munk Watercolor Renderer.

Replaces slow 12-segment spline loops with a closed-form isotropic curved rounded-rectangle
SDF that smoothly interpolates between:
  - Flat chisel wash brush (flatness -> 1): crisp architectural planes, roofs, spires, windows
  - Soft round/mop brush (flatness -> 0): organic clouds, trees, water glows

Runs ~10x faster on both CPU and Apple Silicon MPS while eliminating capsule-corner balloons
and spaghetti-loop artifacts, and mirrors extras/aquarelle/aquarelle.js 1-to-1.
"""

from __future__ import annotations

import math
from typing import NamedTuple

import torch
import torch.nn.functional as F

from .km import PigmentPalette, km_glaze


class StrokeBatch(NamedTuple):
    """Normalized physical parameters for N analytical chisel/round watercolor strokes."""

    cx: torch.Tensor        # [N] center u in [0, 1]
    cy: torch.Tensor        # [N] center v in [0, 1]
    angle: torch.Tensor     # [N] orientation radians (0 = horizontal, pi/2 = vertical)
    half_len: torch.Tensor  # [N] half-length in height-normalized isotropic units
    half_wid: torch.Tensor  # [N] half-width in height-normalized isotropic units
    bend: torch.Tensor      # [N] gentle parabolic arch in [-0.28, 0.28]
    flatness: torch.Tensor  # [N] 0 = round mop brush, 1 = crisp flat chisel brush
    pigments: torch.Tensor  # [N, P] simplex weights (sum to 1)
    load: torch.Tensor      # [N] optical thickness (> 0)
    wetness: torch.Tensor   # [N] in [0, 1]


def make_cold_press_paper(
    height: int,
    width: int,
    device: torch.device,
    seed: int = 42,
) -> torch.Tensor:
    """Generate a deterministic multi-octave cold-press cotton paper tooth field in [0, 1]."""
    gen = torch.Generator(device="cpu").manual_seed(seed)
    acc = torch.zeros(1, 1, height, width, dtype=torch.float32)
    weight_sum = 0.0

    for grid_div, w in [(18, 0.24), (7, 0.34), (2.8, 0.28), (1.0, 0.14)]:
        gh = max(4, int(round(height / grid_div)))
        gw = max(4, int(round(width / grid_div)))
        noise = torch.rand(1, 1, gh, gw, generator=gen, dtype=torch.float32)
        up = F.interpolate(noise, size=(height, width), mode="bilinear", align_corners=False)
        acc = acc + w * up
        weight_sum += w

    tooth = (acc / weight_sum).squeeze(0).squeeze(0)
    tooth = (tooth - tooth.min()) / (tooth.max() - tooth.min() + 1e-6)
    return tooth.to(device)


class DifferentiableWatercolorRenderer:
    """Closed-form vectorized differentiable watercolor renderer."""

    def __init__(
        self,
        palette: PigmentPalette,
        height: int,
        width: int,
        device: torch.device | str = "cpu",
    ):
        self.device = torch.device(device)
        self.palette = palette.to(self.device)
        self.height = height
        self.width = width
        self.aspect = float(width) / float(height)

        # Isotropic height-normalized pixel coordinates: x in [0, aspect], y in [0, 1]
        ys = (torch.arange(height, device=self.device, dtype=torch.float32) + 0.5) / height
        xs = (
            (torch.arange(width, device=self.device, dtype=torch.float32) + 0.5)
            / width
            * self.aspect
        )
        grid_y, grid_x = torch.meshgrid(ys, xs, indexing="ij")
        self.grid_x = grid_x  # [H, W]
        self.grid_y = grid_y  # [H, W]

        # Cold-press paper tooth + smooth low-frequency wash warp
        self.paper_tooth = make_cold_press_paper(height, width, self.device, seed=42)
        raw_warp = make_cold_press_paper(height, width, self.device, seed=137)
        self.wash_warp = F.avg_pool2d(
            raw_warp.unsqueeze(0).unsqueeze(0), kernel_size=9, stride=1, padding=4
        ).squeeze(0).squeeze(0)

    def blank_canvas(self) -> torch.Tensor:
        """Create a fresh Arches cold-press cotton paper canvas [H, W, 3]."""
        base = self.palette.paper_rgb.view(1, 1, 3).expand(self.height, self.width, 3)
        grain_tint = 0.986 + 0.028 * self.paper_tooth.unsqueeze(-1)
        return (base * grain_tint).clamp(0.0, 1.0)

    def _compute_stroke_masks(
        self,
        cx: torch.Tensor,       # [B]
        cy: torch.Tensor,       # [B]
        angle: torch.Tensor,    # [B]
        half_len: torch.Tensor, # [B]
        half_wid: torch.Tensor, # [B]
        bend: torch.Tensor,     # [B]
        flatness: torch.Tensor, # [B]
        wetness: torch.Tensor,  # [B]
        gran: torch.Tensor,     # [B]
        phases: torch.Tensor,   # [B]
    ) -> torch.Tensor:
        """Closed-form curved chisel/round brush SDF + watercolor physics -> [B, H, W]."""
        B = cx.shape[0]
        min_dim = 1.25 / self.height

        # Center in isotropic space
        ux = (cx * self.aspect).view(B, 1, 1)
        uy = cy.view(B, 1, 1)
        ca = torch.cos(angle).view(B, 1, 1)
        sa = torch.sin(angle).view(B, 1, 1)

        L = half_len.clamp_min(min_dim).view(B, 1, 1)
        W = half_wid.clamp_min(min_dim).view(B, 1, 1)
        kap = bend.view(B, 1, 1)
        flat = flatness.clamp(0.0, 1.0).view(B, 1, 1)
        w = wetness.clamp(0.0, 1.0).view(B, 1, 1)

        dx = self.grid_x.unsqueeze(0) - ux  # [B, H, W]
        dy = self.grid_y.unsqueeze(0) - uy

        # Rotate into stroke-local tangent (du) & normal (dv) coordinates
        du = dx * ca + dy * sa
        dv_raw = -dx * sa + dy * ca

        # Gentle parabolic brush arch along stroke length (impossible to form spaghetti loops!)
        u_norm = (du / L).clamp(-1.5, 1.5)
        dv = dv_raw - kap * L * (u_norm * u_norm - 0.333333)

        # Exact isotropic rounded-rectangle SDF (soft chiseled oval, never cut-out cardboard!)
        m_min = torch.minimum(L, W)
        rc = (1.0 - 0.62 * flat) * m_min
        bx = (L - rc).clamp_min(1e-5)
        by = (W - rc).clamp_min(1e-5)

        qx = torch.abs(du) - bx
        qy = torch.abs(dv) - by
        out_dist = torch.sqrt(F.relu(qx) ** 2 + F.relu(qy) ** 2 + 1e-8)
        in_dist = torch.minimum(torch.maximum(qx, qy), torch.zeros_like(qx))
        sd = out_dist + in_dist - rc  # < 0 inside brush, 0 on boundary, > 0 outside

        tooth = self.paper_tooth.unsqueeze(0)  # [1, H, W]
        warp = self.wash_warp.unsqueeze(0)     # [1, H, W]
        phi = phases.view(B, 1, 1)

        # Organic paper-guided meniscus (softly soaked into cotton paper, no vinyl sticker edges)
        scale_ref = m_min.clamp(0.005, 0.08)
        wobble = scale_ref * (
            (warp - 0.5) * (0.16 * w + 0.035)
            + (tooth - 0.5) * (0.09 * w + 0.045)
        )
        sd_org = sd + wobble

        edge_soft = torch.clamp(scale_ref * (0.11 + 0.16 * w), min=0.9 / self.height)
        body = torch.sigmoid(-sd_org / edge_soft)
        # Soft brush entry/lift feather along stroke ends so no square tape cutoffs appear
        tip_fade = torch.sigmoid((1.0 - torch.abs(u_norm)) / 0.16)
        body = body * tip_fade

        # Subtle broken capillary coffee-ring right inside wet wash edge
        ring_band = torch.exp(-((sd_org + edge_soft * 1.1) / (edge_soft * 1.6 + 1e-5)) ** 2)
        ring_break = (0.35 + 0.65 * warp) * (0.5 + 0.5 * torch.sin(u_norm * 5.0 + phi))
        center_lift = 1.0 - 0.14 * w * torch.sigmoid(-(sd_org + scale_ref * 0.35) / (scale_ref * 0.3 + 1e-5))
        capillary = center_lift + 0.24 * w * ring_break * ring_band

        # Dry-brush bristle skip (breaks up low-wetness strokes into authentic textured bristles!)
        dry = (1.0 - w) ** 1.2
        lat_norm = (dv / W).clamp(-1.5, 1.5)
        b_wave = 0.5 + 0.5 * torch.sin(lat_norm * 18.0 + phi)
        b_fine = 0.5 + 0.5 * torch.cos(lat_norm * 35.0 - phi * 1.7)
        dry_skip = dry * 0.62 * (0.6 * b_wave + 0.4 * b_fine) * (0.30 + 0.70 * tooth)
        tail_fade = 1.0 - 0.22 * dry * F.relu(u_norm) ** 2
        bristle_mod = (1.0 - dry_skip).clamp(0.14, 1.0) * tail_fade

        # Pigment granulation settling into cotton paper pits
        g = gran.view(B, 1, 1)
        gran_mod = (1.0 + g * (0.5 - tooth) * 0.44).clamp(0.60, 1.40)

        return (body * capillary * bristle_mod * gran_mod).clamp(0.0, 1.6)

    def render(
        self,
        strokes: StrokeBatch,
        base_canvas: torch.Tensor | None = None,
        chunk_size: int = 16,
    ) -> torch.Tensor:
        """Render a StrokeBatch sequentially via exact Kubelka-Munk optical glazing."""
        canvas = self.blank_canvas() if base_canvas is None else base_canvas
        N = strokes.cx.shape[0]
        if N == 0:
            return canvas

        K_all, S_all, gran_all = self.palette.mix(strokes.pigments)
        phases = torch.arange(N, device=self.device, dtype=torch.float32) * 1.6180339 * math.pi

        for start in range(0, N, chunk_size):
            end = min(start + chunk_size, N)
            masks = self._compute_stroke_masks(
                strokes.cx[start:end],
                strokes.cy[start:end],
                strokes.angle[start:end],
                strokes.half_len[start:end],
                strokes.half_wid[start:end],
                strokes.bend[start:end],
                strokes.flatness[start:end],
                strokes.wetness[start:end],
                gran_all[start:end],
                phases[start:end],
            )
            loads = strokes.load[start:end]

            for i in range(end - start):
                idx = start + i
                thickness = (masks[i] * loads[i]).unsqueeze(-1)
                K_i = K_all[idx].view(1, 1, 3)
                S_i = S_all[idx].view(1, 1, 3)
                canvas = km_glaze(canvas, K_i, S_i, thickness)

        return canvas

    def render_batch(
        self,
        strokes_b: StrokeBatch,
        base_canvases: torch.Tensor,
    ) -> torch.Tensor:
        """Batched K-M rendering for training: strokes_b fields have shape [B, K, ...],
        base_canvases has shape [B, H, W, 3]. Cuts Metal/CUDA kernel dispatch by Bx!"""
        B, K = strokes_b.cx.shape
        if K == 0:
            return base_canvases

        # Flatten [B, K] -> [B*K] to compute all stroke masks in ONE vectorized GPU pass
        flat_N = B * K
        K_all, S_all, gran_all = self.palette.mix(strokes_b.pigments.reshape(flat_N, -1))
        phases = (
            torch.arange(K, device=self.device, dtype=torch.float32)
            .unsqueeze(0)
            .expand(B, K)
            .reshape(flat_N)
            * 1.6180339
            * math.pi
        )
        masks = self._compute_stroke_masks(
            strokes_b.cx.reshape(flat_N),
            strokes_b.cy.reshape(flat_N),
            strokes_b.angle.reshape(flat_N),
            strokes_b.half_len.reshape(flat_N),
            strokes_b.half_wid.reshape(flat_N),
            strokes_b.bend.reshape(flat_N),
            strokes_b.flatness.reshape(flat_N),
            strokes_b.wetness.reshape(flat_N),
            gran_all,
            phases,
        ).view(B, K, self.height, self.width)

        K_bk = K_all.view(B, K, 1, 1, 3)
        S_bk = S_all.view(B, K, 1, 1, 3)
        loads = strokes_b.load.view(B, K, 1, 1)

        canvases = base_canvases
        for i in range(K):
            thickness = (masks[:, i] * loads[:, i]).unsqueeze(-1)  # [B, H, W, 1]
            canvases = km_glaze(canvases, K_bk[:, i], S_bk[:, i], thickness)
        return canvases
