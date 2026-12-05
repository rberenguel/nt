"""Maximal-Coverage Variable-Width Kubelka-Munk Watercolor Engine.

Instead of stippling thousands of tiny micro-dabs to patch residual error, paints ANY photo
in ~250-450 bold, long, confident sweeping strokes:
  1. Computes a fast 2-pass Chamfer Distance Transform D(x, y) to strong bilateral color edges:
     every vertex along a stroke automatically swells wide in open regions and tapers cleanly
     into narrow spires, rooftops, and corners without bleeding across boundaries!
  2. Greedy Maximal-Coverage Selection: generates long bidirectional sweeping candidates and
     ranks them by TOTAL INTEGRATED ERROR REDUCTION (area x improvement), picking strokes that
     cover as much of the painting as possible in ONE confident sweep.
  3. Continuous Ridge/Contour Linework + Pinpoint Gouache Glints: traces long connected edges
     (mug rim, cezve handle, alpine footpath, architectural cornices, Saigon spire) as single
     flowing calligraphic curves rather than fragmented dashes.

Usage:
    uv run python -m painter.hybrid ../photos --out ../samples/hybrid
"""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

from .km import PigmentPalette, km_glaze
from .paint import save_rgb_png
from .renderer import make_cold_press_paper


# ── Edge-Preserving Bilateral Filter & Chamfer Distance Transform ─────────────

def bilateral_filter_rgb(img_hwc: np.ndarray, radius: int = 4, sigma_s: float = 3.2, sigma_r: float = 0.13) -> np.ndarray:
    """Fast vectorized numpy bilateral filter on [H, W, 3] float32 in [0, 1]."""
    H, W, _ = img_hwc.shape
    padded = np.pad(img_hwc, ((radius, radius), (radius, radius), (0, 0)), mode="edge")
    acc = np.zeros_like(img_hwc)
    w_sum = np.zeros((H, W, 1), dtype=np.float32)

    inv_2s2 = 1.0 / (2.0 * sigma_s * sigma_s)
    inv_2r2 = 1.0 / (2.0 * sigma_r * sigma_r)

    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            w_s = math.exp(-(dx * dx + dy * dy) * inv_2s2)
            patch = padded[radius + dy : radius + dy + H, radius + dx : radius + dx + W]
            diff = patch - img_hwc
            dist2 = (diff * diff).sum(axis=-1, keepdims=True)
            w = w_s * np.exp(-dist2 * inv_2r2)
            acc += patch * w
            w_sum += w

    return np.clip(acc / (w_sum + 1e-6), 0.0, 1.0)


