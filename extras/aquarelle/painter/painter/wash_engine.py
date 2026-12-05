"""Bounded Wet-Edge Watercolor Wash + Architectural Line-and-Wash Engine (v5).

Replaces overlapping airbrush-like brush worms with how real watercolor masters paint:
  Act 1 — Confident Architectural Under-Sketch:
          Canny NMS + connected chain tracing + Douglas-Peucker simplification turns noisy
          edges into crisp, confident hand-drawn straight/sweeping pencil-sepia lines.
  Act 2 — Broad Luminous Graded Washes (Felzenszwalb-Huttenlocher Segmentation):
          Groups each sky, sunlit facade, mountain, road, or tablecloth into unified bounded
          watercolor puddles with 2-point Kubelka-Munk color gradients, crisp wet-edge
          capillary tide-lines (Curtis et al. 1997), cold-press granulation, and preserved
          bare-paper highlights (no opaque white worms!).
  Act 3 — Mid-Scale Architectural & Form Glazes:
          Translucent K-M glazes layered over Act 2 for bay windows, shadowed overhangs,
          distant ridges, foliage masses, espresso liquid, and skyscraper bands.
  Act 4 — Crisp Dark Shadow Recesses, Selective Rigger Linework & Pinpoint Glints:
          Deep architectural windows, cast shadows, dark contour accents, and strictly
          tiny pinpoint gouache sparkles (only on bright glints inside dark areas).

Usage:
    uv run python -m painter.wash_engine ../photos --out ../samples/wash_v1
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

from .hybrid import FastKMSolver, bilateral_filter_rgb, chamfer_distance_to_edges
from .km import PigmentPalette, km_glaze
from .paint import save_rgb_png
from .renderer import make_cold_press_paper


# ── Felzenszwalb-Huttenlocher Graph-Based Segmentation ────────────────────────

def _rgb_to_perceptual(img_hwc: np.ndarray) -> np.ndarray:
    """Fast Lab-like perceptual 3-channel space emphasizing hue & luminance separation."""
    r = img_hwc[..., 0]
    g = img_hwc[..., 1]
    b = img_hwc[..., 2]
    L = 0.299 * r + 0.587 * g + 0.114 * b
    rg = (r - g) * 1.15
    yb = (0.5 * (r + g) - b) * 1.05
    return np.stack([L * 1.15, rg, yb], axis=-1).astype(np.float32)


def felzenszwalb_segment(img_hwc: np.ndarray, k: float = 16.0, min_size: int = 80) -> np.ndarray:
    """Exact Felzenszwalb & Huttenlocher (2004) graph-based segmentation -> int32 label map [H, W].

    Naturally groups uniform/gradient planes (sky, sunlit facades, shadowed walls, roads,
    mountains) into unified irregular shapes with crisp geometric boundaries.
    """
    H, W, _ = img_hwc.shape
    N = H * W
    feat = _rgb_to_perceptual(img_hwc)

    # 8-connected graph edges (horizontal, vertical, and both diagonals)
    idx = np.arange(N, dtype=np.int32).reshape(H, W)

    u_list, v_list, w_list = [], [], []
    # Right
    d = feat[:, 1:] - feat[:, :-1]
    u_list.append(idx[:, :-1].ravel())
    v_list.append(idx[:, 1:].ravel())
    w_list.append(np.sqrt((d * d).sum(axis=-1)).ravel())
    # Down
    d = feat[1:, :] - feat[:-1, :]
    u_list.append(idx[:-1, :].ravel())
    v_list.append(idx[1:, :].ravel())
    w_list.append(np.sqrt((d * d).sum(axis=-1)).ravel())
    # Down-right
    d = feat[1:, 1:] - feat[:-1, :-1]
    u_list.append(idx[:-1, :-1].ravel())
    v_list.append(idx[1:, 1:].ravel())
    w_list.append(np.sqrt((d * d).sum(axis=-1)).ravel())
    # Down-left
    d = feat[1:, :-1] - feat[:-1, 1:]
    u_list.append(idx[:-1, 1:].ravel())
    v_list.append(idx[1:, :-1].ravel())
    w_list.append(np.sqrt((d * d).sum(axis=-1)).ravel())

    eu = np.concatenate(u_list)
    ev = np.concatenate(v_list)
    ew = np.concatenate(w_list)

    order = np.argsort(ew, kind="mergesort")
    eu_s = eu[order].tolist()
    ev_s = ev[order].tolist()
    ew_s = ew[order].tolist()

    parent = list(range(N))
    size = [1] * N
    thresh = [k] * N  # internal_diff + k / size (starts at 0 + k / 1)

    for a, b, w in zip(eu_s, ev_s, ew_s):
        # Find root of a with path halving
        ra = a
        while parent[ra] != ra:
            parent[ra] = parent[parent[ra]]
            ra = parent[ra]
        rb = b
        while parent[rb] != rb:
            parent[rb] = parent[parent[rb]]
            rb = parent[rb]
        if ra != rb:
            if w <= thresh[ra] and w <= thresh[rb]:
                if size[ra] < size[rb]:
                    ra, rb = rb, ra
                parent[rb] = ra
                size[ra] += size[rb]
                thresh[ra] = w + k / size[ra]

    # Enforce minimum component size by merging tiny fragments along lightest edges
    if min_size > 1:
        for a, b, _w in zip(eu_s, ev_s, ew_s):
            ra = a
            while parent[ra] != ra:
                parent[ra] = parent[parent[ra]]
                ra = parent[ra]
            rb = b
            while parent[rb] != rb:
                parent[rb] = parent[parent[rb]]
                rb = parent[rb]
            if ra != rb and (size[ra] < min_size or size[rb] < min_size):
                if size[ra] < size[rb]:
                    ra, rb = rb, ra
                parent[rb] = ra
                size[ra] += size[rb]

    # Flatten roots into contiguous 0..M-1 labels
    roots = np.empty(N, dtype=np.int32)
    for i in range(N):
        r = i
        while parent[r] != r:
            r = parent[r]
        roots[i] = r
    _, labels = np.unique(roots, return_inverse=True)
    return labels.reshape(H, W).astype(np.int32)


# ── Canny NMS + Connected Chain Tracing + Douglas-Peucker Simplification ──────

def _douglas_peucker(pts: list[tuple[float, float]], eps: float) -> list[tuple[float, float]]:
    """Simplify a 2D polyline while keeping straight architectural segments crisp."""
    if len(pts) <= 2:
        return pts
    x0, y0 = pts[0]
    x1, y1 = pts[-1]
    dx = x1 - x0
    dy = y1 - y0
    denom = math.hypot(dx, dy)
    max_d = -1.0
    max_i = 0
    for i in range(1, len(pts) - 1):
        px, py = pts[i]
        if denom < 1e-6:
            d = math.hypot(px - x0, py - y0)
        else:
            d = abs(dy * px - dx * py + x1 * y0 - y1 * x0) / denom
        if d > max_d:
            max_d = d
            max_i = i
    if max_d > eps:
        left = _douglas_peucker(pts[: max_i + 1], eps)
        right = _douglas_peucker(pts[max_i:], eps)
        return left[:-1] + right
    return [pts[0], pts[-1]]


def _gaussian_smooth_2d(arr: np.ndarray, sigma: float = 1.15) -> np.ndarray:
    """Fast separable Gaussian blur on a 2D float32 array (removes pixel-staircase jaggies on SDFs)."""
    rad = max(1, int(math.ceil(sigma * 2.2)))
    xs = np.arange(-rad, rad + 1, dtype=np.float32)
    k = np.exp(-0.5 * (xs / sigma) ** 2)
    k /= k.sum()
    t = torch.from_numpy(arr[None, None, :, :].astype(np.float32))
    kx = torch.from_numpy(k.reshape(1, 1, 1, -1))
    ky = torch.from_numpy(k.reshape(1, 1, -1, 1))
    t = F.pad(t, (rad, rad, 0, 0), mode="replicate")
    t = F.conv2d(t, kx)
    t = F.pad(t, (0, 0, rad, rad), mode="replicate")
    t = F.conv2d(t, ky)
    return t[0, 0].numpy()


def _chaikin_smooth_corners(pts: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Preserve straight lines & sharp architectural corners, gently round medium curves (glass rims!)."""
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    for i in range(1, len(pts) - 1):
        ax, ay = pts[i - 1]
        bx, by = pts[i]
        cx, cy = pts[i + 1]
        v1x, v1y = bx - ax, by - ay
        v2x, v2y = cx - bx, cy - by
        n1, n2 = math.hypot(v1x, v1y) + 1e-6, math.hypot(v2x, v2y) + 1e-6
        cos_a = (v1x * v2x + v1y * v2y) / (n1 * n2)
        # Keep sharp architectural corners (< ~60 deg) crisp; gently curve organic arcs
        if cos_a > 0.35:
            out.append((0.25 * ax + 0.75 * bx, 0.25 * ay + 0.75 * by))
            out.append((0.75 * bx + 0.25 * cx, 0.75 * by + 0.25 * cy))
        else:
            out.append((bx, by))
    out.append(pts[-1])
    return out


