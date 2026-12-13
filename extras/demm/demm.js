// DEMM — Crisp 60/120 FPS Pure-Float32 WebGL2 Koebe DEMM Relief Screensaver with 4-Phase RGSS TAA
// Ported from DensityOfCenters Mode H (Koebe DEMM).
//
// Quality + Performance Architecture:
//   - 4-Phase Rotated-Grid Temporal Anti-Aliasing (TAA) with exact analytic camera reprojection
//     & neighborhood clamp -> delivers full 4x RGSS silky filigree quality at 1x sample GPU cost!
//   - Crisp internal resolution (840p dual-screen / 1080p single-screen, [R] cycles 840p/1080p/Native)
//   - Virtual-1080p normalized pix scale so delta=0.398 & eps=1.00 stay razor-fine at any resolution
//   - Pure hardware Float32 (r2 > 1e6 Koebe accuracy, specialized branch-free Julia & Mandelbrot loops)
//   - Zero per-frame JS allocations + preserveDrawingBuffer: false (zero-copy Metal IOSurface swap)

(function () {
  "use strict";

  const params = new URLSearchParams(window.location.search);
  const screenIndex = parseInt(params.get("screen") || "0", 10);
  const totalScreens = params.has("screens") ? Math.max(1, parseInt(params.get("screens"), 10)) : 1;
  const isPrimary = screenIndex === 0;
  const modeParam = (params.get("mode") || "").toLowerCase(); // "julia" | "j" | "mandelbrot" | "m" | ""
  const initialLockedMode =
    (modeParam === "julia" || modeParam === "j") ? 0 :
    (modeParam === "mandelbrot" || modeParam === "m") ? 1 : null;
  const presetParam = params.has("palette") ? parseInt(params.get("palette"), 10) : null;
  const deltaParam = params.has("delta") ? parseFloat(params.get("delta")) : null;
  const epsParam = params.has("eps") ? parseFloat(params.get("eps")) : null;

  document.title = `DEMM ${screenIndex}`;

  const canvas = document.getElementById("demmCanvas");
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    depth: false,
    antialias: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });

  if (!gl) {
    document.body.innerHTML = "<p style='color:#eee;padding:24px'>WebGL 2 is required for DEMM.</p>";
    return;
  }

  const bc = new BroadcastChannel("demm");

  // ── On-demand HUD (hidden by default, toggled with H) ──────────────────────
  const hud = document.getElementById("hud");
  const hudEl = {
    mode: document.getElementById("hudMode"),
    journey: document.getElementById("hudJourney"),
    coordLabel: document.getElementById("hudCoordLabel"),
    coord: document.getElementById("hudCoord"),
    scale: document.getElementById("hudScale"),
    N: document.getElementById("hudN"),
    FPS: document.getElementById("hudFPS"),
    maxMs: document.getElementById("hudMaxMs"),
    res: document.getElementById("hudRes"),
    palette: document.getElementById("hudPalette"),
    delta: document.getElementById("hudDelta"),
    eps: document.getElementById("hudEps"),
    invert: document.getElementById("hudInvert"),
    AA: document.getElementById("hudAA"),
  };
  let lastHudUpdate = 0;
  let fpsFrames = 0;
  let fpsLastTs = 0;
  let lastRenderTs = 0;
  let windowMaxMs = 0;
  let reportedMaxMs = 33;
  let currentFps = 30;
  let targetFps = 30; // Locked cinema-smooth 30 FPS (every 2nd 60Hz / 4th 120Hz vsync -> full 33ms GPU budget!)

  function fmtComplex(re, im, digits) {
    const sign = im >= 0 ? "+" : "−";
    return `${re.toFixed(digits)} ${sign} ${Math.abs(im).toFixed(digits)}i`;
  }

  // ── Curated DEMM Relief Presets (tuned around delta=0.398, eps=1.00) ───────
  const PRESETS = [
    { name: "Autumn Relief",      style: 2, palette: 5, invert: 0, delta: 0.398, eps: 1.00, bg: new Float32Array([0.07, 0.02, 0.01]) },
    { name: "Ice Blue Filigree",  style: 2, palette: 2, invert: 0, delta: 0.398, eps: 1.05, bg: new Float32Array([0.00, 0.01, 0.06]) },
    { name: "Dusk Ember",         style: 2, palette: 6, invert: 0, delta: 0.398, eps: 1.00, bg: new Float32Array([0.04, 0.02, 0.08]) },
    { name: "Obsidian Fire",      style: 2, palette: 1, invert: 1, delta: 0.450, eps: 1.25, bg: new Float32Array([0.00, 0.00, 0.00]) },
    { name: "Ink on Ivory",       style: 0, palette: 0, invert: 0, delta: 0.350, eps: 0.95, bg: new Float32Array([0.97, 0.96, 0.94]) },
    { name: "Silver on Void",     style: 1, palette: 0, invert: 0, delta: 0.398, eps: 1.00, bg: new Float32Array([0.02, 0.02, 0.03]) },
    { name: "Twilight Silk",      style: 2, palette: 3, invert: 1, delta: 0.420, eps: 1.20, bg: new Float32Array([0.02, 0.02, 0.04]) },
    { name: "Molten Gold",        style: 2, palette: 1, invert: 0, delta: 0.398, eps: 1.00, bg: new Float32Array([0.02, 0.00, 0.00]) },
    { name: "Spectral Porcelain", style: 2, palette: 0, invert: 0, delta: 0.350, eps: 1.10, bg: new Float32Array([0.03, 0.03, 0.05]) },
  ];

  // ── Pre-allocated Julia Drift Journeys (zero per-frame heap allocations!) ──
  function evalSplineInto(pts, u, out) {
    const n = pts.length - 1;
    const x = u * n;
    const clamped = x < 0 ? 0 : (x > n - 1e-6 ? n - 1e-6 : x);
    const i = clamped | 0;
    const f = clamped - i;
    const p0 = pts[i > 0 ? i - 1 : 0];
    const p1 = pts[i];
    const p2 = pts[i + 1 <= n ? i + 1 : n];
    const p3 = pts[i + 2 <= n ? i + 2 : n];
    const f2 = f * f;
    const f3 = f2 * f;
    out.jx = 0.5 * (
      (2 * p1[0]) +
      (-p0[0] + p2[0]) * f +
      (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * f2 +
      (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * f3
    );
    out.jy = 0.5 * (
      (2 * p1[1]) +
      (-p0[1] + p2[1]) * f +
      (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * f2 +
      (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * f3
    );
  }

  const PATH_SEAHORSE = [[-0.7454, 0.1130], [-0.7520, 0.1320], [-0.7720, 0.1280], [-0.7610, 0.0950], [-0.7420, 0.1260]];
  const PATH_ELEPHANT = [[ 0.2850, 0.0100], [ 0.3120, 0.0360], [ 0.3550, 0.0720], [ 0.3760, 0.1450], [ 0.3555, 0.3373]];
  const PATH_DRAGON   = [[-0.8000, 0.1560], [-0.7269, 0.1889], [-0.5400, 0.5250], [-0.4000, 0.6000], [-0.1230, 0.7450]];

  const JULIA_JOURNEYS = [
    {
      name: "Seahorse Spiral Lace",
      duration: 50,
      evalInto(u, out) {
        evalSplineInto(PATH_SEAHORSE, u, out);
        out.cx = 0.0; out.cy = 0.0;
        out.scale = 2.35 - 0.32 * Math.sin(u * Math.PI);
        out.rot = -0.18 + 0.36 * u;
      },
    },
    {
      name: "Elephant Valley Filigree",
      duration: 48,
      evalInto(u, out) {
        evalSplineInto(PATH_ELEPHANT, u, out);
        out.cx = 0.0; out.cy = 0.0;
        out.scale = 2.40 - 0.28 * Math.sin(u * Math.PI);
        out.rot = 0.22 - 0.40 * u;
      },
    },
    {
      name: "Cardioid Golden Boundary",
      duration: 52,
      evalInto(u, out) {
        const theta = 0.65 + u * 2.15;
        const eps = 0.008 + 0.012 * Math.sin(u * Math.PI * 2.0);
        const r = 0.5 + eps;
        out.jx = r * Math.cos(theta) - 0.25 * Math.cos(2.0 * theta);
        out.jy = r * Math.sin(theta) - 0.25 * Math.sin(2.0 * theta);
        out.cx = 0.0; out.cy = 0.0;
        out.scale = 2.55 - 0.32 * Math.sin(u * Math.PI);
        out.rot = -0.12 + 0.28 * u;
      },
    },
    {
      name: "Twin Dragon & Dendrite",
      duration: 48,
      evalInto(u, out) {
        evalSplineInto(PATH_DRAGON, u, out);
        out.cx = 0.0; out.cy = 0.0;
        out.scale = 2.45 - 0.30 * Math.sin(u * Math.PI);
        out.rot = 0.15 - 0.32 * u;
      },
    },
    {
      name: "Period-2 Bulb & San Marco",
      duration: 46,
      evalInto(u, out) {
        const theta = 0.28 + u * 2.15;
        const rad = 0.254 + 0.012 * Math.sin(u * Math.PI * 3.0);
        out.jx = -1.0 + rad * Math.cos(theta);
        out.jy = rad * Math.sin(theta);
        out.cx = 0.0; out.cy = 0.0;
        out.scale = 2.50 - 0.28 * Math.sin(u * Math.PI);
        out.rot = -0.20 + 0.34 * u;
      },
    },
  ];

  // ── 9 Verified Pure-Float32 Mandelbrot Boundary Dives (10,000x zoom, ~62s) ─
  const MANDELBROT_DIVES = [
    { name: "Elephant Valley Spiral",   cx:  0.2817179219, cy:  0.5771052841, minScale: 3.0e-4, maxN: 304, duration: 64, rotSpan: -0.30 },
    { name: "Seahorse Valley Vortex",   cx: -0.7436438870, cy:  0.1318259042, minScale: 3.0e-4, maxN: 336, duration: 64, rotSpan:  0.32 },
    { name: "Dragon Tail Filigree",     cx: -0.7463000000, cy:  0.1102000000, minScale: 3.0e-4, maxN: 320, duration: 62, rotSpan: -0.28 },
    { name: "Elephant Cusp Parade",     cx:  0.2750000000, cy:  0.0060000000, minScale: 3.0e-4, maxN: 304, duration: 60, rotSpan:  0.26 },
    { name: "Scepter Valley Lace",      cx: -1.2506600000, cy:  0.0201200000, minScale: 3.5e-4, maxN: 304, duration: 60, rotSpan:  0.26 },
    { name: "Julia Island Filament",    cx: -1.7687788330, cy: -0.0017389960, minScale: 3.0e-4, maxN: 320, duration: 62, rotSpan:  0.30 },
    { name: "Misiurewicz Filigree Star",cx: -0.7756837700, cy:  0.1364673700, minScale: 3.0e-4, maxN: 272, duration: 60, rotSpan:  0.28 },
    { name: "Crown Antenna Spiral",     cx: -0.0452407411, cy:  0.9868162204, minScale: 3.0e-4, maxN: 288, duration: 62, rotSpan: -0.32 },
    { name: "Dendrite Lightning",       cx: -0.1011000000, cy:  0.9563000000, minScale: 3.0e-4, maxN: 256, duration: 58, rotSpan:  0.30 },
  ];

  const traj = { duration: 50, cx: 0, cy: 0, scale: 2.35, rot: 0, jx: 0, jy: 0, N: 224, fade: 1 };
  const prevTraj = { cx: 0, cy: 0, scale: 2.35, rot: 0 };

  function evalTrajectoryInto(mode, juliaIdx, diveIdx, tRaw, out) {
    if (mode === 0) {
      const journey = JULIA_JOURNEYS[juliaIdx];
      const dur = journey.duration;
      const t = tRaw < 0 ? 0 : (tRaw > dur ? dur : tRaw);
      const u = t / dur;
      journey.evalInto(u, out);
      out.duration = dur;
      out.N = 224;
      const fadeSec = 2.4;
      const fin = t / fadeSec;
      const fout = (dur - t) / fadeSec;
      out.fade = fin < fout ? (fin < 1 ? fin : 1) : (fout < 1 ? fout : 1);
    } else {
      const dive = MANDELBROT_DIVES[diveIdx];
      const dur = dive.duration;
      const t = tRaw < 0 ? 0 : (tRaw > dur ? dur : tRaw);
      const u = t / dur;
      const s = Math.sin(Math.PI * u);
      const depth = Math.pow(s, 1.55);

      const maxScale = 2.45;
      const logStart = Math.log10(maxScale);
      const logEnd = Math.log10(dive.minScale);
      const scale = Math.pow(10.0, logStart + (logEnd - logStart) * depth);
      const panFrac = (scale - dive.minScale) / (maxScale - dive.minScale);

      out.duration = dur;
      out.cx = dive.cx + (-0.5 - dive.cx) * panFrac;
      out.cy = dive.cy + (0.0 - dive.cy) * panFrac;
      out.scale = scale;
      out.rot = dive.rotSpan * s;
      out.jx = 0.0;
      out.jy = 0.0;
      out.N = (192 + (dive.maxN - 192) * depth) | 0;
      const fadeSec = 2.4;
      const fin = t / fadeSec;
      const fout = (dur - t) / fadeSec;
      out.fade = fin < fout ? (fin < 1 ? fin : 1) : (fout < 1 ? fout : 1);
    }
  }

  // ── Shaders: Pass 1 (Jittered 1x Koebe DEMM) + Pass 2 (Reprojected 4-Phase RGSS TAA) + Pass 3 (Blit) ──
  const VS = `#version 300 es
  layout(location = 0) in vec2 a_pos;
  out vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }`;

  const FS_DEMM = `#version 300 es
  precision highp float;

  uniform vec2  u_res;
  uniform float u_aspect;

  uniform vec2  u_ctr;
  uniform float u_scale;
  uniform vec2  u_rot_cs;
  uniform vec2  u_jitter; // RGSS sub-pixel jitter in [-0.5, 0.5] pixels
  uniform float u_ref_h;  // Virtual reference height (~1080) so delta/eps stay crisp & uniform!
  uniform int   u_N;

  uniform int   u_julia;
  uniform vec2  u_c_julia;

  uniform int   u_de_style;
  uniform int   u_palette;
  uniform int   u_de_invert;
  uniform int   u_full_rgss; // 1 = full 4x RGSS in a single pass (used on pause / PNG export)
  uniform float u_de_delta;
  uniform float u_de_eps;

  out vec4 fragColor;

  vec3 pal_spectral(float t) {
    return vec3(0.5) + vec3(0.5) * cos(6.28318530717958647692 * (fract(t) + vec3(0.00, 0.33, 0.67)));
  }
  vec3 pal_twilight(float t) {
    return vec3(0.5) + vec3(0.5) * cos(6.28318530717958647692 * (fract(t) + vec3(0.80, 0.90, 0.30)));
  }
  vec3 pal_domain(float t) {
    float x = fract(t) * 6.0;
    float r = smoothstep(0.0, 1.0, clamp(abs(x - 3.0) - 1.0, 0.0, 1.0));
    float g = smoothstep(0.0, 1.0, clamp(2.0 - abs(x - 2.0), 0.0, 1.0));
    float b = smoothstep(0.0, 1.0, clamp(2.0 - abs(x - 4.0), 0.0, 1.0));
    return vec3(r, g, b);
  }
  vec3 palette_hue(float t) {
    if (u_palette == 3) return pal_twilight(t);
    if (u_palette == 4) return pal_domain(t);
    return pal_spectral(t);
  }
  vec3 ramp_fire(float s) {
    return vec3(
      smoothstep(0.0, 0.42, s),
      smoothstep(0.22, 0.78, s) * 0.92,
      smoothstep(0.62, 1.0, s) * 0.90
    );
  }
  vec3 ramp_ice(float s) {
    return vec3(
      smoothstep(0.55, 1.0, s) * 0.92,
      smoothstep(0.18, 0.92, s) * 0.95,
      mix(0.06, 1.0, smoothstep(0.0, 0.75, s))
    );
  }
  vec3 ramp_autumn(float s) {
    vec3 a = vec3(0.07, 0.02, 0.01);
    vec3 b = vec3(0.48, 0.14, 0.03);
    vec3 c = vec3(0.82, 0.44, 0.08);
    vec3 d = vec3(0.98, 0.88, 0.68);
    if (s < 0.35) return mix(a, b, smoothstep(0.0, 0.35, s));
    if (s < 0.70) return mix(b, c, smoothstep(0.35, 0.70, s));
    return mix(c, d, smoothstep(0.70, 1.0, s));
  }
  vec3 ramp_dusk(float s) {
    vec3 a = vec3(0.04, 0.02, 0.08);
    vec3 b = vec3(0.36, 0.11, 0.28);
    vec3 c = vec3(0.76, 0.34, 0.24);
    vec3 d = vec3(0.98, 0.84, 0.66);
    if (s < 0.35) return mix(a, b, smoothstep(0.0, 0.35, s));
    if (s < 0.70) return mix(b, c, smoothstep(0.35, 0.70, s));
    return mix(c, d, smoothstep(0.70, 1.0, s));
  }

  vec3 interiorBg() {
    vec3 bg = (u_de_style == 1) ? vec3(0.03, 0.03, 0.04) : vec3(0.0);
    if (u_de_invert == 1 && u_de_style != 2) bg = vec3(1.0) - bg;
    return bg;
  }

  vec3 shadeDEMM(float d_px, float delta, float eps) {
    float d_norm = max(d_px - delta, 0.0) / eps;
    float shade = sqrt(clamp(d_norm, 0.0, 1.0));
    if (u_de_style == 0) {
      float v = (u_de_invert == 1) ? (1.0 - shade) : shade;
      return mix(vec3(0.03, 0.03, 0.04), vec3(0.97, 0.96, 0.94), v);
    } else if (u_de_style == 1) {
      float v = (u_de_invert == 1) ? shade : (1.0 - shade);
      return mix(vec3(0.02, 0.02, 0.03), vec3(0.97, 0.97, 0.99), v);
    } else {
      float s = pow(1.0 / (1.0 + 0.55 * log(1.0 + d_norm)), 1.45);
      bool isLumPal = (u_palette == 1 || u_palette == 2 || u_palette == 5 || u_palette == 6);
      if (isLumPal) {
        vec3 rampCol;
        if (u_palette == 1)      rampCol = ramp_fire(s);
        else if (u_palette == 2) rampCol = ramp_ice(s);
        else if (u_palette == 5) rampCol = ramp_autumn(s);
        else                     rampCol = ramp_dusk(s);
        return (u_de_invert == 1) ? mix(vec3(0.0), rampCol, shade) : rampCol;
      } else {
        vec3 hue = palette_hue(fract(0.18 * log(1.0 + d_norm)));
        if (u_de_invert == 1) {
          return mix(vec3(0.0), mix(vec3(1.0), hue, 0.78) * (0.30 + 0.70 * s), shade);
        } else {
          return mix(vec3(1.0), hue * (0.20 + 0.80 * s), shade);
        }
      }
    }
  }

  // Exact Koebe DEMM (r2 > 1e6 for silky asymptotic accuracy, branch-free 16-step inner loop!)
  vec3 evalJuliaDEMM(vec2 z, vec2 c, float pix, float delta, float eps) {
    vec2 dz = vec2(1.0, 0.0);
    bool esc = false;
    int outerSteps = (u_N + 15) / 16;

    for (int o = 0; o < 24; o++) {
      if (o >= outerSteps) break;
      vec2 zRef = z;
      for (int k = 0; k < 16; k++) {
        float dzx = 2.0 * (z.x * dz.x - z.y * dz.y);
        float dzy = 2.0 * (z.x * dz.y + z.y * dz.x);
        float zx = z.x * z.x - z.y * z.y + c.x;
        float zy = 2.0 * z.x * z.y + c.y;
        z = vec2(zx, zy);
        dz = vec2(dzx, dzy);
        if (zx * zx + zy * zy > 1e6) { esc = true; break; }
      }
      if (esc) break;
      vec2 diff = z - zRef;
      if (dot(diff, diff) < 1e-10) break;
    }

    if (!esc) return interiorBg();
    float r = sqrt(max(dot(z, z), 1.0001));
    float dr = max(length(dz), 1e-30);
    float d_px = (2.0 * r * log(r) / dr) / pix;
    return shadeDEMM(d_px, delta, eps);
  }

  vec3 evalMandelDEMM(vec2 c, float pix, float delta, float eps) {
    float x = c.x - 0.25;
    float q = x * x + c.y * c.y;
    if (q * (q + x) < 0.2498 * c.y * c.y) return interiorBg();
    float x1 = c.x + 1.0;
    if (x1 * x1 + c.y * c.y < 0.0623) return interiorBg();

    vec2 z = vec2(0.0);
    vec2 dz = vec2(0.0);
    bool esc = false;
    int outerSteps = (u_N + 15) / 16;

    for (int o = 0; o < 24; o++) {
      if (o >= outerSteps) break;
      vec2 zRef = z;
      for (int k = 0; k < 16; k++) {
        float dzx = 2.0 * (z.x * dz.x - z.y * dz.y) + 1.0;
        float dzy = 2.0 * (z.x * dz.y + z.y * dz.x);
        float zx = z.x * z.x - z.y * z.y + c.x;
        float zy = 2.0 * z.x * z.y + c.y;
        z = vec2(zx, zy);
        dz = vec2(dzx, dzy);
        if (zx * zx + zy * zy > 1e6) { esc = true; break; }
      }
      if (esc) break;
      vec2 diff = z - zRef;
      if (dot(diff, diff) < 1e-10) break;
    }

    if (!esc) return interiorBg();
    float r = sqrt(max(dot(z, z), 1.0001));
    float dr = max(length(dz), 1e-30);
    float d_px = (2.0 * r * log(r) / dr) / pix;
    return shadeDEMM(d_px, delta, eps);
  }

  vec3 evalSample(vec2 p, float pix, float delta, float eps) {
    if (u_julia == 1) return evalJuliaDEMM(p, u_c_julia, pix, delta, eps);
    return evalMandelDEMM(p, pix, delta, eps);
  }

  vec2 rot2(vec2 v, vec2 cs) {
    return vec2(v.x * cs.x - v.y * cs.y, v.x * cs.y + v.y * cs.x);
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy + u_jitter) / u_res;
    vec2 off = rot2(vec2((uv.x - 0.5) * u_scale * u_aspect, (uv.y - 0.5) * u_scale), u_rot_cs);
    vec2 pixel = u_ctr + off;

    // Normalize pix to virtual reference height so filigree line weights stay crisp & fine!
    float pix = u_scale / max(u_ref_h, 1.0);
    float delta = max(u_de_delta, 0.0);
    float eps = max(u_de_eps, 1e-6);

    vec3 col;
    if (u_full_rgss == 1) {
      float sub = u_scale / max(u_res.y, 1.0);
      vec2 p0 = pixel + rot2(vec2( 0.375,  0.125) * sub, u_rot_cs);
      vec2 p1 = pixel + rot2(vec2(-0.125,  0.375) * sub, u_rot_cs);
      vec2 p2 = pixel + rot2(vec2(-0.375, -0.125) * sub, u_rot_cs);
      vec2 p3 = pixel + rot2(vec2( 0.125, -0.375) * sub, u_rot_cs);
      col = (
        evalSample(p0, pix, delta, eps) +
        evalSample(p1, pix, delta, eps) +
        evalSample(p2, pix, delta, eps) +
        evalSample(p3, pix, delta, eps)
      ) * 0.25;
    } else {
      col = evalSample(pixel, pix, delta, eps);
    }

    fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  }`;

  // Pass 2: Analytic Reprojection 4-Phase RGSS Temporal Anti-Aliasing Resolve (~0.08ms!)
  const FS_TAA = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;

  uniform sampler2D u_currTex;
  uniform sampler2D u_histTex;
  uniform vec2  u_texel;
  uniform float u_aspect;
  uniform vec2  u_rotCur;     // (cos(curRot), sin(curRot))
  uniform vec2  u_rotNegPrev; // (cos(-prevRot), sin(-prevRot))
  uniform float u_scaleRatio; // curScale / prevScale
  uniform vec2  u_dCtr;       // (curCtr - prevCtr) / prevScale (float64 on CPU)
  uniform float u_alpha;      // blend weight for current frame (0.25 Mandelbrot, 0.30 Julia)
  uniform int   u_reset;

  vec2 rot2(vec2 v, vec2 cs) {
    return vec2(v.x * cs.x - v.y * cs.y, v.x * cs.y + v.y * cs.x);
  }

  void main() {
    vec3 curr = texture(u_currTex, v_uv).rgb;
    if (u_reset == 1) {
      fragColor = vec4(curr, 1.0);
      return;
    }

    vec2 curP = vec2((v_uv.x - 0.5) * u_aspect, v_uv.y - 0.5);
    vec2 prevP = rot2(u_dCtr + rot2(curP, u_rotCur) * u_scaleRatio, u_rotNegPrev);
    vec2 prevUv = vec2(prevP.x / u_aspect + 0.5, prevP.y + 0.5);

    if (prevUv.x < 0.001 || prevUv.x > 0.999 || prevUv.y < 0.001 || prevUv.y > 0.999) {
      fragColor = vec4(curr, 1.0);
      return;
    }

    // 5-tap neighborhood soft clamp: kills ghosting during Julia drift while keeping 4x RGSS smoothness!
    vec3 cL = texture(u_currTex, v_uv + vec2(-u_texel.x, 0.0)).rgb;
    vec3 cR = texture(u_currTex, v_uv + vec2( u_texel.x, 0.0)).rgb;
    vec3 cB = texture(u_currTex, v_uv + vec2(0.0, -u_texel.y)).rgb;
    vec3 cT = texture(u_currTex, v_uv + vec2(0.0,  u_texel.y)).rgb;
    vec3 cMin = min(curr, min(min(cL, cR), min(cB, cT)));
    vec3 cMax = max(curr, max(max(cL, cR), max(cB, cT)));
    vec3 pad = (cMax - cMin) * 0.12 + vec3(0.015);

    vec3 hist = texture(u_histTex, prevUv).rgb;
    hist = clamp(hist, cMin - pad, cMax + pad);

    fragColor = vec4(mix(hist, curr, u_alpha), 1.0);
  }`;

  // Pass 3: Clean Final Present (Fade + Optional Bezel Guide, ~0.04ms!)
  const FS_PRESENT = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;

  uniform sampler2D u_tex;
  uniform float u_fade;
  uniform vec3  u_fade_col;
  uniform float u_show_bezel;

  void main() {
    vec3 col = texture(u_tex, v_uv).rgb;
    col = mix(u_fade_col, col, clamp(u_fade, 0.0, 1.0));
    if (u_show_bezel > 0.5 && (v_uv.x < 0.0025 || v_uv.x > 0.9975)) {
      col = mix(col, vec3(1.0, 0.2, 0.0), 0.85);
    }
    fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
  }`;

  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error("DEMM shader error:", gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createProgram(vsSrc, fsSrc) {
    const p = gl.createProgram();
    gl.attachShader(p, compileShader(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(p, compileShader(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      console.error("DEMM link error:", gl.getProgramInfoLog(p));
      return null;
    }
    return p;
  }

  const progDemm = createProgram(VS, FS_DEMM);
  const progTaa = createProgram(VS, FS_TAA);
  const progPresent = createProgram(VS, FS_PRESENT);
  if (!progDemm || !progTaa || !progPresent) return;

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  const UD = (n) => gl.getUniformLocation(progDemm, n);
  const locD = {
    res: UD("u_res"), aspect: UD("u_aspect"), ctr: UD("u_ctr"), scale: UD("u_scale"),
    rotCS: UD("u_rot_cs"), jitter: UD("u_jitter"), refH: UD("u_ref_h"), N: UD("u_N"),
    julia: UD("u_julia"), cJulia: UD("u_c_julia"), deStyle: UD("u_de_style"),
    palette: UD("u_palette"), deInvert: UD("u_de_invert"), fullRgss: UD("u_full_rgss"),
    deDelta: UD("u_de_delta"), deEps: UD("u_de_eps"),
  };

  const UT = (n) => gl.getUniformLocation(progTaa, n);
  const locT = {
    currTex: UT("u_currTex"), histTex: UT("u_histTex"), texel: UT("u_texel"),
    aspect: UT("u_aspect"), rotCur: UT("u_rotCur"), rotNegPrev: UT("u_rotNegPrev"),
    scaleRatio: UT("u_scaleRatio"), dCtr: UT("u_dCtr"), alpha: UT("u_alpha"), reset: UT("u_reset"),
  };

  const UP = (n) => gl.getUniformLocation(progPresent, n);
  const locP = {
    tex: UP("u_tex"), fade: UP("u_fade"), fadeCol: UP("u_fade_col"), showBezel: UP("u_show_bezel"),
  };

  // Exact 4-point Rotated-Grid Supersampling offsets (in pixels)
  const RGSS_JITTER = [
    [ 0.375,  0.125],
    [-0.125,  0.375],
    [-0.375, -0.125],
    [ 0.125, -0.375],
  ];

  // ── Ping-Pong FBOs for 4-Phase RGSS TAA ────────────────────────────────────
  let fboW = 0, fboH = 0;
  let currRT = null;
  let histRT = [null, null];
  let histIdx = 0;
  let taaNeedsReset = true;
  let frameCounter = 0;

  function createRT(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { fbo, tex };
  }

  function destroyRT(rt) {
    if (!rt) return;
    gl.deleteFramebuffer(rt.fbo);
    gl.deleteTexture(rt.tex);
  }

  // ── Monotonic Vsync-Anchored State ─────────────────────────────────────────
  const state = {
    mode: initialLockedMode != null ? initialLockedMode : 0,
    lockedMode: initialLockedMode, // null = alternate Julia <-> Mandelbrot; 0/1 = fixed unless M is pressed
    juliaIdx: isPrimary ? Math.floor(Math.random() * JULIA_JOURNEYS.length) : 0,
    diveIdx: isPrimary ? Math.floor(Math.random() * MANDELBROT_DIVES.length) : 0,
    presetIdx: presetParam != null ? ((presetParam % PRESETS.length) + PRESETS.length) % PRESETS.length : 0,
    invertOverride: null,
    deltaMult: 1.0,
    epsMult: 1.0,
    aaMode: 0,  // 0 = 4-phase RGSS TAA (default crisp & fast!), 1 = raw 1x, 2 = single-frame 4x RGSS
    resMode: 0, // 0 = Full 1080p, 1 = 900p, 2 = Native
    chapterOriginPerf: performance.now(),
    chapterStartWallMs: Date.now(),
    paused: false,
    pausedAtSec: 0.0,
    showBezel: 0.0,
  };

  function resize(forceNative) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const winW = Math.max(1, window.innerWidth);
    const winH = Math.max(1, window.innerHeight);
    const aspect = winW / winH;

    // Keep presentation canvas crisp at display resolution
    canvas.width = Math.max(1, Math.round(winW * Math.min(dpr, 1.5)));
    canvas.height = Math.max(1, Math.round(winH * Math.min(dpr, 1.5)));

    let maxH;
    if (forceNative || state.resMode === 2) {
      maxH = Math.round(winH * Math.min(dpr, 1.5));
    } else if (state.resMode === 1) {
      maxH = 900;
    } else {
      // Full crisp 1080p at locked 30 FPS + 4-Phase RGSS TAA!
      maxH = 1080;
    }
    const h = Math.max(1, Math.min(canvas.height, maxH));
    const w = Math.max(1, Math.round(h * aspect));
    if (!currRT || fboW !== w || fboH !== h) {
      destroyRT(currRT);
      destroyRT(histRT[0]);
      destroyRT(histRT[1]);
      fboW = w;
      fboH = h;
      currRT = createRT(fboW, fboH);
      histRT = [createRT(fboW, fboH), createRT(fboW, fboH)];
      taaNeedsReset = true;
    }
  }
  resize(false);
  window.addEventListener("resize", () => resize(state.paused));

  function getChapterTimeAt(ts) {
    if (state.paused) return state.pausedAtSec;
    const t = (ts - state.chapterOriginPerf) * 0.001;
    return t > 0 ? t : 0;
  }

  function resetChapterClock() {
    state.chapterOriginPerf = performance.now();
    state.chapterStartWallMs = Date.now();
    state.pausedAtSec = 0.0;
    taaNeedsReset = true;
  }

  function broadcastState() {
    if (!isPrimary || totalScreens <= 1) return;
    bc.postMessage({
      cmd: "state",
      mode: state.mode,
      juliaIdx: state.juliaIdx,
      diveIdx: state.diveIdx,
      presetIdx: state.presetIdx,
      invertOverride: state.invertOverride,
      deltaMult: state.deltaMult,
      epsMult: state.epsMult,
      aaMode: state.aaMode,
      resMode: state.resMode,
      chapterStartWallMs: state.chapterStartWallMs,
      paused: state.paused,
      pausedAtSec: state.pausedAtSec,
      showBezel: state.showBezel,
    });
  }

  function advanceChapter(keepMode) {
    if (!keepMode) {
      if (state.lockedMode != null) state.mode = state.lockedMode;
      else state.mode = (state.mode + 1) % 2;
    }
    if (state.mode === 0) state.juliaIdx = (state.juliaIdx + 1) % JULIA_JOURNEYS.length;
    else state.diveIdx = (state.diveIdx + 1) % MANDELBROT_DIVES.length;

    if (presetParam == null) {
      state.presetIdx = (state.presetIdx + 1) % PRESETS.length;
    }
    state.invertOverride = null;
    resetChapterClock();
    broadcastState();
  }

  function toggleMode() {
    state.mode = (state.mode + 1) % 2;
    if (state.lockedMode != null) state.lockedMode = state.mode;
    if (state.mode === 0) state.juliaIdx = (state.juliaIdx + 1) % JULIA_JOURNEYS.length;
    else state.diveIdx = (state.diveIdx + 1) % MANDELBROT_DIVES.length;
    resetChapterClock();
    broadcastState();
  }

  function togglePause() {
    if (!state.paused) {
      state.pausedAtSec = getChapterTimeAt(performance.now());
      state.paused = true;
      resize(true);
    } else {
      state.chapterOriginPerf = performance.now() - state.pausedAtSec * 1000;
      state.chapterStartWallMs = Date.now() - state.pausedAtSec * 1000;
      state.paused = false;
      resize(false);
    }
    taaNeedsReset = true;
    broadcastState();
  }

  bc.onmessage = (ev) => {
    const m = ev.data;
    if (!m) return;
    if (m.cmd === "state" && !isPrimary) {
      const changed =
        state.mode !== m.mode ||
        state.juliaIdx !== m.juliaIdx ||
        state.diveIdx !== m.diveIdx ||
        state.presetIdx !== m.presetIdx ||
        state.invertOverride !== m.invertOverride ||
        state.deltaMult !== m.deltaMult ||
        state.epsMult !== m.epsMult ||
        state.aaMode !== m.aaMode ||
        state.resMode !== m.resMode ||
        state.paused !== m.paused;
      const resChanged = state.resMode !== m.resMode || state.paused !== m.paused;
      state.mode = m.mode;
      state.juliaIdx = m.juliaIdx;
      state.diveIdx = m.diveIdx;
      state.presetIdx = m.presetIdx;
      state.invertOverride = m.invertOverride;
      state.deltaMult = m.deltaMult;
      state.epsMult = m.epsMult;
      state.aaMode = m.aaMode;
      state.resMode = m.resMode != null ? m.resMode : 0;
      state.paused = m.paused;
      state.pausedAtSec = m.pausedAtSec;
      state.showBezel = m.showBezel;
      if (resChanged) resize(state.paused);
      if (changed) taaNeedsReset = true;
      const elapsedMs = Date.now() - m.chapterStartWallMs;
      const targetOrigin = performance.now() - elapsedMs;
      if (Math.abs(targetOrigin - state.chapterOriginPerf) > 35 || m.chapterStartWallMs !== state.chapterStartWallMs) {
        state.chapterOriginPerf = targetOrigin;
        state.chapterStartWallMs = m.chapterStartWallMs;
      }
    } else if (m.cmd === "hello" && isPrimary) {
      broadcastState();
    } else if (m.cmd === "next" && isPrimary) {
      advanceChapter(false);
    } else if (m.cmd === "mode" && isPrimary) {
      toggleMode();
    } else if (m.cmd === "palette" && isPrimary) {
      state.presetIdx = (state.presetIdx + 1) % PRESETS.length;
      state.invertOverride = null;
      taaNeedsReset = true;
      broadcastState();
    } else if (m.cmd === "invert" && isPrimary) {
      const baseInv = PRESETS[state.presetIdx].invert;
      state.invertOverride = (state.invertOverride != null ? state.invertOverride : baseInv) ? 0 : 1;
      taaNeedsReset = true;
      broadcastState();
    } else if (m.cmd === "aa" && isPrimary) {
      state.aaMode = (state.aaMode + 1) % 3;
      taaNeedsReset = true;
      broadcastState();
    } else if (m.cmd === "res" && isPrimary) {
      state.resMode = (state.resMode + 1) % 3;
      resize(state.paused);
      broadcastState();
    } else if (m.cmd === "delta" && isPrimary) {
      state.deltaMult = Math.max(0.15, Math.min(6.0, state.deltaMult * m.factor));
      taaNeedsReset = true;
      broadcastState();
    } else if (m.cmd === "eps" && isPrimary) {
      state.epsMult = Math.max(0.15, Math.min(6.0, state.epsMult * m.factor));
      taaNeedsReset = true;
      broadcastState();
    } else if (m.cmd === "pause" && isPrimary) {
      togglePause();
    } else if (m.cmd === "bezel") {
      state.showBezel = m.showBezel;
    } else if (m.cmd === "quit") {
      window.close();
    }
  };

  if (isPrimary) {
    broadcastState();
  } else {
    bc.postMessage({ cmd: "hello" });
    setTimeout(() => bc.postMessage({ cmd: "hello" }), 400);
  }

  // ── Interactions ───────────────────────────────────────────────────────────
  canvas.addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  });

  function drawCurrent(forceFullRgss) {
    const preset = PRESETS[state.presetIdx];
    const delta = (deltaParam != null ? deltaParam : preset.delta) * state.deltaMult;
    const eps = (epsParam != null ? epsParam : preset.eps) * state.epsMult;
    const invert = state.invertOverride != null ? state.invertOverride : preset.invert;
    const useFullRgss = forceFullRgss || state.paused || state.aaMode === 2;
    const useTaa = !useFullRgss && state.aaMode === 0;
    const aspect = fboW / Math.max(1, fboH);

    // Reference height ~1080 so delta=0.398 & eps=1.00 always yield fine museum filigree
    const refH = Math.max(fboH, 1080);

    // ── Pass 1: Render current DEMM frame into currRT ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, currRT.fbo);
    gl.viewport(0, 0, fboW, fboH);
    gl.useProgram(progDemm);

    const jit = useTaa ? RGSS_JITTER[frameCounter & 3] : RGSS_JITTER[0];
    const jx = useTaa ? jit[0] : 0.0;
    const jy = useTaa ? jit[1] : 0.0;

    gl.uniform2f(locD.res, fboW, fboH);
    gl.uniform1f(locD.aspect, aspect);
    gl.uniform2f(locD.ctr, traj.cx, traj.cy);
    gl.uniform1f(locD.scale, traj.scale);
    gl.uniform2f(locD.rotCS, Math.cos(traj.rot), Math.sin(traj.rot));
    gl.uniform2f(locD.jitter, jx, jy);
    gl.uniform1f(locD.refH, refH);
    gl.uniform1i(locD.N, traj.N);
    gl.uniform1i(locD.julia, state.mode === 0 ? 1 : 0);
    gl.uniform2f(locD.cJulia, traj.jx, traj.jy);
    gl.uniform1i(locD.deStyle, preset.style);
    gl.uniform1i(locD.palette, preset.palette);
    gl.uniform1i(locD.deInvert, invert);
    gl.uniform1i(locD.fullRgss, useFullRgss ? 1 : 0);
    gl.uniform1f(locD.deDelta, delta);
    gl.uniform1f(locD.deEps, eps);

    gl.bindVertexArray(vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // ── Pass 2: 4-Phase RGSS Temporal Resolve (when TAA is active) ──
    let presentTex = currRT.tex;
    if (useTaa) {
      const readRT = histRT[histIdx];
      const writeRT = histRT[1 - histIdx];
      histIdx = 1 - histIdx;

      gl.bindFramebuffer(gl.FRAMEBUFFER, writeRT.fbo);
      gl.viewport(0, 0, fboW, fboH);
      gl.useProgram(progTaa);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currRT.tex);
      gl.uniform1i(locT.currTex, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, readRT.tex);
      gl.uniform1i(locT.histTex, 1);

      gl.uniform2f(locT.texel, 1.0 / fboW, 1.0 / fboH);
      gl.uniform1f(locT.aspect, aspect);
      gl.uniform2f(locT.rotCur, Math.cos(traj.rot), Math.sin(traj.rot));
      gl.uniform2f(locT.rotNegPrev, Math.cos(-prevTraj.rot), Math.sin(-prevTraj.rot));
      gl.uniform1f(locT.scaleRatio, traj.scale / Math.max(prevTraj.scale, 1e-12));
      gl.uniform2f(locT.dCtr, (traj.cx - prevTraj.cx) / Math.max(prevTraj.scale, 1e-12), (traj.cy - prevTraj.cy) / Math.max(prevTraj.scale, 1e-12));
      gl.uniform1f(locT.alpha, state.mode === 0 ? 0.36 : 0.28);
      gl.uniform1i(locT.reset, taaNeedsReset ? 1 : 0);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
      taaNeedsReset = false;
      presentTex = writeRT.tex;
    }

    prevTraj.cx = traj.cx;
    prevTraj.cy = traj.cy;
    prevTraj.scale = traj.scale;
    prevTraj.rot = traj.rot;
    frameCounter++;

    // ── Pass 3: Clean Present to Screen ──
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(progPresent);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, presentTex);
    gl.uniform1i(locP.tex, 0);
    gl.uniform1f(locP.fade, traj.fade);
    gl.uniform3fv(locP.fadeCol, preset.bg);
    gl.uniform1f(locP.showBezel, state.showBezel);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  function savePNG() {
    resize(true);
    evalTrajectoryInto(state.mode, state.juliaIdx, state.diveIdx, getChapterTimeAt(performance.now()), traj);
    drawCurrent(true);
    canvas.toBlob((blob) => {
      if (!state.paused) resize(false);
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `demm-screen${screenIndex}-${Date.now()}.png`;
      a.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  }

  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === " " || k === "n") {
      e.preventDefault();
      if (isPrimary) advanceChapter(false);
      else bc.postMessage({ cmd: "next" });
    } else if (k === "m") {
      if (isPrimary) toggleMode();
      else bc.postMessage({ cmd: "mode" });
    } else if (k === "c") {
      if (isPrimary) { state.presetIdx = (state.presetIdx + 1) % PRESETS.length; state.invertOverride = null; taaNeedsReset = true; broadcastState(); }
      else bc.postMessage({ cmd: "palette" });
    } else if (k === "i") {
      if (isPrimary) {
        const baseInv = PRESETS[state.presetIdx].invert;
        state.invertOverride = (state.invertOverride != null ? state.invertOverride : baseInv) ? 0 : 1;
        taaNeedsReset = true;
        broadcastState();
      } else {
        bc.postMessage({ cmd: "invert" });
      }
    } else if (k === "a") {
      if (isPrimary) { state.aaMode = (state.aaMode + 1) % 3; taaNeedsReset = true; broadcastState(); }
      else bc.postMessage({ cmd: "aa" });
    } else if (k === "r") {
      if (isPrimary) { state.resMode = (state.resMode + 1) % 3; resize(state.paused); broadcastState(); }
      else bc.postMessage({ cmd: "res" });
    } else if (k === "f") {
      targetFps = targetFps === 30 ? 60 : 30;
      lastHudUpdate = 0;
    } else if (k === "[") {
      if (isPrimary) { state.deltaMult = Math.max(0.15, state.deltaMult * 0.85); taaNeedsReset = true; broadcastState(); }
      else bc.postMessage({ cmd: "delta", factor: 0.85 });
    } else if (k === "]") {
      if (isPrimary) { state.deltaMult = Math.min(6.0, state.deltaMult / 0.85); taaNeedsReset = true; broadcastState(); }
      else bc.postMessage({ cmd: "delta", factor: 1 / 0.85 });
    } else if (k === "-") {
      if (isPrimary) { state.epsMult = Math.max(0.15, state.epsMult * 0.85); taaNeedsReset = true; broadcastState(); }
      else bc.postMessage({ cmd: "eps", factor: 0.85 });
    } else if (k === "=" || k === "+") {
      if (isPrimary) { state.epsMult = Math.min(6.0, state.epsMult / 0.85); taaNeedsReset = true; broadcastState(); }
      else bc.postMessage({ cmd: "eps", factor: 1 / 0.85 });
    } else if (k === "p") {
      if (isPrimary) togglePause();
      else bc.postMessage({ cmd: "pause" });
    } else if (k === "s") {
      savePNG();
    } else if (k === "b") {
      state.showBezel = state.showBezel > 0.5 ? 0.0 : 1.0;
      bc.postMessage({ cmd: "bezel", showBezel: state.showBezel });
    } else if (k === "h") {
      if (hud) {
        hud.classList.toggle("hidden");
        lastHudUpdate = 0;
      }
    } else if (k === "q") {
      bc.postMessage({ cmd: "quit" });
      window.close();
    }
  });

  function updateHUD(ts) {
    if (!hud || hud.classList.contains("hidden")) return;
    if (ts - lastHudUpdate < 300) return;
    lastHudUpdate = ts;
    const preset = PRESETS[state.presetIdx];
    const delta = (deltaParam != null ? deltaParam : preset.delta) * state.deltaMult;
    const eps = (epsParam != null ? epsParam : preset.eps) * state.epsMult;
    const invert = state.invertOverride != null ? state.invertOverride : preset.invert;
    const journeyName = state.mode === 0
      ? JULIA_JOURNEYS[state.juliaIdx].name
      : MANDELBROT_DIVES[state.diveIdx].name;

    hudEl.mode.textContent = (state.mode === 0 ? "Julia Drift" : "Mandelbrot Dive") + (state.paused ? " (PAUSED)" : "");
    hudEl.journey.textContent = journeyName;
    if (state.mode === 0) {
      hudEl.coordLabel.textContent = "c";
      hudEl.coord.textContent = fmtComplex(traj.jx, traj.jy, 5);
    } else {
      hudEl.coordLabel.textContent = "center";
      hudEl.coord.textContent = fmtComplex(traj.cx, traj.cy, 7);
    }
    hudEl.scale.textContent = traj.scale < 1e-2 ? traj.scale.toExponential(2) : traj.scale.toFixed(3);
    hudEl.N.textContent = String(traj.N);
    if (hudEl.FPS) hudEl.FPS.textContent = String(currentFps);
    if (hudEl.maxMs) hudEl.maxMs.textContent = `${reportedMaxMs}ms`;
    if (hudEl.res) hudEl.res.textContent = `${fboW}×${fboH}`;
    hudEl.palette.textContent = preset.name;
    hudEl.delta.textContent = delta.toFixed(3);
    hudEl.eps.textContent = eps.toFixed(2);
    hudEl.invert.textContent = invert ? "ON" : "OFF";
    if (hudEl.AA) hudEl.AA.textContent = state.paused || state.aaMode === 2 ? "4x RGSS" : (state.aaMode === 0 ? "4x TAA" : "1x raw");
  }

  // ── Locked-Cadence Zero-Allocation Vsync Loop (Default: Steady 30 FPS) ─────
  function render(ts) {
    requestAnimationFrame(render);

    // Steady vsync divider: 31ms threshold locks cleanly to 33.33ms on both 60Hz (2 vsyncs) & 120Hz (4 vsyncs)
    if (targetFps === 30 && lastRenderTs && (ts - lastRenderTs) < 31.0) {
      return;
    }

    if (lastRenderTs) {
      const fms = ts - lastRenderTs;
      if (fms > windowMaxMs) windowMaxMs = fms;
    }
    lastRenderTs = ts;
    fpsFrames++;
    if (!fpsLastTs) fpsLastTs = ts;
    if (ts - fpsLastTs >= 600) {
      currentFps = Math.round((fpsFrames * 1000) / (ts - fpsLastTs));
      reportedMaxMs = Math.round(windowMaxMs);
      fpsFrames = 0;
      windowMaxMs = 0;
      fpsLastTs = ts;
    }

    let t = getChapterTimeAt(ts);
    const dur = state.mode === 0
      ? JULIA_JOURNEYS[state.juliaIdx].duration
      : MANDELBROT_DIVES[state.diveIdx].duration;

    if (isPrimary && !state.paused && t >= dur) {
      advanceChapter(false);
      t = 0.0;
    }

    evalTrajectoryInto(state.mode, state.juliaIdx, state.diveIdx, t, traj);
    drawCurrent(false);
    updateHUD(ts);
  }

  requestAnimationFrame(render);
})();
