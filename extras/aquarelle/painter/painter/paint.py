"""4-stage coarse-to-fine differentiable Kubelka-Munk analytical chisel/round watercolor optimizer.

Usage:
    uv run aquarelle-paint ../photos/saigon_night.jpg --out ../samples/saigon_night_v3 --set-default
"""

from __future__ import annotations

import argparse
import json
import math
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image

from .km import PigmentPalette, km_glaze
from .losses import compute_edge_saliency, srgb_to_lab, stroke_regularization_loss, watercolor_image_loss
from .renderer import DifferentiableWatercolorRenderer, StrokeBatch


@dataclass
class StageSpec:
    name: str
    stage_idx: int
    num_strokes: int
    steps: int
    len_min: float
    len_max: float
    wid_min: float
    wid_max: float
    flat_min: float
    flat_max: float
    bend_max: float
    wet_min: float
    wet_max: float
    load_min: float
    load_max: float
    lr: float
    allow_opaque: bool = False


def select_device(requested: str = "auto") -> torch.device:
    if requested != "auto":
        return torch.device(requested)
    if torch.backends.mps.is_available():
        return torch.device("mps")
    if torch.cuda.is_available():
        return torch.device("cuda")
    return torch.device("cpu")


def load_target_image(path: Path | str, max_dim: int = 240) -> tuple[torch.Tensor, int, int]:
    """Load an image as float32 RGB [H, W, 3] in [0, 1], resized preserving aspect ratio."""
    img = Image.open(path).convert("RGB")
    w, h = img.size
    scale = min(1.0, max_dim / max(w, h))
    new_w = max(32, int(round(w * scale / 8)) * 8)
    new_h = max(32, int(round(h * scale / 8)) * 8)
    if (new_w, new_h) != (w, h):
        img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)
    arr = np.asarray(img, dtype=np.float32) / 255.0
    return torch.from_numpy(arr), new_h, new_w


def _compute_tangent_angle_field(target_rgb: torch.Tensor) -> torch.Tensor:
    """Compute smoothed structure-tensor contour tangent angle [H, W] in radians."""
    lum = (
        0.299 * target_rgb[..., 0]
        + 0.587 * target_rgb[..., 1]
        + 0.114 * target_rgb[..., 2]
    ).unsqueeze(0).unsqueeze(0)

    kx = torch.tensor([[-1.0, 0.0, 1.0], [-2.0, 0.0, 2.0], [-1.0, 0.0, 1.0]], device=lum.device).view(1, 1, 3, 3)
    ky = kx.transpose(-1, -2)
    gx = F.conv2d(lum, kx, padding=1)
    gy = F.conv2d(lum, ky, padding=1)

    jxx = F.avg_pool2d(gx * gx, kernel_size=5, stride=1, padding=2)
    jyy = F.avg_pool2d(gy * gy, kernel_size=5, stride=1, padding=2)
    jxy = F.avg_pool2d(gx * gy, kernel_size=5, stride=1, padding=2)

    theta = 0.5 * torch.atan2(2.0 * jxy, jxx - jyy + 1e-8)
    return (theta + 0.5 * math.pi).squeeze(0).squeeze(0)


def _build_candidate_pigment_grid(
    palette: PigmentPalette, allow_opaque: bool = False
) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    """Precompute pure + 2-pigment mixes [C, P] and their (K, S) for fast stroke color seeding."""
    P = palette.num_pigments
    allowed = [i for i in range(P) if allow_opaque or not bool(palette.opaque_mask[i].item())]
    weights_list = []
    for i in allowed:
        w = torch.zeros(P, device=palette.device)
        w[i] = 1.0
        weights_list.append(w)
    for idx_a, i in enumerate(allowed):
        for j in allowed[idx_a + 1 :]:
            for alpha in (0.5, 0.72, 0.28):
                w = torch.zeros(P, device=palette.device)
                w[i] = alpha
                w[j] = 1.0 - alpha
                weights_list.append(w)
    weights = torch.stack(weights_list, dim=0)
    K, S, _ = palette.mix(weights)
    return weights, K, S