def extract_structural_lines(
    img_hwc: np.ndarray,
    min_len_px: float = 15.0,
    dp_eps: float = 1.05,
    hi_pct: float = 90.0,
    max_lines: int = 110,
) -> list[dict]:
    """Extract crisp, high-contrast architectural & contour lines (never soft clouds or bokeh!)."""
    H, W, _ = img_hwc.shape
    # Mild 3x3 binomial denoise ONLY (preserves razor-thin glass rims & window mullions!)
    p0 = np.pad(img_hwc, ((1, 1), (1, 1), (0, 0)), mode="edge")
    clean = (
        p0[:-2, :-2] + 2.0 * p0[:-2, 1:-1] + p0[:-2, 2:]
        + 2.0 * p0[1:-1, :-2] + 4.0 * p0[1:-1, 1:-1] + 2.0 * p0[1:-1, 2:]
        + p0[2:, :-2] + 2.0 * p0[2:, 1:-1] + p0[2:, 2:]
    ) * (1.0 / 16.0)

    lum = 0.299 * clean[..., 0] + 0.587 * clean[..., 1] + 0.114 * clean[..., 2]
    p = np.pad(clean, ((1, 1), (1, 1), (0, 0)), mode="edge")
    gx_rgb = (-p[:-2, :-2] + p[:-2, 2:] - 2.0 * p[1:-1, :-2] + 2.0 * p[1:-1, 2:] - p[2:, :-2] + p[2:, 2:]) * 0.25
    gy_rgb = (-p[:-2, :-2] - 2.0 * p[:-2, 1:-1] - p[:-2, 2:] + p[2:, :-2] + 2.0 * p[2:, 1:-1] + p[2:, 2:]) * 0.25

    mag = np.sqrt((gx_rgb * gx_rgb + gy_rgb * gy_rgb).sum(axis=-1) + 1e-10)
    gx = 0.299 * gx_rgb[..., 0] + 0.587 * gx_rgb[..., 1] + 0.114 * gx_rgb[..., 2]
    gy = 0.299 * gy_rgb[..., 0] + 0.587 * gy_rgb[..., 1] + 0.114 * gy_rgb[..., 2]
    ang = np.arctan2(gy, gx)

    # 4-direction Non-Maximum Suppression -> razor-thin 1px edges
    ang_deg = (np.degrees(ang) + 180.0) % 180.0
    m_pad = np.pad(mag, 1, mode="constant")
    nms = np.zeros_like(mag)

    s0 = (ang_deg < 22.5) | (ang_deg >= 157.5)
    nms[s0] = np.where((mag[s0] >= m_pad[1:-1, :-2][s0]) & (mag[s0] >= m_pad[1:-1, 2:][s0]), mag[s0], 0.0)
    s1 = (ang_deg >= 22.5) & (ang_deg < 67.5)
    nms[s1] = np.where((mag[s1] >= m_pad[:-2, 2:][s1]) & (mag[s1] >= m_pad[2:, :-2][s1]), mag[s1], 0.0)
    s2 = (ang_deg >= 67.5) & (ang_deg < 112.5)
    nms[s2] = np.where((mag[s2] >= m_pad[:-2, 1:-1][s2]) & (mag[s2] >= m_pad[2:, 1:-1][s2]), mag[s2], 0.0)
    s3 = (ang_deg >= 112.5) & (ang_deg < 157.5)
    nms[s3] = np.where((mag[s3] >= m_pad[:-2, :-2][s3]) & (mag[s3] >= m_pad[2:, 2:][s3]), mag[s3], 0.0)

    nz = nms[nms > 0.03]
    if nz.size < 20:
        return []
    # High sharpness floor (0.145) guarantees soft clouds & bokeh NEVER produce wire lines!
    hi_thr = max(0.145, float(np.percentile(nz, hi_pct)))
    lo_thr = max(0.075, hi_thr * 0.48)

    strong_ys, strong_xs = np.where(nms >= hi_thr)
    strong_mags = nms[strong_ys, strong_xs]
    order = np.argsort(-strong_mags)

    visited = np.zeros((H, W), dtype=bool)
    nbrs = [(-1, -1), (0, -1), (1, -1), (-1, 0), (1, 0), (-1, 1), (0, 1), (1, 1)]
    raw_chains: list[tuple[float, float, list[tuple[float, float]]]] = []

    def trace_dir(sx: int, sy: int, init_dx: float, init_dy: float) -> list[tuple[float, float]]:
        pts: list[tuple[float, float]] = []
        cx, cy = sx, sy
        pdx, pdy = init_dx, init_dy
        for _ in range(160):
            best_score = -1.0
            best_pt = None
            best_dir = (pdx, pdy)
            for ox, oy in nbrs:
                nx, ny = cx + ox, cy + oy
                if nx < 1 or nx >= W - 1 or ny < 1 or ny >= H - 1:
                    continue
                if visited[ny, nx]:
                    continue
                mv = float(nms[ny, nx])
                if mv < lo_thr:
                    continue
                nd = math.hypot(ox, oy)
                ux, uy = ox / nd, oy / nd
                dot = ux * pdx + uy * pdy
                if dot < 0.45:
                    continue
                score = mv * (0.45 + 0.55 * dot)
                if score > best_score:
                    best_score = score
                    best_pt = (nx, ny)
                    best_dir = (0.72 * pdx + 0.28 * ux, 0.72 * pdy + 0.28 * uy)
            if best_pt is None:
                break
            cx, cy = best_pt
            visited[cy, cx] = True
            dn = math.hypot(best_dir[0], best_dir[1]) + 1e-8
            pdx, pdy = best_dir[0] / dn, best_dir[1] / dn
            pts.append((float(cx), float(cy)))
        return pts

    for k_idx in order:
        sx = int(strong_xs[k_idx])
        sy = int(strong_ys[k_idx])
        if visited[sy, sx]:
            continue
        visited[sy, sx] = True
        tx = -float(gy[sy, sx])
        ty = float(gx[sy, sx])
        tn = math.hypot(tx, ty) + 1e-8
        tx, ty = tx / tn, ty / tn

        fwd = trace_dir(sx, sy, tx, ty)
        bwd = trace_dir(sx, sy, -tx, -ty)
        chain = list(reversed(bwd)) + [(float(sx), float(sy))] + fwd
        if len(chain) < 7:
            continue

        arc = sum(
            math.hypot(chain[i + 1][0] - chain[i][0], chain[i + 1][1] - chain[i][1])
            for i in range(len(chain) - 1)
        )
        if arc < min_len_px:
            continue

        strength = float(np.mean([nms[int(y), int(x)] for x, y in chain]))
        if strength < 0.12:
            continue
        # Rank by sharpness^1.8 * sqrt(length) so crisp architecture & glass rims outrank long soft clouds!
        raw_chains.append(((strength ** 1.8) * math.sqrt(arc), strength, chain))

    raw_chains.sort(key=lambda item: -item[0])

    lines: list[dict] = []
    for score, strength, chain in raw_chains:
        if len(lines) >= max_lines:
            break

        # Check genuine luminance/color contrast across the edge (skip flat misty clouds!)
        dark_rgbs = []
        dark_lums = []
        lum_jumps = []
        for px, py in chain[:: max(1, len(chain) // 12)]:
            ix = min(W - 3, max(2, int(round(px))))
            iy = min(H - 3, max(2, int(round(py))))
            gn = math.hypot(float(gx[iy, ix]), float(gy[iy, ix])) + 1e-8
            nx = int(round(float(gx[iy, ix]) / gn * 2.5))
            ny = int(round(float(gy[iy, ix]) / gn * 2.5))
            x1, y1 = min(W - 1, max(0, ix + nx)), min(H - 1, max(0, iy + ny))
            x2, y2 = min(W - 1, max(0, ix - nx)), min(H - 1, max(0, iy - ny))
            l1, l2 = float(lum[y1, x1]), float(lum[y2, x2])
            lum_jumps.append(abs(l1 - l2))
            if l1 < l2:
                dark_rgbs.append(clean[y1, x1])
                dark_lums.append(l1)
            else:
                dark_rgbs.append(clean[y2, x2])
                dark_lums.append(l2)

        mean_jump = float(np.mean(lum_jumps))
        mean_dark_lum = float(np.mean(dark_lums))
        # Reject soft low-contrast cloud edges (low jump OR bright on both sides)
        if mean_jump < 0.14 or mean_dark_lum > 0.64:
            continue

        mean_dark_rgb = np.mean(dark_rgbs, axis=0).astype(np.float32)

        simp = _douglas_peucker(chain, dp_eps)
        if len(simp) < 2:
            continue
        if len(simp) <= 8:
            simp = _chaikin_smooth_corners(simp)
        if len(simp) > 15:
            simp = _douglas_peucker(chain, dp_eps * 1.75)[:15]

        # Subtle architectural pen overshoot (~1.4px at ends)
        if len(simp) >= 2:
            dx0, dy0 = simp[0][0] - simp[1][0], simp[0][1] - simp[1][1]
            d0 = math.hypot(dx0, dy0)
            if d0 > 7.0:
                ext = min(1.8, d0 * 0.05)
                simp[0] = (
                    min(W - 1.0, max(0.0, simp[0][0] + dx0 / d0 * ext)),
                    min(H - 1.0, max(0.0, simp[0][1] + dy0 / d0 * ext)),
                )
            dx1, dy1 = simp[-1][0] - simp[-2][0], simp[-1][1] - simp[-2][1]
            d1 = math.hypot(dx1, dy1)
            if d1 > 7.0:
                ext = min(1.8, d1 * 0.05)
                simp[-1] = (
                    min(W - 1.0, max(0.0, simp[-1][0] + dx1 / d1 * ext)),
                    min(H - 1.0, max(0.0, simp[-1][1] + dy1 / d1 * ext)),
                )

        arc = sum(
            math.hypot(simp[i + 1][0] - simp[i][0], simp[i + 1][1] - simp[i][1])
            for i in range(len(simp) - 1)
        )
        pts_norm = [[round(x / max(W - 1, 1), 4), round(y / max(H - 1, 1), 4)] for x, y in simp]
        lines.append({
            "pts": pts_norm,
            "arc_px": arc,
            "score": score,
            "strength": strength,
            "dark_rgb": mean_dark_rgb,
            "dark_lum": mean_dark_lum,
        })

    return lines


# ── Bounded Watercolor Wash + Line Renderer (CPU / PyTorch) ───────────────────

def _make_smooth_noise(H: int, W: int, grid_size: int, seed: int) -> np.ndarray:
    """Fast bilinear-interpolated value noise in [0, 1] for organic edge wobble & wash mottling."""
    rng = np.random.default_rng(seed)
    gh = max(4, int(round(grid_size * H / max(H, W))))
    gw = max(4, int(round(grid_size * W / max(H, W))))
    coarse = torch.from_numpy(rng.random((1, 1, gh, gw), dtype=np.float32))
    up = F.interpolate(coarse, size=(H, W), mode="bilinear", align_corners=True)
    return up[0, 0].numpy()


class WatercolorWashRenderer:
    """Authentic Curtis et al. (1997) bounded wet-edge wash + calligraphic line renderer."""

    def __init__(self, palette: PigmentPalette, height: int, width: int, device: str = "cpu"):
        self.palette = palette
        self.H = height
        self.W = width
        self.aspect = width / height
        self.device = torch.device(device)

        paper = make_cold_press_paper(height, width, self.device)
        self.tooth_np = paper.numpy()  # [H, W] in [0, 1]
        self.tooth_t = paper

        # Precompute multi-scale organic noise fields for paper wobble & wet-in-wet mottling
        self.wobble_lo = _make_smooth_noise(height, width, 18, seed=101)
        self.wobble_mid = _make_smooth_noise(height, width, 46, seed=202)
        self.mottle_lo = _make_smooth_noise(height, width, 12, seed=303)
        self.mottle_hi = _make_smooth_noise(height, width, 30, seed=404)

        self.paper_rgb = palette.paper_rgb.detach().cpu().numpy().astype(np.float32)
        self.K_tbl = palette.K.detach().cpu().numpy().astype(np.float32)  # [9, 3]
        self.S_tbl = palette.S.detach().cpu().numpy().astype(np.float32)  # [9, 3]
        self.gran_tbl = palette.granulation.detach().cpu().numpy().astype(np.float32)

    def blank_canvas(self) -> np.ndarray:
        """Arches cold-press cotton paper with subtle surface relief [H, W, 3]."""
        base = np.broadcast_to(self.paper_rgb[None, None, :], (self.H, self.W, 3)).copy()
        grain = 0.985 + 0.028 * self.tooth_np[..., None]
        return np.clip(base * grain, 0.0, 1.0).astype(np.float32)

    def _mix_ks(self, weights: list[float]) -> tuple[np.ndarray, np.ndarray, float]:
        w = np.asarray(weights, dtype=np.float32)
        w = w / (w.sum() + 1e-8)
        K = w @ self.K_tbl
        S = w @ self.S_tbl
        gran = float(w @ self.gran_tbl)
        return K, S, gran

    def _km_glaze_np(self, base_rgb: np.ndarray, Kd: np.ndarray, Sd: np.ndarray) -> np.ndarray:
        """Exact Kubelka-Munk optical glazing on numpy arrays [..., 3]."""
        # Overflow-safe hyperbolic form matching km.py
        S_safe = np.maximum(Sd, 1e-5)
        K_safe = np.maximum(Kd, 0.0)
        a = 1.0 + K_safe / S_safe
        b = np.sqrt(np.maximum(a * a - 1.0, 1e-6))
        bSd = np.minimum(b * S_safe, 20.0)
        th = np.tanh(bSd)
        sech = 1.0 / np.cosh(bSd)
        denom = a * th + b
        R = th / (denom + 1e-8)
        T = (b * sech) / (denom + 1e-8)
        return np.clip(R + (T * T * base_rgb) / np.maximum(1.0 - R * base_rgb, 1e-4), 0.0, 1.0)

    def deposit_wash_shape(
        self,
        canvas: np.ndarray,
        sdf_bbox: np.ndarray,
        bbox: tuple[int, int, int, int],
        axis_vec: tuple[float, float],
        pigments0: list[float],
        load0: float,
        pigments1: list[float],
        load1: float,
        wetness: float,
        phase: float = 0.0,
        edge_shrink_px: float = 0.35,
    ) -> np.ndarray:
        """Deposit a bounded graded watercolor wash with crisp wet-edge capillary tide-line."""
        x0, y0, x1, y1 = bbox
        bh = y1 - y0
        bw = x1 - x0
        if bh < 2 or bw < 2:
            return canvas

        # Upsample bbox SDF smoothly to preview resolution if needed
        if sdf_bbox.shape != (bh, bw):
            sdf_t = torch.from_numpy(sdf_bbox[None, None, :, :].astype(np.float32))
            sdf_up = F.interpolate(sdf_t, size=(bh, bw), mode="bilinear", align_corners=True)[0, 0].numpy()
            scale_px = math.sqrt((bh * bw) / max(1.0, float(sdf_bbox.shape[0] * sdf_bbox.shape[1])))
            sdf_px = sdf_up * scale_px
        else:
            sdf_px = sdf_bbox.astype(np.float32)

        tooth = self.tooth_np[y0:y1, x0:x1]
        w_lo = self.wobble_lo[y0:y1, x0:x1]
        w_mid = self.wobble_mid[y0:y1, x0:x1]
        m_lo = self.mottle_lo[y0:y1, x0:x1]
        m_hi = self.mottle_hi[y0:y1, x0:x1]

        # Rotate/shift noise subtly per stroke via phase so adjacent washes have distinct organic edges!
        ph_shift = 0.5 + 0.5 * math.sin(phase * 3.7)
        warp = (w_lo * ph_shift + w_mid * (1.0 - ph_shift))

        # Scale edge softness & wobble proportionally to canvas resolution (960px ref)
        res_scale = max(self.H, self.W) / 960.0
        wobble_px = (2.1 * wetness + 0.65) * res_scale
        tooth_px = (1.6 * wetness + 0.85) * res_scale
        sdf_org = sdf_px - edge_shrink_px * res_scale + (warp - 0.5) * wobble_px + (tooth - 0.5) * tooth_px

        # RAZOR-CRISP dried-watercolor boundary (real watercolor has crisp pigment-pooled edges, NOT blur!)
        edge_soft = max(0.45, (0.62 + 0.52 * wetness) * res_scale)
        body = 1.0 / (1.0 + np.exp(-np.clip(sdf_org / edge_soft, -18.0, 18.0)))

        # True Curtis et al. (1997) capillary tide-line (backrun):
        # Water evaporates fastest at the rim -> pulls suspended pigment into a crisp translucent
        # border while lifting the interior slightly so average mass stays luminous & glowing!
        ring_center = 1.8 * res_scale
        ring_width = (2.0 + 1.4 * wetness) * res_scale
        ring_band = np.exp(-((sdf_org - ring_center) / max(0.6, ring_width)) ** 2)
        ring_break = 0.35 + 0.65 * warp
        interior_lift = 1.0 - 0.16 * wetness * (
            1.0 / (1.0 + np.exp(-np.clip((sdf_org - 3.6 * res_scale) / max(1.0, 2.5 * res_scale), -12.0, 12.0)))
        )
        capillary = interior_lift + 0.48 * wetness * ring_break * ring_band

        # Organic liquid wet-in-wet mottling & pigment bloom (kills flat digital fill look!)
        mottle_wave = 0.5 + 0.5 * np.cos(phase * 2.1 + m_lo * 3.8 + m_hi * 1.9)
        mottle = 0.80 + 0.38 * (0.62 * m_lo + 0.38 * m_hi) * (0.45 + 0.55 * mottle_wave)

        # Dry-brush paper-tooth sparkle on drier Pass 3 strokes
        dry_fac = max(0.0, 1.0 - wetness) ** 1.35
        dry_mod = np.clip(1.0 - dry_fac * 0.46 * np.clip((tooth - 0.44) * 2.2, 0.0, 1.0), 0.32, 1.0)

        # Principal-axis linear gradient t in [0, 1] across the bounding box
        yy, xx = np.mgrid[0:bh, 0:bw].astype(np.float32)
        ux = (xx / max(bw - 1, 1)) - 0.5
        uy = (yy / max(bh - 1, 1)) - 0.5
        proj = ux * axis_vec[0] + uy * axis_vec[1]
        p_min, p_max = float(proj.min()), float(proj.max())
        t = np.clip((proj - p_min) / max(p_max - p_min, 1e-5), 0.0, 1.0)

        K0, S0, gran0 = self._mix_ks(pigments0)
        K1, S1, gran1 = self._mix_ks(pigments1)
        gran = 0.5 * (gran0 + gran1)

        # Cold-press paper granulation (pigment settles into valleys of Arches 300gsm paper!)
        gran_mod = np.clip(1.0 + gran * (0.5 - tooth) * 0.62, 0.52, 1.50)

        thick_mod = body * capillary * mottle * dry_mod * gran_mod
        load_map = (1.0 - t) * load0 + t * load1
        thick = (thick_mod * load_map)[..., None]

        K_map = (1.0 - t[..., None]) * K0[None, None, :] + t[..., None] * K1[None, None, :]
        S_map = (1.0 - t[..., None]) * S0[None, None, :] + t[..., None] * S1[None, None, :]

        sub = canvas[y0:y1, x0:x1]
        canvas[y0:y1, x0:x1] = self._km_glaze_np(sub, K_map * thick, S_map * thick)
        return canvas

    def deposit_line_stroke(
        self,
        canvas: np.ndarray,
        pts: list[list[float]],
        width_norm: float,
        pigments: list[float],
        load: float,
        dry_skip: float = 0.35,
    ) -> np.ndarray:
        """Deposit a crisp, confident tapered ink / graphite / rigger-brush line stroke."""
        if len(pts) < 2:
            return canvas
        pts_arr = np.asarray(pts, dtype=np.float32)
        px_pts = np.stack([pts_arr[:, 0] * (self.W - 1), pts_arr[:, 1] * (self.H - 1)], axis=-1)
        r_px = max(0.75, width_norm * self.H)

        pad = int(math.ceil(r_px * 3.0 + 3.0))
        x0 = max(0, int(math.floor(px_pts[:, 0].min())) - pad)
        x1 = min(self.W, int(math.ceil(px_pts[:, 0].max())) + pad + 1)
        y0 = max(0, int(math.floor(px_pts[:, 1].min())) - pad)
        y1 = min(self.H, int(math.ceil(px_pts[:, 1].max())) + pad + 1)
        if x1 <= x0 or y1 <= y0:
            return canvas

        yy, xx = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        q_min = np.full((y1 - y0, x1 - x0), 1e6, dtype=np.float32)
        best_t = np.zeros_like(q_min)

        segs = len(px_pts) - 1
        for i in range(segs):
            ax, ay = px_pts[i]
            bx, by = px_pts[i + 1]
            dx, dy = bx - ax, by - ay
            len2 = dx * dx + dy * dy + 1e-8
            proj = np.clip(((xx - ax) * dx + (yy - ay) * dy) / len2, 0.0, 1.0)
            cx = ax + proj * dx
            cy = ay + proj * dy
            t_seg = (i + proj) / segs
            # Graceful calligraphic pressure taper: pointed ends, confident belly
            r_local = r_px * (0.35 + 0.75 * np.maximum(0.0, np.sin(t_seg * math.pi)) ** 0.55)
            q = np.hypot(xx - cx, yy - cy) / np.maximum(r_local, 0.55)
            better = q < q_min
            q_min = np.where(better, q, q_min)
            best_t = np.where(better, t_seg, best_t)

        tooth = self.tooth_np[y0:y1, x0:x1]
        # Crisp pen/rigger edge + subtle dry-tooth paper skip!
        body = 1.0 / (1.0 + np.exp(np.clip((q_min - 1.0) / 0.28, -14.0, 14.0)))
        tooth_skip = np.clip(1.0 - dry_skip * np.clip((tooth - 0.42) * 2.0, 0.0, 1.0), 0.22, 1.0)
        # Slight natural fading at very end of stroke
        pressure = 0.78 + 0.28 * np.sin(best_t * math.pi)
        thick = (body * tooth_skip * pressure * load)[..., None]

        K, S, _ = self._mix_ks(pigments)
        sub = canvas[y0:y1, x0:x1]
        canvas[y0:y1, x0:x1] = self._km_glaze_np(sub, K[None, None, :] * thick, S[None, None, :] * thick)
        return canvas


# ── Region Analysis & Mask Encoding ───────────────────────────────────────────

def _region_principal_axis(xs: np.ndarray, ys: np.ndarray) -> tuple[float, float]:
    """Principal axis unit vector (ux, uy) of a region's pixel coordinates."""
    if xs.size < 4:
        return (0.0, 1.0)
    dx = xs - xs.mean()
    dy = ys - ys.mean()
    cxx = float((dx * dx).mean())
    cyy = float((dy * dy).mean())
    cxy = float((dx * dy).mean())
    ang = 0.5 * math.atan2(2.0 * cxy, cxx - cyy)
    return (math.cos(ang), math.sin(ang))


def _fit_region_gradient(
    xs: np.ndarray,
    ys: np.ndarray,
    rgbs: np.ndarray,
    axis: tuple[float, float],
) -> tuple[np.ndarray, np.ndarray]:
    """Fit a smooth 2-point watercolor color gradient (rgb0, rgb1) along region's principal axis."""
    proj = xs * axis[0] + ys * axis[1]
    p_lo = float(np.percentile(proj, 15))
    p_hi = float(np.percentile(proj, 85))
    if p_hi - p_lo < 2.0 or xs.size < 24:
        m = np.median(rgbs, axis=0).astype(np.float32)
        return m, m
    m0 = rgbs[proj <= np.percentile(proj, 35)]
    m1 = rgbs[proj >= np.percentile(proj, 65)]
    rgb0 = np.median(m0, axis=0).astype(np.float32) if m0.size else np.median(rgbs, axis=0).astype(np.float32)
    rgb1 = np.median(m1, axis=0).astype(np.float32) if m1.size else np.median(rgbs, axis=0).astype(np.float32)
    return rgb0, rgb1


def _signed_distance_bbox(mask_full: np.ndarray, pad: int = 5, smooth_sigma: float = 1.15) -> tuple[np.ndarray, tuple[int, int, int, int]]:
    """Compute Gaussian-smoothed signed distance field (positive inside) on a tight padded bbox."""
    H, W = mask_full.shape
    ys, xs = np.where(mask_full)
    x0 = max(0, int(xs.min()) - pad)
    x1 = min(W, int(xs.max()) + pad + 1)
    y0 = max(0, int(ys.min()) - pad)
    y1 = min(H, int(ys.max()) + pad + 1)

    sub = mask_full[y0:y1, x0:x1]
    d_in = chamfer_distance_to_edges(~sub)
    d_out = chamfer_distance_to_edges(sub)
    sdf = np.where(sub, d_in - 0.5, -(d_out - 0.5)).astype(np.float32)
    if smooth_sigma > 0.1 and sdf.shape[0] >= 5 and sdf.shape[1] >= 5:
        sdf = _gaussian_smooth_2d(sdf, sigma=smooth_sigma)
    return sdf, (x0, y0, x1, y1)


# ── Main 4-Act Bounded Wash + Architectural Line Planner ──────────────────────

def plan_watercolor_painting(
    image_path: Path,
    plan_size: int = 300,
    seed: int = 42,
) -> tuple[dict, np.ndarray, list[dict]]:
    """Plan a full 4-Act watercolor painting (lines + bounded wet-edge washes) for any photo."""
    t0 = time.perf_counter()
    rng = np.random.default_rng(seed)

    img_pil = Image.open(image_path).convert("RGB")
    orig_w, orig_h = img_pil.size
    aspect = orig_w / orig_h
    scale = min(1.0, plan_size / max(orig_w, orig_h))
    W = max(80, int(round(orig_w * scale)))
    H = max(80, int(round(orig_h * scale)))

    raw_np = np.asarray(img_pil.resize((W, H), Image.Resampling.LANCZOS), dtype=np.float32) / 255.0

    # Gentle watercolor luminosity lift + slight pigment vibrance so paintings sing like real watercolor!
    lum_raw = 0.299 * raw_np[..., 0] + 0.587 * raw_np[..., 1] + 0.114 * raw_np[..., 2]
    target_np = np.power(np.clip(raw_np, 0.0, 1.0), 0.90)
    mean_l = (0.299 * target_np[..., 0] + 0.587 * target_np[..., 1] + 0.114 * target_np[..., 2])[..., None]
    target_np = np.clip(mean_l + (target_np - mean_l) * 1.12, 0.0, 1.0).astype(np.float32)
    target_lum = 0.299 * target_np[..., 0] + 0.587 * target_np[..., 1] + 0.114 * target_np[..., 2]

    palette = PigmentPalette(device="cpu")
    solver = FastKMSolver(palette)
    renderer = WatercolorWashRenderer(palette, H, W, device="cpu")
    canvas = renderer.blank_canvas()

    # Edge-preserving bilateral pre-filtering at 2 scales
    ref_broad = bilateral_filter_rgb(target_np, radius=4, sigma_s=3.8, sigma_r=0.17)
    ref_mid = bilateral_filter_rgb(target_np, radius=3, sigma_s=2.4, sigma_r=0.10)

    # Watercolor Masking Fluid (White Top-Hat Morphology):
    # Mathematically isolates ONLY thin bright features <= 6px wide (alpine footpath, glass specular
    # rim & handle, lit skyscraper window bands) — ZERO halo along wide sky/mountain edges!
    t_lum_4d = torch.from_numpy(target_lum[None, None, :, :].astype(np.float32))
    # Grayscale opening = dilation(erosion(x)) using max_pool2d on -x and +x
    eroded = -F.max_pool2d(-t_lum_4d, kernel_size=7, stride=1, padding=3)
    opened = F.max_pool2d(eroded, kernel_size=7, stride=1, padding=3)[0, 0].numpy()
    white_tophat = target_lum - opened
    masking_fluid = (target_lum > 0.72) & (white_tophat > 0.16)

    # Luminous watercolor pigment solver: gently discourages flat Payne's Grey in Stage 0-1
    # midtones so shadows glow with Ultramarine + Burnt Sienna without turning deep shadows purple!
    payne_pen_vec = solver.trans_w[:, 7] * 0.0065  # [C]

    @torch.no_grad()
    def solve_luminous(base_rgb: np.ndarray, target_rgb: np.ndarray, max_load: float, load_damping: float, penalize_grey: bool) -> tuple[np.ndarray, float, float]:
        loads = solver.loads_trans
        loads = loads[loads <= max_load + 1e-4]
        if loads.numel() == 0:
            loads = torch.tensor([max_load], dtype=torch.float32)
        C = solver.trans_K.shape[0]
        L = loads.shape[0]
        cw_t = torch.tensor([2.2, 4.0, 1.3], dtype=torch.float32)
        b_t = torch.from_numpy(base_rgb.astype(np.float32)).view(1, 1, 3)
        t_t = torch.from_numpy(target_rgb.astype(np.float32)).view(1, 1, 3)
        pred = km_glaze(
            b_t.expand(C, L, 3),
            solver.trans_K.unsqueeze(1).expand(C, L, 3),
            solver.trans_S.unsqueeze(1).expand(C, L, 3),
            loads.view(1, L, 1).expand(C, L, 1),
        )
        err = (((pred - t_t) ** 2) * cw_t).sum(dim=-1)
        err_reg = err + 0.002 * loads.view(1, L)
        if penalize_grey:
            err_reg = err_reg + payne_pen_vec.unsqueeze(1)
        best_flat = int(err_reg.view(-1).argmin().item())
        best_c, best_l = divmod(best_flat, L)
        return solver.trans_w[best_c].numpy(), float(loads[best_l].item()) * load_damping, float(err[best_c, best_l].item())

    ops: list[dict] = []  # Full op list for rendering & JSON export
    render_items: list[dict] = []  # Includes raw SDFs for high-res preview

    # ── 4 Hierarchical Pure-Watercolor Bounded Wash Layers ────────────────────
    # Stage 0: Big luminous graded washes (sky, facades, mountains, road, tablecloth folds)
    # Stage 1: Mid-scale architectural & form glazes (bay windows, overhangs, espresso, foliage)
    # Stage 2: Crisp shadow recesses (windows, archways, street bollards, tree clusters)
    # Stage 3: Fine crisp focal accents (window mullions, glass rim darks, chalets, spire detail)
    HW = H * W
    wash_layers = [
        {
            "stage": 0,
            "name": "Broad Luminous Washes",
            "seg_img": ref_broad,
            "ref_img": ref_broad,
            "k": 1.65,
            "min_size": max(65, int(HW * 0.0055)),
            "wetness": 0.88,
            "load_damp": 0.74,
            "max_load": 1.25,
            "skip_bright_lum": 0.885,
            "min_darken": 0.020,
            "min_can_lum": 0.0,
            "max_regions": 55,
            "edge_shrink": 0.42,
            "smooth_sigma": 0.85,
            "dark_only": False,
            "penalize_grey": True,
            "apply_frisket": True,
        },
        {
            "stage": 1,
            "name": "Mid-Scale Architectural & Form Glazes",
            "seg_img": ref_mid,
            "ref_img": ref_mid,
            "k": 0.65,
            "min_size": max(24, int(HW * 0.0011)),
            "wetness": 0.60,
            "load_damp": 0.78,
            "max_load": 1.85,
            "skip_bright_lum": 0.90,
            "min_darken": 0.032,
            "min_can_lum": 0.12,
            "max_regions": 120,
            "edge_shrink": 0.22,
            "smooth_sigma": 0.58,
            "dark_only": False,
            "penalize_grey": True,
            "apply_frisket": True,
        },
        {
            "stage": 2,
            "name": "Crisp Dark Shadow Recesses",
            "seg_img": target_np,
            "ref_img": target_np,
            "k": 0.28,
            "min_size": max(10, int(HW * 0.00022)),
            "wetness": 0.36,
            "load_damp": 0.84,
            "max_load": 2.35,
            "skip_bright_lum": 0.64,
            "min_darken": 0.068,
            "min_can_lum": 0.16,
            "max_regions": 150,
            "edge_shrink": 0.08,
            "smooth_sigma": 0.38,
            "dark_only": True,
            "penalize_grey": False,
            "apply_frisket": True,
        },
        {
            "stage": 3,
            "name": "Fine Architectural & Focal Accents",
            "seg_img": target_np,
            "ref_img": target_np,
            "k": 0.14,
            "min_size": 5,
            "wetness": 0.24,
            "load_damp": 0.86,
            "max_load": 2.40,
            "skip_bright_lum": 0.50,
            "min_darken": 0.11,
            "min_can_lum": 0.20,
            "max_regions": 140,
            "edge_shrink": 0.0,
            "smooth_sigma": 0.20,
            "dark_only": True,
            "penalize_grey": False,
            "apply_frisket": False,
        },
    ]

    cw = np.array([2.2, 4.0, 1.3], dtype=np.float32)

    for layer in wash_layers:
        labels = felzenszwalb_segment(layer["seg_img"], k=layer["k"], min_size=layer["min_size"])
        n_regs = int(labels.max()) + 1
        ref_img = layer["ref_img"]

        # Score and sort regions: largest & most luminous washes first (painterly light-to-dark order!)
        candidates = []
        for rid in range(n_regs):
            mask = labels == rid
            if layer["apply_frisket"]:
                mask = mask & (~masking_fluid)
            area = int(mask.sum())
            if area < max(5, layer["min_size"] // 2):
                continue
            reg_tgt = ref_img[mask]
            reg_lums = 0.299 * reg_tgt[:, 0] + 0.587 * reg_tgt[:, 1] + 0.114 * reg_tgt[:, 2]
            p75_lum = float(np.percentile(reg_lums, 75))
            mean_lum = float(reg_lums.mean())
            if p75_lum > layer["skip_bright_lum"]:
                continue

            reg_can = canvas[mask]
            can_lum = float((0.299 * reg_can[:, 0] + 0.587 * reg_can[:, 1] + 0.114 * reg_can[:, 2]).mean())
            if can_lum < layer["min_can_lum"]:
                continue
            diff = reg_tgt - reg_can
            err = float(np.sqrt((diff * diff).sum(axis=-1)).mean())

            if layer["dark_only"]:
                if can_lum - mean_lum < layer["min_darken"]:
                    continue
            else:
                if can_lum - mean_lum < layer["min_darken"] and err < 0.085:
                    continue

            # Painterly order: Pass 0 sorts bright-to-dark & large-to-small; Pass 1-3 by visual impact!
            impact = err * (area ** 0.65)
            sort_key = (mean_lum * 0.35 - (area / HW) * 0.8) if layer["stage"] == 0 else -impact
            candidates.append((sort_key, rid, area, mean_lum))

        candidates.sort(key=lambda c: c[0])
        kept = 0

        for _, rid, area, _ in candidates:
            if kept >= layer["max_regions"]:
                break
            mask = labels == rid
            if layer["apply_frisket"]:
                mask = mask & (~masking_fluid)
            ys, xs = np.where(mask)
            if xs.size < 4:
                continue

            reg_tgt = ref_img[mask]
            reg_can = canvas[mask]
            tgt_lum_m = float((0.299 * reg_tgt[:, 0] + 0.587 * reg_tgt[:, 1] + 0.114 * reg_tgt[:, 2]).mean())
            can_lum_m = float((0.299 * reg_can[:, 0] + 0.587 * reg_can[:, 1] + 0.114 * reg_can[:, 2]).mean())
            if can_lum_m < layer["min_can_lum"] or can_lum_m - tgt_lum_m < layer["min_darken"] * 0.75:
                continue

            axis = _region_principal_axis(xs.astype(np.float32), ys.astype(np.float32))
            rgb0_t, rgb1_t = _fit_region_gradient(xs.astype(np.float32), ys.astype(np.float32), reg_tgt, axis)
            rgb0_c, rgb1_c = _fit_region_gradient(xs.astype(np.float32), ys.astype(np.float32), reg_can, axis)

            # Solve luminous Kubelka-Munk pigments for BOTH gradient ends
            w0, l0, err0 = solve_luminous(
                rgb0_c, rgb0_t, max_load=layer["max_load"], load_damping=layer["load_damp"], penalize_grey=layer["penalize_grey"]
            )
            w1, l1, err1 = solve_luminous(
                rgb1_c, rgb1_t, max_load=layer["max_load"], load_damping=layer["load_damp"], penalize_grey=layer["penalize_grey"]
            )

            cur_err0 = float(((rgb0_c - rgb0_t) ** 2 * cw).sum())
            cur_err1 = float(((rgb1_c - rgb1_t) ** 2 * cw).sum())
            if max(l0, l1) < 0.04 or (err0 + err1) >= (cur_err0 + cur_err1) * 0.92:
                continue

            sdf_bbox, bbox = _signed_distance_bbox(mask, pad=5, smooth_sigma=layer["smooth_sigma"])
            wet_v = float(np.clip(layer["wetness"] + rng.uniform(-0.07, 0.07), 0.14, 0.95))
            phase = float(rng.uniform(0.0, 6.283))

            renderer.deposit_wash_shape(
                canvas, sdf_bbox, bbox, axis, w0, l0, w1, l1, wet_v, phase=phase, edge_shrink_px=layer["edge_shrink"]
            )

            nx0, ny0, nx1, ny1 = bbox[0] / W, bbox[1] / H, bbox[2] / W, bbox[3] / H
            item = {
                "kind": "wash",
                "stage": layer["stage"],
                "bbox_px": bbox,
                "bbox_norm": [round(nx0, 5), round(ny0, 5), round(nx1, 5), round(ny1, 5)],
                "axis": [round(axis[0], 4), round(axis[1], 4)],
                "pigments0": [round(float(v), 4) for v in w0],
                "load0": round(l0, 4),
                "pigments1": [round(float(v), 4) for v in w1],
                "load1": round(l1, 4),
                "wetness": round(wet_v, 3),
                "phase": round(phase, 3),
                "edge_shrink": layer["edge_shrink"],
                "sdf_bbox": sdf_bbox,
            }
            render_items.append(item)
            ops.append({k: v for k, v in item.items() if k != "sdf_bbox"})
            kept += 1

    dt = time.perf_counter() - t0
    washes_n = len(render_items)
    stage_hist = [sum(1 for it in render_items if it["stage"] == s) for s in range(4)]
    print(f"  [{image_path.name}] {washes_n} crisp bounded washes (stages={stage_hist}) in {dt:.2f}s")

    plan = {
        "version": 5,
        "brush_model": "bounded_wash_and_line",
        "title": image_path.stem.replace("_", " ").replace("-", " ").title(),
        "aspect": round(aspect, 5),
        "plan_w": W,
        "plan_h": H,
        "paper": {"reflectance": [round(float(v), 4) for v in palette.paper_rgb.tolist()]},
        "op_count": len(ops),
        "ops": ops,
    }
    return plan, canvas, render_items


def render_highres_preview(
    render_items: list[dict],
    aspect: float,
    preview_size: int = 960,
) -> np.ndarray:
    """Replay all bounded washes & crisp architectural lines at crisp high resolution."""
    if aspect >= 1.0:
        W = preview_size
        H = max(64, int(round(preview_size / aspect)))
    else:
        H = preview_size
        W = max(64, int(round(preview_size * aspect)))

    palette = PigmentPalette(device="cpu")
    renderer = WatercolorWashRenderer(palette, H, W, device="cpu")
    canvas = renderer.blank_canvas()

    for it in render_items:
        if it["kind"] == "wash":
            nx0, ny0, nx1, ny1 = it["bbox_norm"]
            x0 = max(0, int(round(nx0 * W)))
            y0 = max(0, int(round(ny0 * H)))
            x1 = min(W, int(round(nx1 * W)))
            y1 = min(H, int(round(ny1 * H)))
            renderer.deposit_wash_shape(
                canvas,
                it["sdf_bbox"],
                (x0, y0, x1, y1),
                tuple(it["axis"]),
                it["pigments0"],
                it["load0"],
                it["pigments1"],
                it["load1"],
                it["wetness"],
                phase=it["phase"],
                edge_shrink_px=it["edge_shrink"],
            )
        else:
            renderer.deposit_line_stroke(
                canvas,
                it["pts"],
                it["width"],
                it["pigments"],
                it["load"],
                dry_skip=it.get("dry_skip", 0.30),
            )

    # Subtle cold-press cotton paper directional relief lighting (like real gallery lighting!)
    t_pad = np.pad(renderer.tooth_np, ((0, 1), (0, 1)), mode="edge")
    relief = ((t_pad[:-1, 1:] - renderer.tooth_np) * 0.7 + (t_pad[1:, :-1] - renderer.tooth_np) * 0.7) * 0.14
    canvas = np.clip(canvas * (1.0 + relief[..., None]), 0.0, 1.0)
    return canvas


def main() -> None:
    parser = argparse.ArgumentParser(description="Bounded Wet-Edge Watercolor Wash + Architectural Line Engine (v5)")
    parser.add_argument("input", type=Path, help="Input photo or folder of photos")
    parser.add_argument("--out", type=Path, default=Path("../samples/wash_v1"), help="Output directory")
    parser.add_argument("--plan-size", type=int, default=300, help="Planning long-edge resolution")
    parser.add_argument("--preview-size", type=int, default=960, help="Preview long-edge resolution")
    args = parser.parse_args()

    out_dir = args.out.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    if args.input.is_dir():
        exts = {".jpg", ".jpeg", ".png", ".webp"}
        files = sorted(p for p in args.input.iterdir() if p.suffix.lower() in exts)
    else:
        files = [args.input]

    for img_path in files:
        plan, _plan_canvas, render_items = plan_watercolor_painting(img_path, plan_size=args.plan_size)
        hi_rgb = render_highres_preview(render_items, plan["aspect"], preview_size=args.preview_size)

        stem = img_path.stem
        preview_path = out_dir / f"{stem}.preview.png"
        compare_path = out_dir / f"{stem}.compare.png"
        save_rgb_png(torch.from_numpy(hi_rgb), preview_path)

        # Save side-by-side comparison
        H, W, _ = hi_rgb.shape
        orig = Image.open(img_path).convert("RGB").resize((W, H), Image.Resampling.LANCZOS)
        orig_np = np.asarray(orig, dtype=np.float32) / 255.0
        sep = np.ones((H, 10, 3), dtype=np.float32) * 0.96
        comp = np.concatenate([orig_np, sep, hi_rgb], axis=1)
        save_rgb_png(torch.from_numpy(comp), compare_path)
        print(f"    -> {compare_path}")


if __name__ == "__main__":
    main()