def _compute_gradients_np(img_hwc: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Compute Sobel (gx, gy, color_edge_mag, lum) on [H, W, 3]."""
    lum = 0.299 * img_hwc[..., 0] + 0.587 * img_hwc[..., 1] + 0.114 * img_hwc[..., 2]
    p = np.pad(img_hwc, ((1, 1), (1, 1), (0, 0)), mode="edge")
    gx_rgb = (
        -p[:-2, :-2] + p[:-2, 2:]
        - 2.0 * p[1:-1, :-2] + 2.0 * p[1:-1, 2:]
        - p[2:, :-2] + p[2:, 2:]
    ) * 0.25
    gy_rgb = (
        -p[:-2, :-2] - 2.0 * p[:-2, 1:-1] - p[:-2, 2:]
        + p[2:, :-2] + 2.0 * p[2:, 1:-1] + p[2:, 2:]
    ) * 0.25

    gx = 0.299 * gx_rgb[..., 0] + 0.587 * gx_rgb[..., 1] + 0.114 * gx_rgb[..., 2]
    gy = 0.299 * gy_rgb[..., 0] + 0.587 * gy_rgb[..., 1] + 0.114 * gy_rgb[..., 2]
    # Color gradient magnitude (catches isoluminant hue boundaries like sky vs foliage!)
    col_mag = np.sqrt((gx_rgb * gx_rgb + gy_rgb * gy_rgb).sum(axis=-1) + 1e-8)
    return gx, gy, col_mag, lum


def chamfer_distance_to_edges(edge_mask: np.ndarray) -> np.ndarray:
    """Fast 2-pass Chamfer Euclidean distance transform [H, W] in pixels to nearest True edge pixel."""
    H, W = edge_mask.shape
    dist = np.where(edge_mask, 0.0, 1e4).astype(np.float32)

    # Forward pass (top-left -> bottom-right)
    for y in range(H):
        row = dist[y]
        if y > 0:
            prev = dist[y - 1]
            for x in range(W):
                v = row[x]
                if prev[x] + 1.0 < v:
                    v = prev[x] + 1.0
                if x > 0:
                    if row[x - 1] + 1.0 < v:
                        v = row[x - 1] + 1.0
                    if prev[x - 1] + 1.414 < v:
                        v = prev[x - 1] + 1.414
                if x + 1 < W and prev[x + 1] + 1.414 < v:
                    v = prev[x + 1] + 1.414
                row[x] = v
        else:
            for x in range(1, W):
                if row[x - 1] + 1.0 < row[x]:
                    row[x] = row[x - 1] + 1.0

    # Backward pass (bottom-right -> top-left)
    for y in range(H - 1, -1, -1):
        row = dist[y]
        if y + 1 < H:
            nxt = dist[y + 1]
            for x in range(W - 1, -1, -1):
                v = row[x]
                if nxt[x] + 1.0 < v:
                    v = nxt[x] + 1.0
                if x + 1 < W:
                    if row[x + 1] + 1.0 < v:
                        v = row[x + 1] + 1.0
                    if nxt[x + 1] + 1.414 < v:
                        v = nxt[x + 1] + 1.414
                if x > 0 and nxt[x - 1] + 1.414 < v:
                    v = nxt[x - 1] + 1.414
                row[x] = v
        else:
            for x in range(W - 2, -1, -1):
                if row[x + 1] + 1.0 < row[x]:
                    row[x] = row[x + 1] + 1.0

    return dist


# ── Fast Kubelka-Munk Pigment Solver ──────────────────────────────────────────

class FastKMSolver:
    """Solves best 1-to-2 pigment Kubelka-Munk optical mix glazing base_rgb -> target_rgb."""

    def __init__(self, palette: PigmentPalette):
        self.palette = palette.to("cpu")
        self.P = palette.num_pigments
        self.opaque_flags = [bool(x) for x in palette.opaque_mask.tolist()]

        self.trans_w, self.trans_K, self.trans_S = self._build_table(allow_opaque=False)
        self.all_w, self.all_K, self.all_S = self._build_table(allow_opaque=True)
        self.loads_trans = torch.tensor([0.08, 0.16, 0.30, 0.52, 0.85, 1.35, 2.10], dtype=torch.float32)
        self.loads_all = torch.tensor([0.12, 0.24, 0.44, 0.75, 1.20, 1.85, 2.50], dtype=torch.float32)

    def _build_table(self, allow_opaque: bool) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        allowed = [i for i in range(self.P) if allow_opaque or not self.opaque_flags[i]]
        rows = []
        for i in allowed:
            w = torch.zeros(self.P)
            w[i] = 1.0
            rows.append(w)
        for ia, i in enumerate(allowed):
            for j in allowed[ia + 1 :]:
                for a in (0.50, 0.75, 0.25):
                    w = torch.zeros(self.P)
                    w[i] = a
                    w[j] = 1.0 - a
                    rows.append(w)
        weights = torch.stack(rows, dim=0)
        K, S, _ = self.palette.mix(weights)
        return weights, K, S

    @torch.no_grad()
    def solve_one(
        self,
        base_rgb: np.ndarray,
        target_rgb: np.ndarray,
        allow_opaque: bool = False,
        max_load: float = 2.1,
        load_damping: float = 1.0,
    ) -> tuple[np.ndarray, float, float]:
        w_tab = self.all_w if allow_opaque else self.trans_w
        K_tab = self.all_K if allow_opaque else self.trans_K
        S_tab = self.all_S if allow_opaque else self.trans_S
        loads = self.loads_all if allow_opaque else self.loads_trans
        loads = loads[loads <= max_load + 1e-4]
        if loads.numel() == 0:
            loads = torch.tensor([max_load], dtype=torch.float32)

        C = K_tab.shape[0]
        L = loads.shape[0]
        cw = torch.tensor([2.2, 4.0, 1.3], dtype=torch.float32)

        b_t = torch.from_numpy(base_rgb.astype(np.float32)).view(1, 1, 3)
        t_t = torch.from_numpy(target_rgb.astype(np.float32)).view(1, 1, 3)

        pred = km_glaze(
            b_t.expand(C, L, 3),
            K_tab.unsqueeze(1).expand(C, L, 3),
            S_tab.unsqueeze(1).expand(C, L, 3),
            loads.view(1, L, 1).expand(C, L, 1),
        )
        err = (((pred - t_t) ** 2) * cw).sum(dim=-1)
        err_reg = err + 0.002 * loads.view(1, L)
        best_flat = int(err_reg.view(-1).argmin().item())
        best_c, best_l = divmod(best_flat, L)
        best_err = float(err[best_c, best_l].item())
        return w_tab[best_c].numpy(), float(loads[best_l].item()) * load_damping, best_err


# ── Variable-Width Curved-Spline Kubelka-Munk Renderer ────────────────────────

class VariableWidthWatercolorRenderer:
    """Renders variable-width curved watercolor strokes (pts + per-vertex radii) via K-M glazing."""

    def __init__(self, palette: PigmentPalette, height: int, width: int, device: str = "cpu"):
        self.device = torch.device(device)
        self.palette = palette.to(self.device)
        self.height = height
        self.width = width
        self.aspect = float(width) / float(height)

        self.paper_tooth = make_cold_press_paper(height, width, self.device, seed=42)
        raw_warp = make_cold_press_paper(height, width, self.device, seed=137)
        self.wash_warp = F.avg_pool2d(
            raw_warp.unsqueeze(0).unsqueeze(0), kernel_size=9, stride=1, padding=4
        ).squeeze(0).squeeze(0)

        ys = (torch.arange(height, device=self.device, dtype=torch.float32) + 0.5) / height
        xs = (torch.arange(width, device=self.device, dtype=torch.float32) + 0.5) / width * self.aspect
        self.grid_y, self.grid_x = torch.meshgrid(ys, xs, indexing="ij")

    def blank_canvas(self) -> torch.Tensor:
        base = self.palette.paper_rgb.view(1, 1, 3).expand(self.height, self.width, 3)
        grain = 0.986 + 0.028 * self.paper_tooth.unsqueeze(-1)
        return (base * grain).clamp(0.0, 1.0)

    @torch.no_grad()
    def render_stroke_inplace(self, canvas: torch.Tensor, stroke: dict) -> None:
        pts_uv = stroke["pts"]
        if len(pts_uv) < 2:
            return
        M = len(pts_uv)
        radii_in = stroke.get("radii")
        if radii_in is not None and len(radii_in) == M:
            r_raw = torch.tensor(radii_in, dtype=torch.float32, device=self.device)
        else:
            r_raw = torch.full((M,), float(stroke.get("r", 0.02)), dtype=torch.float32, device=self.device)

        r_max = float(r_raw.max().item())
        wet = float(stroke["wetness"])
        load = float(stroke["load"])
        if load < 0.01:
            return

        us = [p[0] for p in pts_uv]
        vs = [p[1] for p in pts_uv]
        pad_u = (r_max * 1.75 + 0.015) / self.aspect
        pad_v = r_max * 1.75 + 0.015

        x0 = max(0, int(math.floor((min(us) - pad_u) * self.width)))
        x1 = min(self.width, int(math.ceil((max(us) + pad_u) * self.width)))
        y0 = max(0, int(math.floor((min(vs) - pad_v) * self.height)))
        y1 = min(self.height, int(math.ceil((max(vs) + pad_v) * self.height)))
        if x1 <= x0 or y1 <= y0:
            return

        gx = self.grid_x[y0:y1, x0:x1]
        gy = self.grid_y[y0:y1, x0:x1]
        tooth = self.paper_tooth[y0:y1, x0:x1]
        warp = self.wash_warp[y0:y1, x0:x1]

        pts = torch.tensor(
            [[p[0] * self.aspect, p[1]] for p in pts_uv], dtype=torch.float32, device=self.device
        )
        S = M - 1

        # Graceful pointed sable-brush taper at entry & exit tips combined with local region widths!
        t_nodes = torch.linspace(0.0, 1.0, M, device=self.device)
        taper = 0.26 + 0.74 * torch.sin(t_nodes * math.pi).clamp_min(0.0) ** 0.65
        r_nodes = (r_raw * taper).clamp_min(1.0 / self.height)

        ax = pts[:-1, 0].view(S, 1, 1)
        ay = pts[:-1, 1].view(S, 1, 1)
        bx = pts[1:, 0].view(S, 1, 1)
        by = pts[1:, 1].view(S, 1, 1)
        ra = r_nodes[:-1].view(S, 1, 1)
        rb = r_nodes[1:].view(S, 1, 1)

        dx = bx - ax
        dy = by - ay
        seg_len_sq = dx * dx + dy * dy + 1e-9
        px = gx.unsqueeze(0) - ax
        py = gy.unsqueeze(0) - ay

        proj = ((px * dx + py * dy) / seg_len_sq).clamp(0.0, 1.0)
        rx = px - proj * dx
        ry = py - proj * dy
        dist = torch.sqrt(rx * rx + ry * ry + 1e-9)
        r_interp = ra + proj * (rb - ra)
        q_all = dist / r_interp
        q_min, best_seg = q_all.min(dim=0)

        t_along = (best_seg.float() + 0.5) / float(S)
        wobble = (warp - 0.5) * (0.18 * wet + 0.035) + (tooth - 0.5) * (0.09 * wet + 0.045)
        q_org = q_min + wobble

        edge_soft = 0.055 + 0.13 * wet
        body = torch.sigmoid((1.0 - q_org) / edge_soft)

        center_lift = 1.0 - 0.13 * wet * torch.exp(-(q_min * q_min) / 0.45)
        ring = 0.18 * wet * (0.35 + 0.65 * warp) * torch.exp(-((q_org - 0.90) / 0.09) ** 2)
        capillary = center_lift + ring

        dry = (1.0 - wet) ** 1.35
        skip_field = 0.68 * tooth + 0.32 * warp
        dry_thresh = 0.14 + 0.36 * dry * (0.55 + 0.45 * t_along)
        paper_catch = torch.sigmoid((skip_field - dry_thresh) / 0.14)
        dry_mod = 1.0 - dry * 0.64 * (1.0 - paper_catch)

        w_vec = torch.tensor(stroke["pigments"], dtype=torch.float32, device=self.device)
        K, S_coef, gran = self.palette.mix(w_vec)
        gran_mod = (1.0 + gran * (0.5 - tooth) * 0.38).clamp(0.66, 1.34)

        thickness = (body * capillary * dry_mod * gran_mod * load).clamp(0.0, 3.2).unsqueeze(-1)
        roi = canvas[y0:y1, x0:x1]
        canvas[y0:y1, x0:x1] = km_glaze(roi, K.view(1, 1, 3), S_coef.view(1, 1, 3), thickness)

    @torch.no_grad()
    def render_all(self, strokes: list[dict]) -> torch.Tensor:
        canvas = self.blank_canvas()
        for s in strokes:
            self.render_stroke_inplace(canvas, s)
        return canvas


# ── Maximal-Coverage Variable-Width Stroke Tracing ────────────────────────────

def _trace_variable_width_one_dir(
    sx: int,
    sy: int,
    init_sign: float,
    ref_img: np.ndarray,
    lum: np.ndarray,
    canvas_img: np.ndarray,
    gx: np.ndarray,
    gy: np.ndarray,
    col_mag: np.ndarray,
    dist_map: np.ndarray,
    r_min_px: float,
    r_max_px: float,
    max_steps: int,
    color_stop: float,
    follow_ridge: bool = False,
) -> tuple[list[list[float]], list[float]]:
    """Trace a sweeping stroke whose radius adapts dynamically to dist_map (distance to nearest edge!)."""
    H, W, _ = ref_img.shape
    stroke_col = ref_img[sy, sx]
    s_lum = float(lum[sy, sx])

    x, y = float(sx), float(sy)
    pts: list[list[float]] = []
    rads: list[float] = []
    last_dx, last_dy = 0.0, 0.0
    curv = 0.85

    for step in range(1, max_steps + 1):
        ix = max(0, min(W - 1, int(round(x))))
        iy = max(0, min(H - 1, int(round(y))))

        local_r = max(r_min_px, min(r_max_px, float(dist_map[iy, ix]) * 0.92))
        step_px = max(2.2, local_r * 0.95) if not follow_ridge else max(2.2, r_min_px * 1.45)

        m = float(col_mag[iy, ix])
        if m < 0.015:
            # In open flat regions (sky, meadow, linen), glide smoothly horizontally/diagonally!
            dx = init_sign if step == 1 else last_dx
            dy = 0.0 if step == 1 else last_dy
        else:
            s = init_sign if step == 1 else 1.0
            g_norm = math.hypot(float(gx[iy, ix]), float(gy[iy, ix])) + 1e-8
            dx = (-float(gy[iy, ix]) / g_norm) * s
            dy = (float(gx[iy, ix]) / g_norm) * s

        if step > 1 and (last_dx * dx + last_dy * dy) < 0.0:
            dx, dy = -dx, -dy

        if step > 1:
            dx = curv * dx + (1.0 - curv) * last_dx
            dy = curv * dy + (1.0 - curv) * last_dy
            n = math.hypot(dx, dy) + 1e-8
            dx /= n
            dy /= n

        nx = x + dx * step_px
        ny = y + dy * step_px
        if nx < 0 or nx >= W or ny < 0 or ny >= H:
            break

        nix = max(0, min(W - 1, int(round(nx))))
        niy = max(0, min(H - 1, int(round(ny))))

        if follow_ridge:
            if float(col_mag[niy, nix]) < 0.032 and step >= 2:
                break
            if float(np.linalg.norm(ref_img[niy, nix] - stroke_col)) > color_stop * 1.45:
                break
            next_r = r_min_px
        else:
            if float(np.linalg.norm(ref_img[niy, nix] - stroke_col)) > color_stop:
                break
            # Taper smoothly through narrow spaces instead of aborting!
            d_here = float(dist_map[niy, nix])
            next_r = max(r_min_px, min(r_max_px, d_here * 0.92))
            # Only guard against bleeding from dark washes into very bright bare-paper sky (> 0.86)
            if float(lum[niy, nix]) > 0.86 and (float(lum[niy, nix]) - s_lum) > 0.30:
                break

        x, y = nx, ny
        last_dx, last_dy = dx, dy
        pts.append([(x + 0.5) / W, (y + 0.5) / H])
        rads.append(next_r / H)

    return pts, rads


def _trace_maximal_stroke(
    sx: int,
    sy: int,
    ref_img: np.ndarray,
    lum: np.ndarray,
    canvas_img: np.ndarray,
    gx: np.ndarray,
    gy: np.ndarray,
    col_mag: np.ndarray,
    dist_map: np.ndarray,
    r_min_px: float,
    r_max_px: float,
    max_steps: int,
    color_stop: float,
    follow_ridge: bool = False,
) -> tuple[list[list[float]], list[float], float]:
    """Trace a bidirectional variable-width stroke and return (pts, radii, arc_length_norm)."""
    H, W, _ = ref_img.shape
    aspect = W / H
    half = max(3, max_steps // 2)
    b_pts, b_r = _trace_variable_width_one_dir(
        sx, sy, -1.0, ref_img, lum, canvas_img, gx, gy, col_mag, dist_map,
        r_min_px, r_max_px, half, color_stop, follow_ridge=follow_ridge,
    )
    f_pts, f_r = _trace_variable_width_one_dir(
        sx, sy, 1.0, ref_img, lum, canvas_img, gx, gy, col_mag, dist_map,
        r_min_px, r_max_px, half, color_stop, follow_ridge=follow_ridge,
    )
    b_pts.reverse()
    b_r.reverse()

    r_center = r_min_px / H if follow_ridge else max(r_min_px, min(r_max_px, float(dist_map[sy, sx]) * 0.92)) / H
    pts = b_pts + [[(sx + 0.5) / W, (sy + 0.5) / H]] + f_pts
    rads = b_r + [r_center] + f_r

    # Smooth radii gently along the stroke so width transitions feel like brush pressure
    if len(rads) >= 3:
        sm = rads[:]
        for i in range(1, len(rads) - 1):
            sm[i] = 0.25 * rads[i - 1] + 0.50 * rads[i] + 0.25 * rads[i + 1]
        rads = sm

    # Resample down to max 16 vertices (WebGL2 uniform u_pts[16])
    if len(pts) > 16:
        idxs = [int(round(i / 15 * (len(pts) - 1))) for i in range(16)]
        pts = [pts[i] for i in idxs]
        rads = [rads[i] for i in idxs]

    # Compute total physical arc length in normalized height units
    arc = 0.0
    for i in range(len(pts) - 1):
        arc += math.hypot((pts[i + 1][0] - pts[i][0]) * aspect, pts[i + 1][1] - pts[i][1])

    return pts, rads, arc


def _estimate_stroke_coverage_gain(
    pts: list[list[float]],
    rads: list[float],
    ref_img: np.ndarray,
    canvas_img: np.ndarray,
    stroke_col: np.ndarray,
) -> float:
    """Estimate total integrated error reduction across the whole stroke footprint!
    Naturally rewards ONE long wide stroke that covers an entire sky/mountain/facade."""
    H, W, _ = ref_img.shape
    gain = 0.0
    for (u, v), r_n in zip(pts, rads):
        ix = max(0, min(W - 1, int(round(u * W))))
        iy = max(0, min(H - 1, int(round(v * H))))
        ref_c = ref_img[iy, ix]
        can_c = canvas_img[iy, ix]
        err_before = float(np.linalg.norm(ref_c - can_c))
        err_after = float(np.linalg.norm(ref_c - stroke_col))
        # Weight by local stroke width^1.5 so wide sweeping washes dominate micro-dabs!
        gain += max(0.0, err_before - err_after * 0.85) * (r_n ** 1.35)
    return gain


def plan_hybrid_watercolor(
    image_path: Path | str,
    out_prefix: Path | str,
    plan_size: int = 320,
    preview_size: int = 960,
    seed: int = 42,
) -> Path:
    """Paint ANY photo in ~280-450 bold, long, variable-width Kubelka-Munk watercolor strokes."""
    t0 = time.perf_counter()
    rng = np.random.default_rng(seed)

    img_pil = Image.open(image_path).convert("RGB")
    orig_w, orig_h = img_pil.size
    aspect = orig_w / orig_h
    scale = min(1.0, plan_size / max(orig_w, orig_h))
    W = max(64, int(round(orig_w * scale)))
    H = max(64, int(round(orig_h * scale)))
    target_np = np.asarray(img_pil.resize((W, H), Image.Resampling.LANCZOS), dtype=np.float32) / 255.0
    target_np = np.power(np.clip(target_np, 0.0, 1.0), 0.92).astype(np.float32)

    palette = PigmentPalette(device="cpu")
    solver = FastKMSolver(palette)
    renderer = VariableWidthWatercolorRenderer(palette, H, W, device="cpu")
    canvas_t = renderer.blank_canvas()

    # Strong bilateral pass ignores tiny window/grass texture so Pass 0-1 washes sweep fearlessly
    # across whole facades & meadows while still respecting major sky/silhouette boundaries!
    ref_macro = bilateral_filter_rgb(target_np, radius=5, sigma_s=4.5, sigma_r=0.22)
    ref_coarse = bilateral_filter_rgb(target_np, radius=4, sigma_s=3.2, sigma_r=0.14)
    ref_med = bilateral_filter_rgb(target_np, radius=2, sigma_s=2.0, sigma_r=0.09)

    gx_0, gy_0, mag_0, lum_0 = _compute_gradients_np(ref_macro)
    gx_c, gy_c, mag_c, lum_c = _compute_gradients_np(ref_coarse)
    gx_m, gy_m, mag_m, lum_m = _compute_gradients_np(ref_med)
    gx_f, gy_f, mag_f, lum_f = _compute_gradients_np(target_np)

    # Distance transforms strictly to MAJOR silhouettes (ignores fine window/leaf texture!)
    dist_coarse = chamfer_distance_to_edges(mag_0 > 0.16)
    dist_med = chamfer_distance_to_edges(mag_c > 0.14)

    # 3 bold, economical watercolor passes (~420-520 long confident sweeping strokes total!):
    passes = [
        {
            "stage": 0, "name": "Broad Variable-Width Wet Washes",
            "ref": ref_macro, "gx": gx_0, "gy": gy_0, "mag": mag_0, "lum": lum_0, "dist": dist_coarse,
            "r_min": 0.014, "r_max": 0.145, "max_steps": 22, "min_arc": 0.055,
            "color_stop": 0.30, "wet": 0.88, "allow_opaque": False,
            "max_load": 0.85, "load_damp": 0.52, "budget": 110, "pool": 28, "follow_ridge": False,
        },
        {
            "stage": 1, "name": "Sculptural Midtones & Shadows",
            "ref": ref_coarse, "gx": gx_c, "gy": gy_c, "mag": mag_c, "lum": lum_c, "dist": dist_med,
            "r_min": 0.007, "r_max": 0.052, "max_steps": 20, "min_arc": 0.038,
            "color_stop": 0.24, "wet": 0.58, "allow_opaque": False,
            "max_load": 1.85, "load_damp": 0.68, "budget": 240, "pool": 34, "follow_ridge": False,
        },
        {
            "stage": 2, "name": "Long Calligraphic Contours & Gouache Glints",
            "ref": target_np, "gx": gx_f, "gy": gy_f, "mag": mag_f, "lum": lum_f, "dist": dist_med,
            "r_min": 0.0028, "r_max": 0.0085, "max_steps": 18, "min_arc": 0.025,
            "color_stop": 0.20, "wet": 0.24, "allow_opaque": True,
            "max_load": 1.45, "load_damp": 0.68, "budget": 210, "pool": 38, "follow_ridge": True,
        },
    ]

    all_strokes: list[dict] = []
    cw_np = np.array([2.2, 4.0, 1.3], dtype=np.float32)

    for cfg in passes:
        stage_idx = cfg["stage"]
        ref_img = cfg["ref"]
        lum = cfg["lum"]
        gx, gy, mag = cfg["gx"], cfg["gy"], cfg["mag"]
        dist_map = cfg["dist"]
        r_min_px = max(1.1, cfg["r_min"] * H)
        r_max_px = max(r_min_px + 1.0, cfg["r_max"] * H)

        kept = 0
        consecutive_misses = 0

        for _ in range(cfg["budget"] * 3):
            if kept >= cfg["budget"] or consecutive_misses >= 28:
                break

            canvas_np = canvas_t.numpy()
            diff = ref_img - canvas_np
            err_map = np.sqrt((diff * diff).sum(axis=-1))
            can_lum = 0.299 * canvas_np[..., 0] + 0.587 * canvas_np[..., 1] + 0.114 * canvas_np[..., 2]

            # Build priority map for candidate seed selection
            if stage_idx == 0:
                # Hold back brightest paper highlights; favor wide open regions (dist_map^0.5)
                prio = err_map * (lum < 0.90) * np.clip(dist_map / (r_min_px + 1.0), 0.3, 4.0) ** 0.5
                # Only darken in transparent Pass 0
                prio *= ((can_lum - lum) > 0.025)
            elif stage_idx == 1:
                prio = err_map * ((can_lum - lum) > 0.025) * (lum < 0.92)
            else:
                # Pass 2: crisp dark contours OR glowing specular gouache highlights!
                hi_mask = (lum > 0.74) & ((lum - can_lum) > 0.20)
                edge_mask = (mag > 0.055) & ((can_lum - lum) > 0.05)
                prio = err_map * np.where(hi_mask, 1.8, np.where(edge_mask, 1.2, 0.0))

            if float(prio.max()) < 0.055:
                break

            # Sample a pool of candidate seeds from high-priority pixels & pick the ONE stroke
            # with the MAXIMUM INTEGRATED COVERAGE GAIN!
            flat_p = prio.reshape(-1)
            top_k = min(max(60, flat_p.size // 20), flat_p.size)
            top_idx = np.argpartition(flat_p, -top_k)[-top_k:]
            top_vals = flat_p[top_idx]
            valid = top_vals > 0.045
            if not np.any(valid):
                break
            top_idx = top_idx[valid]
            top_vals = top_vals[valid]
            probs = top_vals / (top_vals.sum() + 1e-8)

            sample_n = min(cfg["pool"], top_idx.size)
            chosen_flat = rng.choice(top_idx, size=sample_n, replace=False, p=probs)

            best_gain = 0.0
            best_cand = None

            for f_idx in chosen_flat:
                sy, sx = divmod(int(f_idx), W)
                tgt_col = ref_img[sy, sx]
                cur_col = canvas_np[sy, sx]
                t_lum = float(lum[sy, sx])
                c_lum = float(can_lum[sy, sx])

                use_opaque = cfg["allow_opaque"] and (t_lum > 0.74) and ((t_lum - c_lum) > 0.18)
                if not use_opaque and (c_lum - t_lum) < 0.02:
                    continue

                pts, rads, arc = _trace_maximal_stroke(
                    sx, sy, ref_img, lum, canvas_np, gx, gy, mag, dist_map,
                    r_min_px=r_min_px, r_max_px=r_max_px,
                    max_steps=cfg["max_steps"], color_stop=cfg["color_stop"],
                    follow_ridge=cfg["follow_ridge"] and (not use_opaque or mag[sy, sx] > 0.06),
                )
                # Enforce confident, sweeping length (ban short micro-dabs!)
                min_arc = cfg["min_arc"] * (0.45 if use_opaque else 1.0)
                if len(pts) < 3 or arc < min_arc:
                    continue

                gain = _estimate_stroke_coverage_gain(pts, rads, ref_img, canvas_np, tgt_col)
                if gain > best_gain:
                    best_gain = gain
                    best_cand = (sx, sy, pts, rads, cur_col, tgt_col, use_opaque)

            if best_cand is None:
                consecutive_misses += 1
                continue

            sx, sy, pts, rads, cur_col, tgt_col, use_opaque = best_cand
            pw, ld, new_err = solver.solve_one(
                cur_col, tgt_col, allow_opaque=use_opaque,
                max_load=cfg["max_load"], load_damping=cfg["load_damp"],
            )
            cur_w_err = float((((cur_col - tgt_col) ** 2) * cw_np).sum())
            if ld < 0.04 or new_err >= cur_w_err * 0.88:
                consecutive_misses += 1
                continue

            consecutive_misses = 0
            s_dict = {
                "pts": [[round(p[0], 4), round(p[1], 4)] for p in pts],
                "radii": [round(float(r), 5) for r in rads],
                "r": round(float(np.mean(rads)), 5),
                "pigments": [round(float(x), 4) for x in pw],
                "load": round(float(ld), 4),
                "wetness": round(float(np.clip(cfg["wet"] + rng.uniform(-0.06, 0.06), 0.08, 0.94)), 4),
                "stage": stage_idx,
            }
            renderer.render_stroke_inplace(canvas_t, s_dict)
            all_strokes.append(s_dict)
            kept += 1

        print(f"  [Pass {stage_idx}: {cfg['name']}] {kept} sweeping strokes")

    out_prefix_path = Path(out_prefix)
    out_prefix_path.parent.mkdir(parents=True, exist_ok=True)
    json_path = out_prefix_path.with_suffix(".strokes.json")

    payload = {
        "version": 4,
        "brush_model": "variable_width_polyline",
        "title": Path(image_path).stem.replace("_", " ").replace("-", " ").title(),
        "aspect": round(aspect, 5),
        "paper": palette.raw["paper"],
        "pigment_ids": palette.ids,
        "stroke_count": len(all_strokes),
        "strokes": all_strokes,
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, separators=(",", ":"))

    prev_w = preview_size if aspect >= 1.0 else int(round(preview_size * aspect))
    prev_h = int(round(preview_size / aspect)) if aspect >= 1.0 else preview_size
    hi_ren = VariableWidthWatercolorRenderer(palette, prev_h, prev_w, device="cpu")
    hi_img = hi_ren.render_all(all_strokes)

    preview_path = out_prefix_path.with_suffix(".preview.png")
    save_rgb_png(hi_img, preview_path)

    orig_img = img_pil.resize((prev_w, prev_h), Image.Resampling.LANCZOS)
    wc_img = Image.open(preview_path).convert("RGB")
    comp = Image.new("RGB", (prev_w * 2 + 12, prev_h), (245, 240, 232))
    comp.paste(orig_img, (0, 0))
    comp.paste(wc_img, (prev_w + 12, 0))
    compare_path = out_prefix_path.with_suffix(".compare.png")
    comp.save(compare_path)

    print(f"[hybrid-maxcov] {Path(image_path).name}: {len(all_strokes)} total strokes in {time.perf_counter() - t0:.1f}s -> {compare_path}")
    return json_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Maximal-Coverage Variable-Width Kubelka-Munk Watercolor Engine.")
    parser.add_argument("input", type=Path, help="Input image or folder of images")
    parser.add_argument("--out", type=Path, default=Path("../samples/hybrid_v2"), help="Output directory or prefix")
    parser.add_argument("--plan-size", type=int, default=320)
    parser.add_argument("--preview-size", type=int, default=960)
    args = parser.parse_args()

    if args.input.is_dir():
        exts = {".jpg", ".jpeg", ".png", ".webp"}
        imgs = sorted(p for p in args.input.iterdir() if p.suffix.lower() in exts)
        for p in imgs:
            plan_hybrid_watercolor(p, args.out / p.stem, plan_size=args.plan_size, preview_size=args.preview_size)
    else:
        plan_hybrid_watercolor(args.input, args.out, plan_size=args.plan_size, preview_size=args.preview_size)


if __name__ == "__main__":
    main()