class ParameterizedChiselStage(nn.Module):
    """Learnable unconstrained parameters mapped cleanly into valid chisel/round stroke ranges."""

    def __init__(
        self,
        cx_init: torch.Tensor,
        cy_init: torch.Tensor,
        angle_init: torch.Tensor,
        len_init: torch.Tensor,
        wid_init: torch.Tensor,
        flat_init: torch.Tensor,
        pigment_logits_init: torch.Tensor,
        load_init: torch.Tensor,
        wet_init: torch.Tensor,
        spec: StageSpec,
        opaque_mask: torch.Tensor,
    ):
        super().__init__()
        self.spec = spec
        self.register_buffer("opaque_mask", opaque_mask.clone())

        def _inv_sigmoid(val: torch.Tensor, lo: float, hi: float) -> torch.Tensor:
            norm = ((val - lo) / max(hi - lo, 1e-5)).clamp(0.03, 0.97)
            return torch.log(norm / (1.0 - norm))

        self.cx = nn.Parameter(cx_init.clone())
        self.cy = nn.Parameter(cy_init.clone())
        self.angle = nn.Parameter(angle_init.clone())
        self.len_raw = nn.Parameter(_inv_sigmoid(len_init, spec.len_min, spec.len_max))
        self.wid_raw = nn.Parameter(_inv_sigmoid(wid_init, spec.wid_min, spec.wid_max))
        self.bend_raw = nn.Parameter(torch.zeros_like(cx_init))
        self.flat_raw = nn.Parameter(_inv_sigmoid(flat_init, spec.flat_min, spec.flat_max))
        self.pigment_logits = nn.Parameter(pigment_logits_init.clone())
        self.load_raw = nn.Parameter(_inv_sigmoid(load_init, spec.load_min, spec.load_max))
        self.wet_raw = nn.Parameter(_inv_sigmoid(wet_init, spec.wet_min, spec.wet_max))

    def to_stroke_batch(self) -> StrokeBatch:
        s = self.spec
        half_len = s.len_min + (s.len_max - s.len_min) * torch.sigmoid(self.len_raw)
        half_wid = s.wid_min + (s.wid_max - s.wid_min) * torch.sigmoid(self.wid_raw)
        bend = s.bend_max * torch.tanh(self.bend_raw)
        flatness = s.flat_min + (s.flat_max - s.flat_min) * torch.sigmoid(self.flat_raw)
        logits = self.pigment_logits
        if not s.allow_opaque and self.opaque_mask.any():
            logits = logits.masked_fill(self.opaque_mask.view(1, -1), -1e9)
        pigments = F.softmax(logits, dim=-1)
        load = s.load_min + (s.load_max - s.load_min) * torch.sigmoid(self.load_raw)
        wetness = s.wet_min + (s.wet_max - s.wet_min) * torch.sigmoid(self.wet_raw)
        return StrokeBatch(
            cx=self.cx,
            cy=self.cy,
            angle=self.angle,
            half_len=half_len,
            half_wid=half_wid,
            bend=bend,
            flatness=flatness,
            pigments=pigments,
            load=load,
            wetness=wetness,
        )


