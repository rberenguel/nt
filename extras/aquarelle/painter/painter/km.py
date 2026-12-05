"""Two-constant Kubelka-Munk optical pigment mixing and glazing in PyTorch.

Implements Curtis et al. (SIGGRAPH 1997) "Computer-Generated Watercolor":
  - Closed-form (K, S) inversion from reflectance over white (Rw) and black (Rb)
  - Numerically overflow-proof tanh/sech layer reflectance R1 and transmittance T1
  - Exact optical glazing compositing over arbitrary substrate reflectance R0
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import torch

DEFAULT_PIGMENTS_PATH = Path(__file__).resolve().parents[2] / "pigments.json"


def invert_km_from_rw_rb(
    rw: torch.Tensor, rb: torch.Tensor, eps: float = 1e-5
) -> tuple[torch.Tensor, torch.Tensor]:
    """Compute physical Kubelka-Munk absorption K and scattering S from (Rw, Rb).

    Valid for 0 < rb < rw < 1 (physical translucent/semi-opaque pigment at unit thickness).
    """
    rw = rw.clamp(eps + 1e-4, 1.0 - eps)
    rb = torch.minimum(rb.clamp(eps, 1.0 - 2 * eps), rw - eps)

    a = 0.5 * (rw + 1.0 + (1.0 - rw) / rb)
    b = torch.sqrt((a * a - 1.0).clamp_min(eps))
    u = ((1.0 / rb) - a) / b
    u = u.clamp_min(1.0 + eps)
    # arcoth(u) = 0.5 * ln((u + 1) / (u - 1))
    s = 0.5 * torch.log((u + 1.0) / (u - 1.0)) / b
    k = s * (a - 1.0)
    return k, s


class PigmentPalette:
    """Loaded physical watercolor palette with precomputed Kubelka-Munk (K, S) spectra."""

    def __init__(self, path: Path | str | None = None, device: torch.device | str = "cpu"):
        self.path = Path(path) if path is not None else DEFAULT_PIGMENTS_PATH
        with open(self.path, "r", encoding="utf-8") as f:
            self.raw: dict[str, Any] = json.load(f)

        self.device = torch.device(device)
        self.paper_rgb = torch.tensor(
            self.raw["paper"]["reflectance"], dtype=torch.float32, device=self.device
        )
        self.names = [p["name"] for p in self.raw["pigments"]]
        self.ids = [p["id"] for p in self.raw["pigments"]]
        self.num_pigments = len(self.raw["pigments"])

        rw = torch.tensor(
            [p["rw"] for p in self.raw["pigments"]], dtype=torch.float32, device=self.device
        )
        rb = torch.tensor(
            [p["rb"] for p in self.raw["pigments"]], dtype=torch.float32, device=self.device
        )
        self.K, self.S = invert_km_from_rw_rb(rw, rb)  # [P, 3]
        self.granulation = torch.tensor(
            [p.get("granulation", 0.3) for p in self.raw["pigments"]],
            dtype=torch.float32,
            device=self.device,
        )  # [P]
        self.opaque_mask = torch.tensor(
            [bool(p.get("opaque", False)) for p in self.raw["pigments"]],
            dtype=torch.bool,
            device=self.device,
        )  # [P]

    def to(self, device: torch.device | str) -> "PigmentPalette":
        self.device = torch.device(device)
        self.paper_rgb = self.paper_rgb.to(self.device)
        self.K = self.K.to(self.device)
        self.S = self.S.to(self.device)
        self.granulation = self.granulation.to(self.device)
        self.opaque_mask = self.opaque_mask.to(self.device)
        return self

    def mix(self, weights: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        """Mix pigments linearly in (K, S) space according to non-negative weights [..., P].

        Returns:
            K: [..., 3] absorption spectrum
            S: [..., 3] scattering spectrum
            gran: [...] granulation strength
        """
        K = torch.matmul(weights, self.K)
        S = torch.matmul(weights, self.S)
        gran = torch.matmul(weights, self.granulation)
        return K, S, gran


def km_glaze(
    base_reflectance: torch.Tensor,
    K: torch.Tensor,
    S: torch.Tensor,
    thickness: torch.Tensor,
    eps: float = 1e-5,
) -> torch.Tensor:
    """Composite a translucent pigment glaze optically over a substrate reflectance.

    Uses the overflow-proof tanh / sech formulation of Kubelka-Munk:
        a = 1 + K / S
        b = sqrt(a^2 - 1)
        bsx = b * S * thickness
        R1 = tanh(bsx) / (a * tanh(bsx) + b)
        T1 = b * sech(bsx) / (a * tanh(bsx) + b)
        R_out = R1 + (T1^2 * R0) / (1 - R1 * R0)

    Args:
        base_reflectance: [..., 3] reflectance in [0, 1]
        K: [..., 3] absorption coefficient (broadcastable to base_reflectance)
        S: [..., 3] scattering coefficient (broadcastable to base_reflectance)
        thickness: [..., 1] non-negative pigment film thickness (x >= 0)
    """
    S_safe = S.clamp_min(eps)
    K_safe = K.clamp_min(eps)
    a = 1.0 + K_safe / S_safe
    b = torch.sqrt((a * a - 1.0).clamp_min(eps))

    bsx = (b * S_safe * thickness.clamp_min(0.0)).clamp_max(25.0)
    th = torch.tanh(bsx)
    # sech(x) = 1 / cosh(x) = 2 * exp(-x) / (1 + exp(-2x)), strictly overflow-free
    e_neg = torch.exp(-bsx)
    sech = (2.0 * e_neg) / (1.0 + e_neg * e_neg)

    denom = (a * th + b).clamp_min(eps)
    R1 = th / denom
    T1 = (b * sech) / denom

    out = R1 + (T1 * T1 * base_reflectance) / (1.0 - R1 * base_reflectance).clamp_min(eps)
    return out.clamp(0.0, 1.0)


def km_glaze_from_ks_thick(
    base_reflectance: torch.Tensor,
    K_thick: torch.Tensor,
    S_thick: torch.Tensor,
    eps: float = 1e-5,
) -> torch.Tensor:
    """Variant taking pre-multiplied (K * x, S * x) directly — matches WebGL2 wet FBO."""
    # Note: a = 1 + (Kx)/(Sx) = 1 + K/S, and b*S*x = b * (Sx)
    Sx = S_thick.clamp_min(eps)
    Kx = K_thick.clamp_min(eps)
    # Zero out smoothly when total pigment density is negligible
    density = (K_thick + S_thick).sum(dim=-1, keepdim=True)
    active = (density > 1e-6).to(base_reflectance.dtype)

    a = 1.0 + Kx / Sx
    b = torch.sqrt((a * a - 1.0).clamp_min(eps))
    bsx = (b * Sx).clamp_max(25.0)
    th = torch.tanh(bsx)
    e_neg = torch.exp(-bsx)
    sech = (2.0 * e_neg) / (1.0 + e_neg * e_neg)

    denom = (a * th + b).clamp_min(eps)
    R1 = th / denom
    T1 = (b * sech) / denom

    out = R1 + (T1 * T1 * base_reflectance) / (1.0 - R1 * base_reflectance).clamp_min(eps)
    return torch.lerp(base_reflectance, out.clamp(0.0, 1.0), active)