@torch.no_grad()
def init_stage_strokes(
    base_canvas: torch.Tensor,
    target_rgb: torch.Tensor,
    palette: PigmentPalette,
    spec: StageSpec,
    angle_field: torch.Tensor,
    seed: int = 0,
) -> ParameterizedChiselStage:
    """Seed chisel/round strokes at high-residual hotspots aligned with local architectural contours."""
    device = target_rgb.device
    H, W, _ = target_rgb.shape
    aspect = W / H
    N = spec.num_strokes
    gen = torch.Generator(device="cpu").manual_seed(seed + spec.stage_idx * 997)

    base_lab = srgb_to_lab(base_canvas)
    tgt_lab = srgb_to_lab(target_rgb)
    lab_err = torch.sqrt(((base_lab - tgt_lab) ** 2).sum(dim=-1) + 1e-5)

    if spec.allow_opaque:
        priority = lab_err
    else:
        darken_need = F.relu(base_lab[..., 0] - tgt_lab[..., 0] + 6.0)
        priority = lab_err * (0.20 + 0.80 * darken_need / (darken_need.max() + 1e-4))

    # Stage 0 negative-painting: hold back broad washes from bright highlights
    if spec.stage_idx == 0:
        not_paper = torch.sigmoid((74.0 - tgt_lab[..., 0]) * 0.25)
        priority = priority * not_paper

    priority_cpu = priority.detach().cpu().clone()
    ys_grid, xs_grid = torch.meshgrid(
        torch.linspace(0.0, 1.0, H), torch.linspace(0.0, 1.0, W), indexing="ij"
    )
    inhibit_sigma = max(0.018, spec.wid_max * 1.10)

    centers_uv = []
    centers_yx = []
    for _ in range(N):
        flat = priority_cpu.view(-1)
        k = min(max(8, flat.numel() // 120), flat.numel())
        top_vals, top_idx = torch.topk(flat, k)
        probs = F.softmax(top_vals / (top_vals.std() + 1e-4), dim=0)
        choice = int(torch.multinomial(probs, 1, generator=gen).item())
        idx = int(top_idx[choice].item())
        iy, ix = divmod(idx, W)
        u = (ix + 0.5) / W
        v = (iy + 0.5) / H
        centers_uv.append((u, v))
        centers_yx.append((iy, ix))

        dist2 = ((xs_grid - u) * aspect) ** 2 + (ys_grid - v) ** 2
        suppress = 1.0 - 0.85 * torch.exp(-dist2 / (2.0 * inhibit_sigma * inhibit_sigma))
        priority_cpu *= suppress

    cand_w, cand_K, cand_S = _build_candidate_pigment_grid(palette, allow_opaque=spec.allow_opaque)
    cand_loads = torch.linspace(max(0.08, spec.load_min), min(2.2, spec.load_max), 6, device=device)

    k_blur = 7 if spec.stage_idx == 0 else (5 if spec.stage_idx == 1 else (3 if spec.stage_idx == 2 else 1))
    if k_blur > 1:
        tgt_smooth = F.avg_pool2d(
            target_rgb.permute(2, 0, 1).unsqueeze(0), kernel_size=k_blur, stride=1, padding=k_blur // 2
        ).squeeze(0).permute(1, 2, 0)
        base_smooth = F.avg_pool2d(
            base_canvas.permute(2, 0, 1).unsqueeze(0), kernel_size=k_blur, stride=1, padding=k_blur // 2
        ).squeeze(0).permute(1, 2, 0)
    else:
        tgt_smooth, base_smooth = target_rgb, base_canvas

    cx_list, cy_list, ang_list = [], [], []
    len_list, wid_list, flat_list = [], [], []
    logit_list, load_list, wet_list = [], [], []

    for (u, v), (iy, ix) in zip(centers_uv, centers_yx):
        cx_list.append(u)
        cy_list.append(v)
        ang_list.append(float(angle_field[iy, ix].item()))

        rf = float(torch.rand(1, generator=gen).item())
        len_list.append(spec.len_min + (spec.len_max - spec.len_min) * (0.30 + 0.45 * rf))
        wid_list.append(spec.wid_min + (spec.wid_max - spec.wid_min) * (0.28 + 0.44 * float(torch.rand(1, generator=gen).item())))
        flat_list.append(0.5 * (spec.flat_min + spec.flat_max))
        wet_list.append(0.5 * (spec.wet_min + spec.wet_max))

        b_col = base_smooth[iy, ix].view(1, 1, 3)
        t_col = tgt_smooth[iy, ix].view(1, 1, 3)
        C = cand_K.shape[0]
        L = cand_loads.shape[0]
        pred = km_glaze(
            b_col.expand(C, L, 3),
            cand_K.unsqueeze(1).expand(C, L, 3),
            cand_S.unsqueeze(1).expand(C, L, 3),
            cand_loads.view(1, L, 1).expand(C, L, 1),
        )
        err_cl = ((srgb_to_lab(pred) - srgb_to_lab(t_col)) ** 2).sum(dim=-1)
        best_flat = int(err_cl.argmin().item())
        best_c, best_l = divmod(best_flat, L)

        w_best = cand_w[best_c].clamp_min(0.02)
        logit_list.append(torch.log(w_best) * 1.5)
        # Start fine/detail stages softly so Adam turns UP only helpful strokes (zero random strips!)
        init_ld = float(cand_loads[best_l].item())
        if spec.stage_idx >= 2:
            init_ld = min(init_ld * 0.35, 0.28)
        load_list.append(init_ld)

    return ParameterizedChiselStage(
        cx_init=torch.tensor(cx_list, dtype=torch.float32, device=device),
        cy_init=torch.tensor(cy_list, dtype=torch.float32, device=device),
        angle_init=torch.tensor(ang_list, dtype=torch.float32, device=device),
        len_init=torch.tensor(len_list, dtype=torch.float32, device=device),
        wid_init=torch.tensor(wid_list, dtype=torch.float32, device=device),
        flat_init=torch.tensor(flat_list, dtype=torch.float32, device=device),
        pigment_logits_init=torch.stack(logit_list, dim=0),
        load_init=torch.tensor(load_list, dtype=torch.float32, device=device),
        wet_init=torch.tensor(wet_list, dtype=torch.float32, device=device),
        spec=spec,
        opaque_mask=palette.opaque_mask,
    )


def stroke_batch_to_dicts(strokes: StrokeBatch, stage_idx: int, min_load: float = 0.035) -> list[dict]:
    """Serialize analytical chisel/round StrokeBatch to compact JSON dicts."""
    out = []
    N = strokes.cx.shape[0]
    cx = strokes.cx.detach().cpu().tolist()
    cy = strokes.cy.detach().cpu().tolist()
    ang = strokes.angle.detach().cpu().tolist()
    hl = strokes.half_len.detach().cpu().tolist()
    hw = strokes.half_wid.detach().cpu().tolist()
    bd = strokes.bend.detach().cpu().tolist()
    fl = strokes.flatness.detach().cpu().tolist()
    pig = strokes.pigments.detach().cpu().tolist()
    ld = strokes.load.detach().cpu().tolist()
    wt = strokes.wetness.detach().cpu().tolist()

    for i in range(N):
        if ld[i] < min_load:
            continue
        out.append({
            "cx": round(cx[i], 5),
            "cy": round(cy[i], 5),
            "angle": round(ang[i], 5),
            "hl": round(hl[i], 5),
            "hw": round(hw[i], 5),
            "bend": round(bd[i], 4),
            "flat": round(fl[i], 4),
            "pigments": [round(w, 4) for w in pig[i]],
            "load": round(ld[i], 4),
            "wetness": round(wt[i], 4),
            "stage": stage_idx,
        })
    return out


def dicts_to_stroke_batch(stroke_dicts: list[dict], device: torch.device) -> StrokeBatch:
    return StrokeBatch(
        cx=torch.tensor([s["cx"] for s in stroke_dicts], dtype=torch.float32, device=device),
        cy=torch.tensor([s["cy"] for s in stroke_dicts], dtype=torch.float32, device=device),
        angle=torch.tensor([s["angle"] for s in stroke_dicts], dtype=torch.float32, device=device),
        half_len=torch.tensor([s["hl"] for s in stroke_dicts], dtype=torch.float32, device=device),
        half_wid=torch.tensor([s["hw"] for s in stroke_dicts], dtype=torch.float32, device=device),
        bend=torch.tensor([s["bend"] for s in stroke_dicts], dtype=torch.float32, device=device),
        flatness=torch.tensor([s["flat"] for s in stroke_dicts], dtype=torch.float32, device=device),
        pigments=torch.tensor([s["pigments"] for s in stroke_dicts], dtype=torch.float32, device=device),
        load=torch.tensor([s["load"] for s in stroke_dicts], dtype=torch.float32, device=device),
        wetness=torch.tensor([s["wetness"] for s in stroke_dicts], dtype=torch.float32, device=device),
    )


def save_rgb_png(tensor_hwc: torch.Tensor, path: Path) -> None:
    arr = (tensor_hwc.detach().cpu().clamp(0.0, 1.0).numpy() * 255.0).round().astype(np.uint8)
    Image.fromarray(arr).save(path)


def write_default_painting_js(json_path: Path) -> Path:
    default_js = Path(__file__).resolve().parents[2] / "samples" / "default_painting.js"
    default_js.parent.mkdir(parents=True, exist_ok=True)
    default_js.write_text(
        "window.DEFAULT_AQUARELLE_PAINTING = " + json_path.read_text(encoding="utf-8") + ";\n",
        encoding="utf-8",
    )
    return default_js


@torch.no_grad()
def _prune_harmful_strokes(
    renderer: DifferentiableWatercolorRenderer,
    base_canvas: torch.Tensor,
    target_rgb: torch.Tensor,
    batch: StrokeBatch,
    min_load: float = 0.06,
) -> tuple[StrokeBatch, torch.Tensor]:
    """Keep only strokes that genuinely reduce Lab error (eliminates stray/random strokes!)."""
    tgt_lab = srgb_to_lab(target_rgb)
    cur_canvas = base_canvas
    cur_err = ((srgb_to_lab(cur_canvas) - tgt_lab) ** 2).mean().item()

    keep_indices: list[int] = []
    N = batch.cx.shape[0]
    for i in range(N):
        if float(batch.load[i].item()) < min_load:
            continue
        single = StrokeBatch(*(t[i : i + 1] for t in batch))
        cand_canvas = renderer.render(single, base_canvas=cur_canvas, chunk_size=1)
        cand_err = ((srgb_to_lab(cand_canvas) - tgt_lab) ** 2).mean().item()
        if cand_err < cur_err:
            cur_canvas = cand_canvas
            cur_err = cand_err
            keep_indices.append(i)

    if not keep_indices:
        empty = StrokeBatch(*(t[:0] for t in batch))
        return empty, cur_canvas

    idx_t = torch.tensor(keep_indices, device=batch.cx.device, dtype=torch.long)
    pruned = StrokeBatch(*(t[idx_t] for t in batch))
    return pruned, cur_canvas


def paint_image(
    image_path: Path | str,
    out_prefix: Path | str,
    opt_size: int = 240,
    preview_size: int = 960,
    strokes_per_stage: tuple[int, int, int, int] = (45, 85, 110, 130),
    steps_per_stage: tuple[int, int, int, int] = (80, 90, 95, 100),
    device_str: str = "auto",
    seed: int = 42,
) -> Path:
    """Optimize a 4-stage chisel/round watercolor painting and save strokes JSON + previews."""
    t0 = time.perf_counter()
    device = select_device(device_str)
    print(f"[aquarelle] Device: {device} | Input: {image_path}")

    palette = PigmentPalette(device=device)
    target_cpu, H, W = load_target_image(image_path, max_dim=opt_size)
    target = target_cpu.to(device)
    aspect = W / H

    renderer = DifferentiableWatercolorRenderer(palette, H, W, device=device)
    edge_map = compute_edge_saliency(target)
    angle_field = _compute_tangent_angle_field(target)

    stages = [
        StageSpec(
            name="Atmospheric Underpainting",
            stage_idx=0,
            num_strokes=strokes_per_stage[0],
            steps=steps_per_stage[0],
            len_min=0.09, len_max=0.45,
            wid_min=0.05, wid_max=0.18,
            flat_min=0.15, flat_max=0.58,
            bend_max=0.18,
            wet_min=0.70, wet_max=0.94,
            load_min=0.0, load_max=1.35,
            lr=0.032,
            allow_opaque=False,
        ),
        StageSpec(
            name="Architectural Planes & Silhouettes",
            stage_idx=1,
            num_strokes=strokes_per_stage[1],
            steps=steps_per_stage[1],
            len_min=0.035, len_max=0.30,
            wid_min=0.014, wid_max=0.075,
            flat_min=0.25, flat_max=0.65,
            bend_max=0.12,
            wet_min=0.42, wet_max=0.78,
            load_min=0.0, load_max=2.40,
            lr=0.026,
            allow_opaque=False,
        ),
        StageSpec(
            name="Facades & Translucent Highlights",
            stage_idx=2,
            num_strokes=strokes_per_stage[2],
            steps=steps_per_stage[2],
            len_min=0.015, len_max=0.16,
            wid_min=0.005, wid_max=0.024,
            flat_min=0.20, flat_max=0.60,
            bend_max=0.10,
            wet_min=0.18, wet_max=0.52,
            load_min=0.0, load_max=1.05,
            lr=0.022,
            allow_opaque=True,
        ),
        StageSpec(
            name="Dry-Brush Linework & Glints",
            stage_idx=3,
            num_strokes=strokes_per_stage[3],
            steps=steps_per_stage[3],
            len_min=0.008, len_max=0.09,
            wid_min=0.0022, wid_max=0.0085,
            flat_min=0.15, flat_max=0.55,
            bend_max=0.08,
            wet_min=0.05, wet_max=0.30,
            load_min=0.0, load_max=1.10,
            lr=0.018,
            allow_opaque=True,
        ),
    ]

    base_canvas = renderer.blank_canvas()
    all_stroke_dicts: list[dict] = []

    for spec in stages:
        if spec.num_strokes <= 0:
            continue
        stage_t0 = time.perf_counter()
        module = init_stage_strokes(base_canvas, target, palette, spec, angle_field, seed=seed)
        optimizer = torch.optim.Adam(module.parameters(), lr=spec.lr)
        scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=spec.steps, eta_min=spec.lr * 0.15)

        best_loss = float("inf")
        best_batch: StrokeBatch | None = None
        loss_stage = min(2, spec.stage_idx)

        for step in range(spec.steps):
            optimizer.zero_grad()
            batch = module.to_stroke_batch()
            rendered = renderer.render(batch, base_canvas=base_canvas, chunk_size=16)

            img_losses = watercolor_image_loss(rendered, target, edge_weight_map=edge_map, stage=loss_stage)
            reg_loss = stroke_regularization_loss(
                batch, min_length=spec.len_min * 1.5, max_length=spec.len_max * 2.2, aspect=aspect
            )
            loss = img_losses["total"] + 0.12 * reg_loss
            loss.backward()
            torch.nn.utils.clip_grad_norm_(module.parameters(), 2.0)
            optimizer.step()
            scheduler.step()

            loss_val = float(loss.item())
            if loss_val < best_loss:
                best_loss = loss_val
                best_batch = StrokeBatch(*(t.detach().clone() for t in batch))

            if (step + 1) % max(1, spec.steps // 3) == 0 or step == spec.steps - 1:
                print(
                    f"  [Stage {spec.stage_idx}: {spec.name}] "
                    f"step {step + 1:3d}/{spec.steps} | "
                    f"total={loss_val:.4f} lab={img_losses['lab'].item():.4f} "
                    f"grad={img_losses['grad'].item():.4f}"
                )

        assert best_batch is not None
        # Greedy rollback: only keep strokes that actually improve the painting!
        kept_batch, base_canvas = _prune_harmful_strokes(
            renderer, base_canvas, target, best_batch, min_load=0.06
        )
        stage_dicts = stroke_batch_to_dicts(kept_batch, stage_idx=spec.stage_idx, min_load=0.06)
        all_stroke_dicts.extend(stage_dicts)
        print(
            f"  -> Stage {spec.stage_idx} kept {len(stage_dicts)}/{spec.num_strokes} strokes "
            f"(pruned {spec.num_strokes - len(stage_dicts)} unhelpful) in {time.perf_counter() - stage_t0:.1f}s"
        )

    out_prefix_path = Path(out_prefix)
    out_prefix_path.parent.mkdir(parents=True, exist_ok=True)
    json_path = out_prefix_path.with_suffix(".strokes.json")

    payload = {
        "version": 2,
        "brush_model": "chisel_sdf",
        "title": Path(image_path).stem.replace("_", " ").replace("-", " ").title(),
        "aspect": round(aspect, 5),
        "paper": palette.raw["paper"],
        "pigment_ids": palette.ids,
        "stroke_count": len(all_stroke_dicts),
        "strokes": all_stroke_dicts,
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, separators=(",", ":"))

    prev_w = preview_size if aspect >= 1.0 else int(round(preview_size * aspect))
    prev_h = int(round(preview_size / aspect)) if aspect >= 1.0 else preview_size
    with torch.no_grad():
        hi_renderer = DifferentiableWatercolorRenderer(palette, prev_h, prev_w, device=device)
        full_batch = dicts_to_stroke_batch(all_stroke_dicts, device=device)
        hi_render = hi_renderer.render(full_batch, chunk_size=8)

    preview_path = out_prefix_path.with_suffix(".preview.png")
    save_rgb_png(hi_render, preview_path)

    orig_img = Image.open(image_path).convert("RGB").resize((prev_w, prev_h), Image.Resampling.LANCZOS)
    wc_img = Image.open(preview_path).convert("RGB")
    comp = Image.new("RGB", (prev_w * 2 + 12, prev_h), (245, 240, 232))
    comp.paste(orig_img, (0, 0))
    comp.paste(wc_img, (prev_w + 12, 0))
    compare_path = out_prefix_path.with_suffix(".compare.png")
    comp.save(compare_path)

    elapsed = time.perf_counter() - t0
    print(f"[aquarelle] Done in {elapsed:.1f}s -> {json_path} ({len(all_stroke_dicts)} strokes)")
    print(f"[aquarelle] Preview: {preview_path} | Compare: {compare_path}")
    return json_path


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Convert a photo into Kubelka-Munk chisel/round watercolor strokes."
    )
    parser.add_argument("image", type=Path, help="Input photo path (jpg/png/webp)")
    parser.add_argument("--out", type=Path, default=None, help="Output prefix")
    parser.add_argument("--size", type=int, default=240, help="Optimization long-edge resolution")
    parser.add_argument("--preview-size", type=int, default=960, help="Preview PNG long-edge resolution")
    parser.add_argument(
        "--strokes",
        type=int,
        nargs=4,
        default=[45, 85, 110, 130],
        metavar=("WASH", "PLANES", "FACADES", "DETAIL"),
        help="Stroke budget per stage (default: 45 85 110 130 = 370 total)",
    )
    parser.add_argument(
        "--steps",
        type=int,
        nargs=4,
        default=[80, 90, 95, 100],
        metavar=("S0", "S1", "S2", "S3"),
        help="Adam steps per stage",
    )
    parser.add_argument("--device", type=str, default="auto", choices=["auto", "mps", "cuda", "cpu"])
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--set-default", action="store_true", help="Update samples/default_painting.js")
    args = parser.parse_args()

    out_prefix = args.out if args.out is not None else args.image.with_suffix("")
    json_path = paint_image(
        image_path=args.image,
        out_prefix=out_prefix,
        opt_size=args.size,
        preview_size=args.preview_size,
        strokes_per_stage=tuple(args.strokes),
        steps_per_stage=tuple(args.steps),
        device_str=args.device,
        seed=args.seed,
    )
    if args.set_default:
        js_path = write_default_painting_js(json_path)
        print(f"[aquarelle] Updated browser default -> {js_path}")


if __name__ == "__main__":
    main()
