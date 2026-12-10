// Mondrian — Real-Time 60 FPS WebGL2 Impasto Oil-Paint Screensaver (v6)
// Two alternating 1912-1914 transitional Mondrian compositions spanning 1 or 2+ monitors:
//   Mode 0: Cubist Grid + Apple-Tree Arches (1913-14 Composition in Oval / Enthropia style)
//   Mode 1: Flowering Apple Tree (1912) monumental curved-bough canopy + luminous oil facets
//
// Performance & Animation Architecture:
//   - Single persistent 2-MRT RGBA16F canvas (no full-screen ping-pong copies!)
//   - Hardware premultiplied blending (ONE, ONE_MINUS_SRC_ALPHA) over tight world-space bbox quads
//     -> ~700x fewer pixels shaded per stroke, zero blocking, locked 60 FPS live iterative painting!
//   - Live directional hog-brush & charcoal sweeping across all 4 stages
//   - Gentle breathing gallery sunlight shifting across the 3D impasto ridges + subtle artist
//     touch-up revisions during hold so the canvas stays organically alive

(function () {
  "use strict";

  const params = new URLSearchParams(window.location.search);
  const screenIndex = parseInt(params.get("screen") || "0", 10);
  const totalScreens = params.has("screens") ? parseInt(params.get("screens"), 10) : 1;
  const isPrimary = screenIndex === 0;
  const modeParam = (params.get("mode") || "").toLowerCase(); // "grid" | "tree" | ""
  const instantRender = params.get("instant") === "1";
  const seedParam = params.has("seed") ? (parseInt(params.get("seed"), 10) >>> 0) : null;
  const paletteParam = params.has("palette") ? parseInt(params.get("palette"), 10) : null;

  document.title = `Mondrian ${screenIndex}`;

  const canvas = document.getElementById("mondrianCanvas");
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    depth: false,
    antialias: false,
    preserveDrawingBuffer: true,
  });

  if (!gl) {
    document.body.innerHTML = "<p style='padding:24px'>WebGL 2 is required for Mondrian.</p>";
    return;
  }

  const hasFloatFBO = !!gl.getExtension("EXT_color_buffer_float");
  const hasHalfFloatFBO = !!gl.getExtension("EXT_color_buffer_half_float");
  gl.getExtension("OES_texture_float_linear");
  gl.getExtension("OES_texture_half_float_linear");

  const FBO_INTERNAL = hasHalfFloatFBO || hasFloatFBO ? gl.RGBA16F : gl.RGBA8;
  const FBO_TYPE = hasHalfFloatFBO || hasFloatFBO ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

  const bc = new BroadcastChannel("mondrian");

  // ── Authentic 1911-1915 Transitional Mondrian Oil Palettes ─────────────────
  function hexToRgb(hex) {
    const h = hex.replace("#", "");
    return [
      parseInt(h.slice(0, 2), 16) / 255,
      parseInt(h.slice(2, 4), 16) / 255,
      parseInt(h.slice(4, 6), 16) / 255,
    ];
  }

  const PALETTES = [
    {
      name: "Composition Ochre (1913)",
      frame: hexToRgb("#fcfcfa"),
      ground: [hexToRgb("#d0cfc8"), hexToRgb("#c8c7bf"), hexToRgb("#d6d5ce")],
      warm: [hexToRgb("#cfc085"), hexToRgb("#ded3a4"), hexToRgb("#beac6f"), hexToRgb("#e5dcc0")],
      light: [hexToRgb("#eceae2"), hexToRgb("#e3e1d9"), hexToRgb("#f0eee7")],
      cool: [hexToRgb("#bcbebd"), hexToRgb("#a8abab"), hexToRgb("#c8c9c6"), hexToRgb("#b6afa0")],
      dark: [hexToRgb("#979286"), hexToRgb("#8f9495")],
      ink: hexToRgb("#141517"),
    },
    {
      name: "Flowering Apple Tree (1912)",
      frame: hexToRgb("#fcfcfa"),
      ground: [hexToRgb("#b9b7c0"), hexToRgb("#adaab4"), hexToRgb("#c3c1c9")],
      warm: [hexToRgb("#9e8749"), hexToRgb("#b29f69"), hexToRgb("#8a743a"), hexToRgb("#bca978")],
      light: [hexToRgb("#ceccd2"), hexToRgb("#c4c2c9"), hexToRgb("#d6d4da")],
      cool: [hexToRgb("#b5b1bc"), hexToRgb("#a5a1ae"), hexToRgb("#c3c0c9"), hexToRgb("#9b97a5")],
      aqua: [hexToRgb("#90abb2"), hexToRgb("#809da5"), hexToRgb("#a3bbc0"), hexToRgb("#76939c")],
      dark: [hexToRgb("#988f93"), hexToRgb("#898085"), hexToRgb("#a89fa2"), hexToRgb("#7e767b")],
      ink: hexToRgb("#131417"),
    },
    {
      name: "Composition in Oval (1914)",
      frame: hexToRgb("#fcfaf7"),
      ground: [hexToRgb("#d6d1c6"), hexToRgb("#cbc4b7"), hexToRgb("#dcd7cc")],
      warm: [hexToRgb("#d0b478"), hexToRgb("#c89f92"), hexToRgb("#dec797"), hexToRgb("#d4b4a6")],
      light: [hexToRgb("#eeebe4"), hexToRgb("#e5e0d6"), hexToRgb("#f2efe8")],
      cool: [hexToRgb("#b4bcc1"), hexToRgb("#a2acb2"), hexToRgb("#c5c7c5"), hexToRgb("#bcb5a7")],
      aqua: [hexToRgb("#98aeb7"), hexToRgb("#87a0ab"), hexToRgb("#adbcc1")],
      dark: [hexToRgb("#91887c"), hexToRgb("#848d92")],
      ink: hexToRgb("#151414"),
    },
    {
      name: "The Gray Tree (1911)",
      frame: hexToRgb("#fbfbf9"),
      ground: [hexToRgb("#c0c1c2"), hexToRgb("#b4b6b8"), hexToRgb("#cacbcc")],
      warm: [hexToRgb("#b7af99"), hexToRgb("#c7c0ac"), hexToRgb("#a59d87"), hexToRgb("#d0cabe")],
      light: [hexToRgb("#dcdcd8"), hexToRgb("#d2d2ce"), hexToRgb("#e4e4e0")],
      cool: [hexToRgb("#959a9e"), hexToRgb("#aaafb2"), hexToRgb("#868c90"), hexToRgb("#b5b8ba")],
      aqua: [hexToRgb("#889aa0"), hexToRgb("#7a8d94"), hexToRgb("#9aaab0")],
      dark: [hexToRgb("#787a7d"), hexToRgb("#83807c")],
      ink: hexToRgb("#131416"),
    },
    {
      name: "Pier and Ocean (1915)",
      frame: hexToRgb("#fcfbf8"),
      ground: [hexToRgb("#dfdcd2"), hexToRgb("#d4d0c3"), hexToRgb("#e6e3da")],
      warm: [hexToRgb("#d7cba3"), hexToRgb("#cabb91"), hexToRgb("#e3dabc"), hexToRgb("#c4b798")],
      light: [hexToRgb("#f1efe9"), hexToRgb("#e9e6dd"), hexToRgb("#f5f3ed")],
      cool: [hexToRgb("#c2c4c1"), hexToRgb("#afb3b2"), hexToRgb("#d0d1cc"), hexToRgb("#bcb8ac")],
      aqua: [hexToRgb("#9eb5b9"), hexToRgb("#8ea7ad"), hexToRgb("#b2c4c7")],
      dark: [hexToRgb("#92938e"), hexToRgb("#9f988a")],
      ink: hexToRgb("#151412"),
    },
    // ── Rare Surprise Mondrian Oil Palettes (~22% chance on auto-advance, or cycle with C!) ──
    {
      name: "Evening Red Tree (1908)",
      surprise: true,
      frame: hexToRgb("#faf9f5"),
      ground: [hexToRgb("#546888"), hexToRgb("#475a7a"), hexToRgb("#647898")],
      warm: [hexToRgb("#be4d36"), hexToRgb("#cf6348"), hexToRgb("#a23c28"), hexToRgb("#d88463")],
      light: [hexToRgb("#d4c8c4"), hexToRgb("#c4b6b8"), hexToRgb("#e1d7d0")],
      cool: [hexToRgb("#4c6184"), hexToRgb("#3d5072"), hexToRgb("#60769a"), hexToRgb("#5b627f")],
      aqua: [hexToRgb("#5d7f95"), hexToRgb("#4c6e85"), hexToRgb("#7393a6")],
      dark: [hexToRgb("#36415c"), hexToRgb("#47445a"), hexToRgb("#2d374f")],
      ink: hexToRgb("#14121d"),
    },
    {
      name: "Dunes at Domburg (1910)",
      surprise: true,
      frame: hexToRgb("#fcfaf5"),
      ground: [hexToRgb("#d9cbb8"), hexToRgb("#cfbfa8"), hexToRgb("#e3d8c8")],
      warm: [hexToRgb("#d99c62"), hexToRgb("#ce7d5c"), hexToRgb("#e4b97c"), hexToRgb("#c46d54")],
      light: [hexToRgb("#f1eadc"), hexToRgb("#e8dfd0"), hexToRgb("#f6f0e4")],
      cool: [hexToRgb("#9bb1be"), hexToRgb("#85a0b2"), hexToRgb("#b2c2ca"), hexToRgb("#a89fb0")],
      aqua: [hexToRgb("#6f9eb0"), hexToRgb("#5e8ea2"), hexToRgb("#88b3c2")],
      dark: [hexToRgb("#7f7989"), hexToRgb("#8c736b"), hexToRgb("#6e7787")],
      ink: hexToRgb("#181a24"),
    },
    {
      name: "Neo-Plastic Hint (1917)",
      surprise: true,
      frame: hexToRgb("#fcfcfa"),
      ground: [hexToRgb("#e2e0da"), hexToRgb("#d7d5ce"), hexToRgb("#eae8e2")],
      warm: [hexToRgb("#d6b545"), hexToRgb("#c45542"), hexToRgb("#e2c768"), hexToRgb("#b94838")],
      light: [hexToRgb("#f2f0ea"), hexToRgb("#ebe9e2"), hexToRgb("#f6f4ee")],
      cool: [hexToRgb("#56749e"), hexToRgb("#b8bcc0"), hexToRgb("#6c88ae"), hexToRgb("#c9cbc8")],
      aqua: [hexToRgb("#5d7ea6"), hexToRgb("#7592b4"), hexToRgb("#97abc0")],
      dark: [hexToRgb("#868a90"), hexToRgb("#6f747c")],
      ink: hexToRgb("#121315"),
    },
  ];
  const CLASSIC_PALETTE_COUNT = 5;

  // ── Deterministic Seeded PRNG & Smooth 2D Value Noise ──────────────────────
  function makeRng(seed) {
    let s = seed >>> 0;
    return function () {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function hash2(ix, iy, seed) {
    let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
    h = (h ^ (h >>> 13)) >>> 0;
    h = Math.imul(h, 1274126177) >>> 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }

  function noise2(x, y, seed) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy, seed);
    const b = hash2(ix + 1, iy, seed);
    const c = hash2(ix, iy + 1, seed);
    const d = hash2(ix + 1, iy + 1, seed);
    return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
  }

  function fbm2(x, y, seed) {
    return (
      0.58 * noise2(x, y, seed) +
      0.28 * noise2(x * 2.03 + 7.1, y * 2.03 + 3.7, seed + 17) +
      0.14 * noise2(x * 4.11 + 19.3, y * 4.11 + 11.9, seed + 53)
    );
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function jitterColor(rgb, rng, amt) {
    const shift = (rng() - 0.5) * amt * 2.0;
    return [
      clamp(rgb[0] + shift + (rng() - 0.5) * amt * 0.5, 0, 1),
      clamp(rgb[1] + shift + (rng() - 0.5) * amt * 0.4, 0, 1),
      clamp(rgb[2] + shift + (rng() - 0.5) * amt * 0.5, 0, 1),
    ];
  }

  function pick(arr, rng) {
    return arr[Math.floor(rng() * arr.length)];
  }

  // ── WebGL2 Shader Programs (Tight BBox Quad + Hardware 2-MRT Blending!) ────
  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error("Mondrian shader error:", gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  function createProgram(vsSrc, fsSrc) {
    const prog = gl.createProgram();
    gl.attachShader(prog, compileShader(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compileShader(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error("Mondrian program link error:", gl.getProgramInfoLog(prog));
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  const quadVAO = gl.createVertexArray();
  const quadVBO = gl.createBuffer();
  gl.bindVertexArray(quadVAO);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadVBO);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  // Fullscreen quad vertex shader (for clear & display passes)
  const VS_QUAD = `#version 300 es
  layout(location = 0) in vec2 a_pos;
  out vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }`;

  // Tight world-space bounding-box quad vertex shader (shades ONLY the stroke's pixels -> 700x faster!)
  const VS_BBOX = `#version 300 es
  layout(location = 0) in vec2 a_pos;
  uniform vec4 u_bbox;   // (minX, minY, maxX, maxY) in panoramic world space
  uniform vec2 u_sliceX; // [worldX0, worldX1] for this screen slice
  out vec2 v_wp;
  void main() {
    vec2 t = a_pos * 0.5 + 0.5;
    float wx = mix(u_bbox.x, u_bbox.z, t.x);
    float wy = mix(u_bbox.y, u_bbox.w, t.y);
    float u = (wx - u_sliceX.x) / max(u_sliceX.y - u_sliceX.x, 1e-5);
    float v = 1.0 - wy;
    v_wp = vec2(wx, wy);
    gl_Position = vec4(u * 2.0 - 1.0, v * 2.0 - 1.0, 0.0, 1.0);
  }`;

  const GLSL_NOISE = `
  float hash21(vec2 p) {
    p = fract(p * vec2(127.1, 311.7));
    p += dot(p, p + 34.23);
    return fract(p.x * p.y);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  }
  `;

  // Calm museum-linen gessoed ground (Attachment 0 = color RGB, Attachment 1 = height R + gloss G)
  const FS_CLEAR = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outHeight;

  uniform vec2 u_sliceX;
  uniform vec3 u_ground0;
  uniform vec3 u_ground1;
  uniform float u_seed;

  ${GLSL_NOISE}

  void main() {
    vec2 wp = vec2(mix(u_sliceX.x, u_sliceX.y, v_uv.x), 1.0 - v_uv.y);
    float nLo = vnoise(wp * 16.0 + u_seed * 0.13);
    float nMid = vnoise(wp * 56.0 + u_seed * 0.31);
    float nHi = vnoise(wp * 160.0 + u_seed * 0.71);
    float nFine = vnoise(wp * 340.0 + u_seed * 1.17);
    vec3 col = mix(u_ground1, u_ground0, 0.35 + 0.65 * nLo);
    float gessoH = 0.10 + 0.045 * nMid + 0.025 * nHi + 0.015 * nFine;
    outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    outHeight = vec4(gessoH, 0.22, 0.0, 1.0);
  }`;

  // Photorealistic Flat-Chisel Impasto Oil Brush Shader (Hardware Premultiplied 2-MRT Blending!)
  // Blend mode: gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  //   outColor  = vec4(paintCol * alpha, alpha)          -> dst.rgb = paintCol * alpha + dst.rgb * (1 - alpha)
  //   outHeight = vec4(dabH * reveal, gloss * hA, 0, hA) -> dst.r   = dabH * reveal + dst.r * (1 - 0.86 * alpha)
  const FS_FILBERT = `#version 300 es
  precision highp float;
  in vec2 v_wp;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outHeight;

  uniform float u_pxScale;
  uniform vec2 u_center;
  uniform float u_angle;
  uniform vec2 u_size;
  uniform vec3 u_color;
  uniform float u_thick;
  uniform float u_opacity;
  uniform float u_gloss;
  uniform float u_edgeSoftPx;
  uniform float u_phase;
  uniform float u_seed;
  uniform vec2 u_revealRange;

  ${GLSL_NOISE}

  void main() {
    vec2 d = (v_wp - u_center) * u_pxScale;
    float hl = max(3.0, u_size.x * u_pxScale);
    float hw = max(2.5, u_size.y * u_pxScale);

    float ca = cos(u_angle);
    float sa = sin(u_angle);
    float u = d.x * ca + d.y * sa;
    float v = -d.x * sa + d.y * ca;

    // Exact disjoint bristle-tip partition along u in [-hl, +hl] -> zero frame-boundary banding!
    // Each pixel belongs to strictly ONE frame's [tStart, tEnd) slice while showing organic bristle tips.
    float tipJitter = (vnoise(vec2(v * 0.16, u_phase * 7.3)) - 0.5) * 0.05;
    float tSweep = clamp((u / hl) * 0.5 + 0.5 + tipJitter, 0.0, 1.0);
    if (tSweep < u_revealRange.x || (u_revealRange.y < 0.999 && tSweep >= u_revealRange.y)) discard;

    // Crisp squared-off flat hog/bright brush SDF
    float rc = min(hl * 0.22, hw * 0.28);
    vec2 q = abs(vec2(u, v)) - max(vec2(0.5), vec2(hl - rc, hw - rc));
    float sdPx = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - rc;
    if (sdPx > 8.0) discard;

    float nMid = vnoise(v_wp * 56.0 + u_seed * 0.31);
    float nHi = vnoise(v_wp * 160.0 + u_seed * 0.71);
    float nFine = vnoise(v_wp * 340.0 + u_seed * 1.17);

    float wobblePx = (nMid - 0.5) * 4.5 + (nHi - 0.5) * 2.2 + (nFine - 0.5) * 1.1;
    float sd = sdPx + wobblePx;
    float body = 1.0 / (1.0 + exp(clamp(sd / u_edgeSoftPx, -14.0, 14.0)));
    if (body < 0.012) discard;

    float vNorm = clamp(v / max(hw, 1.0), -1.2, 1.2);
    float uNorm = clamp(u / max(hl, 1.0), -1.2, 1.2);

    float gentlePlane =
      0.055 * sin(vNorm * 5.2 + u_phase + (nMid - 0.5) * 2.8)
      + 0.08 * (nMid - 0.5)
      + 0.055 * (nHi - 0.5)
      + 0.03 * (nFine - 0.5);
    float rimBead = exp(-pow((sd + 1.6) / 1.5, 2.0)) * (0.24 + 0.28 * nHi);
    float endMound = exp(-pow((uNorm - 0.86) / 0.14, 2.0)) * clamp(1.0 - vNorm * vNorm, 0.0, 1.0) * 0.24;
    float dabH = body * u_thick * (0.68 + gentlePlane + rimBead + endMound);

    float colVar = (nMid - 0.5) * 0.026 + (nHi - 0.5) * 0.016;
    vec3 paintCol = clamp(u_color + vec3(colVar), 0.0, 1.0);

    float alpha = clamp(body * u_opacity, 0.0, 1.0);
    float hAlpha = clamp(0.86 * alpha, 0.0, 1.0);

    outColor = vec4(paintCol * alpha, alpha);
    outHeight = vec4(dabH, u_gloss * hAlpha, 0.0, hAlpha);
  }`;

  // Wet Sumi / Beer-Lambert Inky Brush Shader (inspired by extras/inkflow)
  // Produces deep pooled jet-ink cores, capillary edge-pooling, bristle tooth, and smoky wet-ink bleed halos!
  const FS_CHARCOAL = `#version 300 es
  precision highp float;
  in vec2 v_wp;
  layout(location = 0) out vec4 outColor;
  layout(location = 1) out vec4 outHeight;

  uniform float u_pxScale;
  uniform vec2 u_p0;
  uniform vec2 u_p1;
  uniform vec2 u_p2;
  uniform vec2 u_widths;
  uniform vec3 u_color;
  uniform vec2 u_fadeEnds;
  uniform float u_opacityScale;
  uniform float u_seed;
  uniform vec2 u_revealRange;

  ${GLSL_NOISE}

  vec2 qbez(vec2 a, vec2 b, vec2 c, float t) {
    float mt = 1.0 - t;
    return mt * mt * a + 2.0 * mt * t * b + t * t * c;
  }

  void main() {
    vec2 pPx = v_wp * u_pxScale;
    vec2 a0 = u_p0 * u_pxScale;
    vec2 a1 = u_p1 * u_pxScale;
    vec2 a2 = u_p2 * u_pxScale;

    float bestD = 1e6;
    float bestT = 0.0;
    vec2 prevPt = a0;
    for (int i = 1; i <= 12; i++) {
      float tB = float(i) / 12.0;
      vec2 curPt = qbez(a0, a1, a2, tB);
      vec2 seg = curPt - prevPt;
      float slen2 = dot(seg, seg) + 1e-8;
      float proj = clamp(dot(pPx - prevPt, seg) / slen2, 0.0, 1.0);
      float d = length(pPx - (prevPt + proj * seg));
      if (d < bestD) {
        bestD = d;
        bestT = (float(i - 1) + proj) / 12.0;
      }
      prevPt = curPt;
    }

    // Exact disjoint partition along bestT in [0, 1] -> zero frame-boundary seams on ink strokes!
    if (bestT < u_revealRange.x || (u_revealRange.y < 0.999 && bestT >= u_revealRange.y)) discard;

    float hw = max(1.25, mix(u_widths.x, u_widths.y, bestT) * u_pxScale);
    if (bestD > hw + 9.0) discard;

    float nMid = vnoise(v_wp * 56.0 + u_seed * 0.31);
    float nHi = vnoise(v_wp * 160.0 + u_seed * 0.71);
    float nFine = vnoise(v_wp * 340.0 + u_seed * 1.17);
    float wobble = (nMid - 0.5) * 1.45 + (nHi - 0.5) * 1.35 + (nFine - 0.5) * 1.25;

    float sdCore = bestD - hw + wobble;
    float sdBleed = bestD - (hw + 2.6) + wobble * 1.45;

    float f0 = (u_fadeEnds.x > 0.01) ? smoothstep(0.0, u_fadeEnds.x, bestT) : 1.0;
    float f1 = (u_fadeEnds.y > 0.01) ? smoothstep(0.0, u_fadeEnds.y, 1.0 - bestT) : 1.0;
    float fade = f0 * f1;

    float coreMask = 1.0 / (1.0 + exp(clamp(sdCore / 0.55, -14.0, 14.0)));
    float bleedMask = (1.0 / (1.0 + exp(clamp(sdBleed / 1.85, -14.0, 14.0)))) * (1.0 - coreMask * 0.72);

    // Capillary edge-pooling ring + organic wet-ink concentration & bristle tooth
    float edgePool = exp(-pow((bestD - hw * 0.76) / max(hw * 0.36, 1.0), 2.0)) * 0.36;
    float inkConc = (0.48 + 0.62 * nMid + 0.32 * nHi + edgePool) * (0.72 + 0.36 * nFine);
    float inkThick = coreMask * inkConc * fade * u_opacityScale;

    // Beer-Lambert optical absorption (thin edges translucent smoky wash, dense center velvet jet ink!)
    float inkAlpha = clamp(1.0 - exp(-inkThick * 3.2), 0.0, 0.96);
    float haloAlpha = clamp(bleedMask * 0.28 * fade * u_opacityScale * (0.45 + 0.65 * nHi), 0.0, 0.45);
    float alpha = clamp(max(inkAlpha, haloAlpha), 0.0, 0.96);
    if (alpha < 0.008) discard;

    float deepMix = clamp((inkThick - 0.25) / 0.65, 0.0, 1.0);
    vec3 washInk = clamp(u_color + vec3(0.13, 0.14, 0.16), 0.0, 1.0);
    vec3 deepInk = u_color * 0.58;
    vec3 inkCol = mix(washInk, deepInk, deepMix);

    // Wet ink sinks gently into impasto ridges beneath while leaving a delicate satin sheen in dense pools
    float hA = alpha * 0.06;
    float inkGloss = mix(0.06, 0.24, clamp((inkAlpha - 0.40) / 0.55, 0.0, 1.0));

    outColor = vec4(inkCol * alpha, alpha);
    outHeight = vec4(inkAlpha * 0.055, inkGloss * hA, 0.0, hA);
  }`;

  // Photorealistic Grazing Studio Lighting + 3-Tap Micro-Cast-Shadows + Obvious Museum Mat Rim
  const FS_DISPLAY_OIL = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;

  uniform sampler2D u_colorTex;
  uniform sampler2D u_heightTex;
  uniform vec2 u_texel;
  uniform float u_panoAspect;
  uniform int u_screen;
  uniform int u_screens;
  uniform vec3 u_frameColor;
  uniform float u_showBezel;
  uniform float u_time;

  void main() {
    // Crisp, unmistakable museum passe-partout / gallery rim (equal physical width on all 4 outer sides!)
    float monAspect = max(u_panoAspect / float(u_screens), 0.35);
    float borderV = 0.036;
    float borderH = borderV / monAspect;
    bool hasLeftRim = (u_screen == 0);
    bool hasRightRim = (u_screen == u_screens - 1);

    bool onOuterLeft = hasLeftRim && (v_uv.x < borderH);
    bool onOuterRight = hasRightRim && (v_uv.x > 1.0 - borderH);
    bool onOuterTopBot = (v_uv.y < borderV) || (v_uv.y > 1.0 - borderV);

    if (onOuterLeft || onOuterRight || onOuterTopBot) {
      float dx = onOuterLeft ? (borderH - v_uv.x) : (onOuterRight ? (v_uv.x - (1.0 - borderH)) : 1.0);
      float dy = (v_uv.y < borderV) ? (borderV - v_uv.y) : ((v_uv.y > 1.0 - borderV) ? (v_uv.y - (1.0 - borderV)) : 1.0);
      // Distance in vertical-height units from the mat inner opening cut
      float cutDist = min(dx * monAspect, dy);
      // Crisp 2px warm-grey recessed bevel right along the mat cut!
      float bevelPx = 2.2 * u_texel.y;
      float bevelMask = 1.0 - smoothstep(bevelPx * 0.45, bevelPx * 1.4, cutDist);
      // Subtle warm parchment tonal shading on outer gallery mat
      vec3 matCol = u_frameColor * (1.0 - bevelMask * 0.19);
      fragColor = vec4(clamp(matCol, 0.0, 1.0), 1.0);
      return;
    }

    float u0 = hasLeftRim ? borderH : 0.0;
    float u1 = hasRightRim ? (1.0 - borderH) : 1.0;
    vec2 paintUv = vec2((v_uv.x - u0) / (u1 - u0), (v_uv.y - borderV) / (1.0 - 2.0 * borderV));

    vec3 baseRgb = texture(u_colorTex, paintUv).rgb;
    vec4 hSample = texture(u_heightTex, paintUv);
    float hC = hSample.r;
    float gloss = hSample.g;

    vec2 t = u_texel;
    float hTL = texture(u_heightTex, paintUv + vec2(-t.x,  t.y)).r;
    float hT  = texture(u_heightTex, paintUv + vec2( 0.0,  t.y)).r;
    float hTR = texture(u_heightTex, paintUv + vec2( t.x,  t.y)).r;
    float hL  = texture(u_heightTex, paintUv + vec2(-t.x,  0.0)).r;
    float hR  = texture(u_heightTex, paintUv + vec2( t.x,  0.0)).r;
    float hBL = texture(u_heightTex, paintUv + vec2(-t.x, -t.y)).r;
    float hB  = texture(u_heightTex, paintUv + vec2( 0.0, -t.y)).r;
    float hBR = texture(u_heightTex, paintUv + vec2( t.x, -t.y)).r;

    float dHx = (hTR + 2.0 * hR + hBR) - (hTL + 2.0 * hL + hBL);
    float dHy = (hTL + 2.0 * hT + hTR) - (hBL + 2.0 * hB + hBR);

    float strength = 0.52;
    vec3 N = normalize(vec3(-dHx * strength, -dHy * strength, 1.0));

    // Gentle living gallery sunlight sway (impasto ridges breathe softly as light drifts!)
    float swayX = sin(u_time * 0.22) * 0.14;
    float swayY = cos(u_time * 0.17) * 0.10;
    vec3 L = normalize(vec3(-0.74 + swayX, 0.45 + swayY, 0.50));
    vec3 V = vec3(0.0, 0.0, 1.0);
    vec3 H = normalize(L + V);

    float ndotl = dot(N, L);

    // 3-tap horizon micro-cast-shadow aligned with drifting upper-left light
    vec2 lStep = normalize(L.xy) * t;
    float s1 = texture(u_heightTex, paintUv + lStep * 1.4).r - hC;
    float s2 = texture(u_heightTex, paintUv + lStep * 2.8).r - hC;
    float s4 = texture(u_heightTex, paintUv + lStep * 4.8).r - hC;
    float occ = clamp(max(s1, max(s2 * 0.65, s4 * 0.35)), 0.0, 0.50);
    float castShadow = 1.0 - occ * 0.16;

    float shade = clamp((ndotl - 0.50) * 0.46, -0.15, 0.16);
    vec3 lit = baseRgb;
    if (shade > 0.0) {
      lit += vec3(1.0, 0.99, 0.96) * shade * 0.30;
    } else {
      lit *= (1.0 + shade * vec3(0.82, 0.85, 0.90));
    }
    lit *= castShadow;

    float spec = pow(max(dot(N, H), 0.0), 24.0) * gloss * 0.08;
    lit += vec3(1.0, 0.99, 0.96) * spec;

    // Recessed gallery mat drop shadow cast onto canvas edge (stronger on top & outer-left!)
    float distTopPx = (1.0 - paintUv.y) / max(t.y, 1e-5);
    float distBotPx = paintUv.y / max(t.y, 1e-5);
    float distLeftPx = hasLeftRim ? (paintUv.x / max(t.x, 1e-5)) : 999.0;
    float distRightPx = hasRightRim ? ((1.0 - paintUv.x) / max(t.x, 1e-5)) : 999.0;

    float matShadow = 1.0;
    matShadow *= 1.0 - 0.17 * exp(-distTopPx * 0.36);
    matShadow *= 1.0 - 0.17 * exp(-distLeftPx * 0.36);
    matShadow *= 1.0 - 0.06 * exp(-distBotPx * 0.45);
    matShadow *= 1.0 - 0.06 * exp(-distRightPx * 0.45);
    lit *= matShadow;

    if (u_showBezel > 0.5 && (v_uv.x < 0.003 || v_uv.x > 0.997)) {
      lit = mix(lit, vec3(1.0, 0.2, 0.0), 0.85);
    }

    fragColor = vec4(clamp(lit, 0.0, 1.0), 1.0);
  }`;

  const progClear = createProgram(VS_QUAD, FS_CLEAR);
  const progFilbert = createProgram(VS_BBOX, FS_FILBERT);
  const progCharcoal = createProgram(VS_BBOX, FS_CHARCOAL);
  const progDisplay = createProgram(VS_QUAD, FS_DISPLAY_OIL);

  // Cache uniform locations once (zero per-stroke WebGL string lookups!)
  const locF = {
    bbox: gl.getUniformLocation(progFilbert, "u_bbox"),
    sliceX: gl.getUniformLocation(progFilbert, "u_sliceX"),
    pxScale: gl.getUniformLocation(progFilbert, "u_pxScale"),
    center: gl.getUniformLocation(progFilbert, "u_center"),
    angle: gl.getUniformLocation(progFilbert, "u_angle"),
    size: gl.getUniformLocation(progFilbert, "u_size"),
    color: gl.getUniformLocation(progFilbert, "u_color"),
    thick: gl.getUniformLocation(progFilbert, "u_thick"),
    opacity: gl.getUniformLocation(progFilbert, "u_opacity"),
    gloss: gl.getUniformLocation(progFilbert, "u_gloss"),
    edgeSoftPx: gl.getUniformLocation(progFilbert, "u_edgeSoftPx"),
    phase: gl.getUniformLocation(progFilbert, "u_phase"),
    seed: gl.getUniformLocation(progFilbert, "u_seed"),
    revealRange: gl.getUniformLocation(progFilbert, "u_revealRange"),
  };

  const locC = {
    bbox: gl.getUniformLocation(progCharcoal, "u_bbox"),
    sliceX: gl.getUniformLocation(progCharcoal, "u_sliceX"),
    pxScale: gl.getUniformLocation(progCharcoal, "u_pxScale"),
    p0: gl.getUniformLocation(progCharcoal, "u_p0"),
    p1: gl.getUniformLocation(progCharcoal, "u_p1"),
    p2: gl.getUniformLocation(progCharcoal, "u_p2"),
    widths: gl.getUniformLocation(progCharcoal, "u_widths"),
    color: gl.getUniformLocation(progCharcoal, "u_color"),
    fadeEnds: gl.getUniformLocation(progCharcoal, "u_fadeEnds"),
    opacityScale: gl.getUniformLocation(progCharcoal, "u_opacityScale"),
    seed: gl.getUniformLocation(progCharcoal, "u_seed"),
    revealRange: gl.getUniformLocation(progCharcoal, "u_revealRange"),
  };

  const locD = {
    colorTex: gl.getUniformLocation(progDisplay, "u_colorTex"),
    heightTex: gl.getUniformLocation(progDisplay, "u_heightTex"),
    texel: gl.getUniformLocation(progDisplay, "u_texel"),
    panoAspect: gl.getUniformLocation(progDisplay, "u_panoAspect"),
    screen: gl.getUniformLocation(progDisplay, "u_screen"),
    screens: gl.getUniformLocation(progDisplay, "u_screens"),
    frameColor: gl.getUniformLocation(progDisplay, "u_frameColor"),
    showBezel: gl.getUniformLocation(progDisplay, "u_showBezel"),
    time: gl.getUniformLocation(progDisplay, "u_time"),
  };

  // ── Single Persistent 2-MRT Canvas FBO (Zero Ping-Pong Overhead!) ──────────
  let simW = 1440;
  let simH = 900;
  let monitorAspect = 1.6;
  let panoAspect = 1.6;
  let sliceX0 = 0.0;
  let sliceX1 = 1.6;

  function makeTex(w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, FBO_INTERNAL, w, h, 0, gl.RGBA, FBO_TYPE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  let canvasFBO = null;

  function allocateBuffers() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
    canvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
    monitorAspect = canvas.width / Math.max(1, canvas.height);
    panoAspect = monitorAspect * totalScreens;
    sliceX0 = screenIndex * monitorAspect;
    sliceX1 = (screenIndex + 1) * monitorAspect;

    const targetH = clamp(canvas.height, 840, 1200);
    const targetW = Math.max(640, Math.round(targetH * monitorAspect));
    if (!canvasFBO || simW !== targetW || simH !== targetH) {
      if (canvasFBO) {
        gl.deleteFramebuffer(canvasFBO.fbo);
        gl.deleteTexture(canvasFBO.colorTex);
        gl.deleteTexture(canvasFBO.heightTex);
      }
      simW = targetW;
      simH = targetH;
      const colorTex = makeTex(simW, simH);
      const heightTex = makeTex(simW, simH);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colorTex, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, heightTex, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      canvasFBO = { fbo, colorTex, heightTex };
    }
  }

  function clearCanvas(pal, seed) {
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, canvasFBO.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.useProgram(progClear);
    gl.uniform2f(gl.getUniformLocation(progClear, "u_sliceX"), sliceX0, sliceX1);
    gl.uniform3fv(gl.getUniformLocation(progClear, "u_ground0"), pal.ground[0]);
    gl.uniform3fv(gl.getUniformLocation(progClear, "u_ground1"), pal.ground[1]);
    gl.uniform1f(gl.getUniformLocation(progClear, "u_seed"), (seed % 997) * 0.37);
    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  // Batched ultra-fast stroke deposition directly onto canvasFBO via hardware blending!
  function beginStrokeBatch() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, canvasFBO.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(quadVAO);
  }

  let boundProg = null;

  function drawOpInBatch(op, tStart, tEnd, seedF) {
    if (op.bbox[2] < sliceX0 || op.bbox[0] > sliceX1) return;

    if (op.kind === "filbert") {
      if (boundProg !== progFilbert) {
        gl.useProgram(progFilbert);
        gl.uniform2f(locF.sliceX, sliceX0, sliceX1);
        gl.uniform1f(locF.pxScale, simH);
        gl.uniform1f(locF.seed, seedF);
        boundProg = progFilbert;
      }
      gl.uniform4f(locF.bbox, op.bbox[0], op.bbox[1], op.bbox[2], op.bbox[3]);
      gl.uniform2f(locF.center, op.cx, op.cy);
      gl.uniform1f(locF.angle, op.angle);
      gl.uniform2f(locF.size, op.hl, op.hw);
      gl.uniform3fv(locF.color, op.col);
      gl.uniform1f(locF.thick, op.thick);
      gl.uniform1f(locF.opacity, op.opacity);
      gl.uniform1f(locF.gloss, op.gloss);
      gl.uniform1f(locF.edgeSoftPx, op.edgeSoftPx);
      gl.uniform1f(locF.phase, op.phase);
      gl.uniform2f(locF.revealRange, tStart, tEnd);
    } else {
      if (boundProg !== progCharcoal) {
        gl.useProgram(progCharcoal);
        gl.uniform2f(locC.sliceX, sliceX0, sliceX1);
        gl.uniform1f(locC.pxScale, simH);
        gl.uniform1f(locC.seed, seedF);
        boundProg = progCharcoal;
      }
      gl.uniform4f(locC.bbox, op.bbox[0], op.bbox[1], op.bbox[2], op.bbox[3]);
      gl.uniform2f(locC.p0, op.p0[0], op.p0[1]);
      gl.uniform2f(locC.p1, op.p1[0], op.p1[1]);
      gl.uniform2f(locC.p2, op.p2[0], op.p2[1]);
      gl.uniform2f(locC.widths, op.w0, op.w1);
      gl.uniform3fv(locC.color, op.col);
      gl.uniform2f(locC.fadeEnds, op.fade0, op.fade1);
      gl.uniform1f(locC.opacityScale, op.opacityScale);
      gl.uniform2f(locC.revealRange, tStart, tEnd);
    }

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  function endStrokeBatch() {
    gl.disable(gl.BLEND);
    boundProg = null;
  }

  function makeFilbert(cx, cy, angle, hl, hw, col, opts) {
    const ca = Math.abs(Math.cos(angle));
    const sa = Math.abs(Math.sin(angle));
    const extX = ca * hl + sa * hw + 0.014;
    const extY = sa * hl + ca * hw + 0.014;
    return {
      kind: "filbert",
      cx, cy, angle, hl, hw, col,
      bbox: [cx - extX, cy - extY, cx + extX, cy + extY],
      thick: opts && opts.thick != null ? opts.thick : 0.52,
      opacity: opts && opts.opacity != null ? opts.opacity : 0.95,
      gloss: opts && opts.gloss != null ? opts.gloss : 0.28,
      edgeSoftPx: opts && opts.edgeSoftPx != null ? opts.edgeSoftPx : 0.65,
      phase: opts && opts.phase != null ? opts.phase : 0.0,
      stage: opts && opts.stage != null ? opts.stage : 1,
    };
  }

  function makeCharcoal(p0, p1, p2, w0, w1, col, opts) {
    const pad = Math.max(w0, w1) * 3.6 + 0.016;
    return {
      kind: "charcoal",
      p0, p1, p2, w0, w1, col,
      bbox: [
        Math.min(p0[0], p1[0], p2[0]) - pad,
        Math.min(p0[1], p1[1], p2[1]) - pad,
        Math.max(p0[0], p1[0], p2[0]) + pad,
        Math.max(p0[1], p1[1], p2[1]) + pad,
      ],
      fade0: opts && opts.fade0 != null ? opts.fade0 : 0.0,
      fade1: opts && opts.fade1 != null ? opts.fade1 : 0.0,
      opacityScale: opts && opts.opacityScale != null ? opts.opacityScale : 1.0,
      stage: opts && opts.stage != null ? opts.stage : 2,
    };
  }

  function emitOrganicGround(out, pal, rng) {
    const nBg = Math.round(170 * Math.max(1.0, panoAspect));
    for (let i = 0; i < nBg; i++) {
      const gx = rng() * panoAspect;
      const gy = rng();
      const horiz = rng() < 0.52;
      const ang = (horiz ? 0.0 : Math.PI * 0.5) + (rng() - 0.5) * 0.08;
      const hl = 0.045 + 0.095 * rng();
      const hw = 0.018 + 0.022 * rng();
      const col = jitterColor(pick(pal.ground, rng), rng, 0.022);
      out.push(makeFilbert(gx, gy, ang, hl, hw, col, {
        thick: 0.34 + 0.24 * rng(),
        opacity: 0.76 + 0.16 * rng(),
        gloss: 0.22,
        edgeSoftPx: 1.4,
        phase: rng() * 6.283,
        stage: 0,
      }));
    }
  }

  // ── MODE 0: Cubist Grid + Apple-Tree Arches (Exact 1:1 port of verified v5!) ─
  function buildCubistGridScene(pal, seed) {
    const rng = makeRng(seed);
    const ops = [];
    const revisions = []; // Subtle living touch-ups painted during the hold phase!

    emitOrganicGround(ops, pal, rng);

    const marginX = Math.max(0.045, panoAspect * 0.038);
    const marginY = 0.045;
    const innerW = panoAspect - 2 * marginX;
    const innerH = 1.0 - 2 * marginY;

    function interiorWeight(x, y) {
      const nx = (x - panoAspect * 0.5) / (panoAspect * 0.47);
      const ny = (y - 0.5) / 0.47;
      const r = Math.pow(Math.pow(Math.abs(nx), 3.2) + Math.pow(Math.abs(ny), 3.2), 1.0 / 3.2);
      const wob = Math.sin(x * 11.3 + 0.7) * Math.cos(y * 9.7 + 1.2) * 0.09;
      return clamp(1.15 - (r + wob), 0.0, 1.0);
    }

    const cells = [];

    function subdiv(x, y, w, h, d) {
      const cx = x + 0.5 * w;
      const cy = y + 0.5 * h;
      const iw = interiorWeight(cx, cy);
      const target = lerp(0.072, 0.038, iw);
      const canX = w > target * 1.48;
      const canY = h > target * 1.48;
      const must = w > 0.115 || h > 0.115;

      if (!must && (d >= 6 || (!canX && !canY))) {
        cells.push({ x, y, w, h, cx, cy, iw });
        return;
      }
      if (!must && d >= 2 && w < 0.095 && h < 0.095 && rng() < 0.18) {
        cells.push({ x, y, w, h, cx, cy, iw });
        return;
      }

      let splitV;
      if (canX && !canY) splitV = true;
      else if (!canX && canY) splitV = false;
      else if (Math.abs(w - h) > 0.01) splitV = w > h * 1.18;
      else splitV = rng() < 0.5;

      const rat = 0.34 + 0.32 * rng();
      if (splitV) {
        subdiv(x, y, w * rat, h, d + 1);
        subdiv(x + w * rat, y, w * (1 - rat), h, d + 1);
      } else {
        subdiv(x, y, w, h * rat, d + 1);
        subdiv(x, y + h * rat, w, h * (1 - rat), d + 1);
      }
    }

    const cols = Math.max(3, Math.round(innerW / 0.30));
    const rows = 3;
    const xs = [marginX];
    for (let c = 1; c < cols; c++) xs.push(marginX + (c / cols) * innerW + (rng() - 0.5) * 0.04);
    xs.push(marginX + innerW);

    const ys = [marginY];
    for (let r = 1; r < rows; r++) ys.push(marginY + (r / rows) * innerH + (rng() - 0.5) * 0.04);
    ys.push(marginY + innerH);

    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        subdiv(xs[c], ys[r], xs[c + 1] - xs[c], ys[r + 1] - ys[r], 0);
      }
    }

    // Stage 1: Crisp, interwoven ochre / ivory / dove-grey oil facets (spiraling outward from center!)
    const midX = panoAspect * 0.5;
    cells.sort((a, b) => Math.hypot(a.cx - midX, a.cy - 0.5) - Math.hypot(b.cx - midX, b.cy - 0.5));

    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const wb = fbm2(c.cx * 4.4 + 2.1, c.cy * 4.4 + 3.7, seed + 77) + (c.iw > 0.28 ? 0.06 : -0.24) + (rng() - 0.5) * 0.28;
      const lb = fbm2(c.cx * 5.6 + 8.3, c.cy * 5.6 + 1.9, seed + 149) + (rng() - 0.5) * 0.24;

      let baseCol;
      if (wb > 0.56 && c.iw > 0.14) baseCol = pick(pal.warm, rng);
      else if (lb > 0.60 && c.iw > 0.16) baseCol = pick(pal.light, rng);
      else if (c.iw < 0.18) baseCol = pick(pal.ground, rng);
      else if (rng() < 0.12) baseCol = pick(pal.dark, rng);
      else baseCol = pick(pal.cool, rng);
      c.baseCol = baseCol;

      const horiz = Math.abs(c.w - c.h) > 0.008 ? c.w > c.h * 1.10 : rng() < 0.50;
      if (horiz) {
        const nSt = Math.max(1, Math.min(3, Math.round(c.h / 0.024)));
        const step = c.h / nSt;
        for (let ri = 0; ri < nSt; ri++) {
          const py = c.y + (ri + 0.5) * step + (rng() - 0.5) * 0.004;
          const hl = c.w * 0.54 + 0.002 + 0.014 * rng();
          const hw = clamp(step * 0.68, 0.012, 0.024);
          ops.push(makeFilbert(
            c.cx + (rng() - 0.5) * 0.016, py,
            (rng() - 0.5) * 0.05,
            hl, hw, jitterColor(baseCol, rng, 0.020), {
              thick: 0.42 + 0.26 * rng(),
              opacity: 0.96,
              gloss: 0.28,
              edgeSoftPx: 0.62,
              phase: rng() * 6.283,
              stage: 1,
            }
          ));
        }
      } else {
        const nSt = Math.max(1, Math.min(3, Math.round(c.w / 0.024)));
        const step = c.w / nSt;
        for (let ci = 0; ci < nSt; ci++) {
          const px = c.x + (ci + 0.5) * step + (rng() - 0.5) * 0.004;
          const hl = c.h * 0.54 + 0.002 + 0.014 * rng();
          const hw = clamp(step * 0.68, 0.012, 0.024);
          ops.push(makeFilbert(
            px, c.cy + (rng() - 0.5) * 0.016,
            Math.PI * 0.5 + (rng() - 0.5) * 0.05,
            hl, hw, jitterColor(baseCol, rng, 0.020), {
              thick: 0.42 + 0.26 * rng(),
              opacity: 0.96,
              gloss: 0.28,
              edgeSoftPx: 0.62,
              phase: rng() * 6.283,
              stage: 1,
            }
          ));
        }
      }
    }

    // Stage 2: Slender, airy, open Mondrian charcoal scaffolding + rare tangent circular arches
    const lineOps = [];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (c.iw < 0.06) continue;

      const hw = (0.0021 + 0.0010 * rng()) * (c.iw > 0.35 ? 1.0 : 0.85);
      const keep = Math.min(0.76, 0.24 + 0.58 * c.iw);
      const opSc = Math.min(1.0, 0.42 + 0.78 * c.iw);

      let skipTop = false;
      let skipBot = false;
      if (c.iw > 0.26 && c.w > 0.036 && c.w < 0.095 && c.h > 0.036 && c.h < 0.115 && rng() < 0.048) {
        const rArch = Math.min(c.w * 0.5, c.h * 0.58);
        if (rng() < 0.52) {
          const ySp = c.y + rArch;
          lineOps.push(makeCharcoal([c.x, ySp], [c.x, c.y], [c.cx, c.y], hw, hw, pal.ink, { opacityScale: opSc }));
          lineOps.push(makeCharcoal([c.cx, c.y], [c.x + c.w, c.y], [c.x + c.w, ySp], hw, hw, pal.ink, { opacityScale: opSc }));
          skipTop = true;
        } else {
          const ySp = c.y + c.h - rArch;
          lineOps.push(makeCharcoal([c.x, ySp], [c.x, c.y + c.h], [c.cx, c.y + c.h], hw, hw, pal.ink, { opacityScale: opSc }));
          lineOps.push(makeCharcoal([c.cx, c.y + c.h], [c.x + c.w, c.y + c.h], [c.x + c.w, ySp], hw, hw, pal.ink, { opacityScale: opSc }));
          skipBot = true;
        }
      }

      if (!skipTop && rng() < keep) {
        const trimL = rng() < 0.28 ? rng() * 0.22 * c.w : 0.0;
        const trimR = rng() < 0.28 ? rng() * 0.22 * c.w : 0.0;
        const fL = interiorWeight(c.x, c.y) < 0.22 ? 0.42 : (trimL > 0 ? 0.12 : 0.0);
        const fR = interiorWeight(c.x + c.w, c.y) < 0.22 ? 0.42 : (trimR > 0 ? 0.12 : 0.0);
        const xA = c.x + trimL;
        const xB = c.x + c.w - trimR;
        if (xB - xA > 0.012) {
          lineOps.push(makeCharcoal([xA, c.y], [0.5 * (xA + xB), c.y], [xB, c.y], hw, hw, pal.ink, { fade0: fL, fade1: fR, opacityScale: opSc }));
        }
      }

      if (rng() < keep) {
        const trimT = rng() < 0.28 ? rng() * 0.22 * c.h : 0.0;
        const trimB = rng() < 0.28 ? rng() * 0.22 * c.h : 0.0;
        const fT = interiorWeight(c.x, c.y) < 0.22 ? 0.42 : (trimT > 0 ? 0.12 : 0.0);
        const fB = interiorWeight(c.x, c.y + c.h) < 0.22 ? 0.42 : (trimB > 0 ? 0.12 : 0.0);
        const yA = c.y + trimT;
        const yB = c.y + c.h - trimB;
        if (yB - yA > 0.012) {
          lineOps.push(makeCharcoal([c.x, yA], [c.x, 0.5 * (yA + yB)], [c.x, yB], hw, hw, pal.ink, { fade0: fT, fade1: fB, opacityScale: opSc }));
        }
      }

      if (!skipBot && c.iw > 0.30 && rng() < 0.32) {
        lineOps.push(makeCharcoal([c.x, c.y + c.h], [c.cx, c.y + c.h], [c.x + c.w, c.y + c.h], hw, hw, pal.ink, { opacityScale: opSc }));
      }
      if (c.iw > 0.30 && rng() < 0.30) {
        lineOps.push(makeCharcoal([c.x + c.w, c.y], [c.x + c.w, c.cy], [c.x + c.w, c.y + c.h], hw, hw, pal.ink, { opacityScale: opSc }));
      }

      if (c.iw > 0.16 && c.w > 0.040 && rng() < 0.26) {
        const ty = c.y + c.h * (0.28 + 0.44 * rng());
        const tl = c.w * (0.28 + 0.34 * rng());
        lineOps.push(makeCharcoal([c.cx - 0.5 * tl, ty], [c.cx, ty], [c.cx + 0.5 * tl, ty], hw * 0.90, hw * 0.90, pal.ink, { fade0: 0.18, fade1: 0.18, opacityScale: opSc }));
      }
      if (c.iw > 0.16 && c.h > 0.040 && rng() < 0.20) {
        const tx = c.x + c.w * (0.28 + 0.44 * rng());
        const tl = c.h * (0.28 + 0.30 * rng());
        lineOps.push(makeCharcoal([tx, c.cy - 0.5 * tl], [tx, c.cy], [tx, c.cy + 0.5 * tl], hw * 0.90, hw * 0.90, pal.ink, { fade0: 0.18, fade1: 0.18, opacityScale: opSc }));
      }
    }

    lineOps.sort((a, b) => a.p0[0] - b.p0[0]);
    ops.push(...lineOps);

    // Living artist touch-up revisions painted gently during the hold period!
    for (let i = 0; i < 14; i++) {
      const c = pick(cells, rng);
      if (c.iw < 0.25) continue;
      const horiz = c.w > c.h;
      const col = jitterColor(rng() < 0.5 ? c.baseCol : (rng() < 0.5 ? pick(pal.warm, rng) : pick(pal.light, rng)), rng, 0.025);
      revisions.push(makeFilbert(
        c.cx + (rng() - 0.5) * c.w * 0.25,
        c.cy + (rng() - 0.5) * c.h * 0.25,
        (horiz ? 0.0 : Math.PI * 0.5) + (rng() - 0.5) * 0.05,
        (horiz ? c.w : c.h) * 0.42,
        clamp((horiz ? c.h : c.w) * 0.34, 0.010, 0.020),
        col,
        { thick: 0.52, opacity: 0.86, gloss: 0.30, edgeSoftPx: 0.65, phase: rng() * 6.283, stage: 3 }
      ));
    }

    return { ops, revisions };
  }

  // ── MODE 1: Abstract Flowering Appletree (1912, Gemeentemuseum Den Haag) ───
  // Interlocking sweeping J-curves, top-center U-cradles, varied-scale open bowls/domes/crescents,
  // golden-ochre heart & T-crossbars, and wet-into-wet impasto veiling — spanning 1 or 2+ monitors!
  function qbezPt(p0, p1, p2, t) {
    const mt = 1.0 - t;
    return [
      mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
      mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
    ];
  }

  function qbezTan(p0, p1, p2, t) {
    const dx = 2 * (1 - t) * (p1[0] - p0[0]) + 2 * t * (p2[0] - p1[0]);
    const dy = 2 * (1 - t) * (p1[1] - p0[1]) + 2 * t * (p2[1] - p1[1]);
    return Math.atan2(dy, dx);
  }

  function buildAppleTreeScene(pal, seed) {
    const rng = makeRng(seed);
    const ops = [];
    const arcs = [];
    const revisions = [];

    const pLilac = pal.cool;
    const pAqua = pal.aqua || pal.cool;
    const pOchre = pal.warm;
    const pTaupe = pal.dark;
    const pLight = pal.light;

    function getPalGroup(name) {
      if (name === "aqua") return pAqua;
      if (name === "ochre") return pOchre;
      if (name === "taupe") return pTaupe;
      if (name === "light") return pLight;
      return pLilac;
    }

    function addArc(p0, p1, p2, w0, wMid, w1, opts) {
      const f0 = opts && opts.fade0 != null ? opts.fade0 : 0.06;
      const f1 = opts && opts.fade1 != null ? opts.fade1 : 0.06;
      const opSc = opts && opts.opSc != null ? opts.opSc : 0.95;
      const stage = opts && opts.stage != null ? opts.stage : 2;
      const q0 = [0.5 * (p0[0] + p1[0]), 0.5 * (p0[1] + p1[1])];
      const q1 = [0.5 * (p1[0] + p2[0]), 0.5 * (p1[1] + p2[1])];
      const mid = [0.5 * (q0[0] + q1[0]), 0.5 * (q0[1] + q1[1])];
      arcs.push(makeCharcoal(p0, q0, mid, w0, wMid, pal.ink, { fade0: f0, fade1: 0.0, opacityScale: opSc, stage }));
      arcs.push(makeCharcoal(mid, q1, p2, wMid, w1, pal.ink, { fade0: 0.0, fade1: f1, opacityScale: opSc, stage }));
    }

    function fillCurvedRegion(dest, pL, pTop, pBot, pR, col, nRows, nCols, opacity, stage) {
      const chord = Math.hypot(pR[0] - pL[0], pR[1] - pL[1]);
      for (let ri = 0; ri < nRows; ri++) {
        const v = (ri + 0.5) / nRows;
        const shadeShift = (v - 0.5) * 0.065;
        for (let ci = 0; ci < nCols; ci++) {
          const u = 0.13 + 0.74 * ((ci + 0.5) / nCols);
          const tp = qbezPt(pL, pTop, pR, u);
          const bp = qbezPt(pL, pBot, pR, u);
          const cx = tp[0] * (1 - v) + bp[0] * v + (rng() - 0.5) * 0.008;
          const cy = tp[1] * (1 - v) + bp[1] * v + (rng() - 0.5) * 0.008;
          const spanH = Math.hypot(bp[0] - tp[0], bp[1] - tp[1]);
          if (spanH < 0.008) continue;
          const angT = qbezTan(pL, pTop, pR, u);
          const angB = qbezTan(pL, pBot, pR, u);
          const da = ((((angB - angT) + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
          const ang = angT + da * v + (rng() - 0.5) * 0.09;
          const hl = clamp((chord / nCols) * (0.58 + 0.18 * rng()), 0.018, 0.075);
          const hw = clamp((spanH / nRows) * 0.68 + 0.004, 0.010, 0.032);
          const cMod = [
            clamp(col[0] + shadeShift, 0, 1),
            clamp(col[1] + shadeShift, 0, 1),
            clamp(col[2] + shadeShift, 0, 1),
          ];
          dest.push(makeFilbert(cx, cy, ang, hl, hw, jitterColor(cMod, rng, 0.022), {
            thick: 0.44 + 0.28 * rng(),
            opacity,
            gloss: 0.26,
            edgeSoftPx: 0.78,
            phase: rng() * 6.283,
            stage,
          }));
        }
      }
    }

    // Determine tree hearts (1 monumental crown on single screen; 1 harmonized crown per display + seamless bridge on multi-screen)
    const hearts = [];
    const unitSpan = totalScreens === 1 ? panoAspect : monitorAspect;
    for (let s = 0; s < totalScreens; s++) {
      hearts.push((s + 0.49 + (rng() - 0.5) * 0.035) * unitSpan);
    }

    // Stage 0: Atmospheric Cubist tonal underpainting (softly blended hearts, zero boxy gaps!)
    const nUnder = Math.round(230 * Math.max(1.0, panoAspect));
    for (let i = 0; i < nUnder; i++) {
      const gx = rng() * panoAspect;
      const gy = rng();
      let nearCx = hearts[0];
      for (let h = 1; h < hearts.length; h++) {
        if (Math.abs(gx - hearts[h]) < Math.abs(gx - nearCx)) nearCx = hearts[h];
      }
      const dxC = (gx - nearCx) / (unitSpan * 0.5);
      const distCore = Math.hypot((gx - nearCx) / 0.19, (gy - 0.49) / 0.16);
      let col;
      if (distCore < 0.85 && rng() < 0.42) col = pick(pOchre, rng);
      else if (gy < 0.35) col = pick(rng() < 0.30 ? pLight : pLilac, rng);
      else if (gy >= 0.33 && gy < 0.44 && Math.abs(dxC) > 0.30 && rng() < 0.36) col = pick(pAqua, rng);
      else if (gy > 0.76 && rng() < 0.46) col = pick(rng() < 0.50 ? pAqua : pTaupe, rng);
      else if (gy >= 0.44 && rng() < 0.56) col = pick(pTaupe, rng);
      else col = pick(pLilac, rng);

      const flowAng = dxC * (gy < 0.45 ? -0.30 : 0.20) + (rng() - 0.5) * 0.40;
      ops.push(makeFilbert(gx, gy, flowAng, 0.055 + 0.095 * rng(), 0.022 + 0.026 * rng(), jitterColor(col, rng, 0.022), {
        thick: 0.34 + 0.22 * rng(),
        opacity: 0.84,
        gloss: 0.22,
        edgeSoftPx: 1.35,
        phase: rng() * 6.283,
        stage: 0,
      }));
    }

    const stage1Ops = [];

    function emitCanopyForm(cx, cy, halfW, tilt, formType, col, wScale) {
      const dx = Math.cos(tilt) * halfW;
      const dy = Math.sin(tilt) * halfW;
      const pL = [cx - dx, cy - dy];
      const pR = [cx + dx, cy + dy];
      const nx = -Math.sin(tilt);
      const ny = Math.cos(tilt);
      const asym = (rng() - 0.5) * halfW * 0.45;

      if (formType === "crescent_up") {
        const dTop = -(0.005 + 0.032 * rng());
        const dBot = 0.088 + 0.062 * rng();
        const pTop = [cx + asym * 0.6 - nx * dTop, cy - ny * dTop];
        const pBot = [cx + asym + nx * dBot, cy + ny * dBot];
        fillCurvedRegion(stage1Ops, pL, pTop, pBot, pR, col, 3, 4, 0.92, 1);
        const w = (0.0046 + 0.0026 * rng()) * wScale;
        addArc(pL, pBot, pR, w * 0.34, w * 1.12, w * 0.34, { fade0: 0.05, fade1: 0.05, opSc: 0.96 });
        if (rng() < 0.78) {
          addArc(pL, pTop, pR, w * 0.28, w * 0.72, w * 0.30, { fade0: 0.14, fade1: 0.12, opSc: 0.86 });
        }
      } else if (formType === "dome_hill") {
        const hTop = 0.095 + 0.068 * rng();
        const hBot = 0.005 + 0.025 * rng();
        const pTop = [cx + asym - nx * hTop, cy - ny * hTop];
        const pBot = [cx - asym * 0.4 + nx * hBot, cy + ny * hBot];
        fillCurvedRegion(stage1Ops, pL, pTop, pBot, pR, col, 3, 4, 0.91, 1);
        const w = (0.0044 + 0.0026 * rng()) * wScale;
        addArc(pL, pTop, pR, w * 0.34, w * 1.06, w * 0.34, { fade0: 0.06, fade1: 0.06, opSc: 0.95 });
        if (rng() < 0.55) {
          const tA = 0.06 + 0.12 * rng();
          const tB = 0.82 + 0.14 * rng();
          const sL = [pL[0] + (pR[0] - pL[0]) * tA, pL[1] + (pR[1] - pL[1]) * tA];
          const sR = [pL[0] + (pR[0] - pL[0]) * tB, pL[1] + (pR[1] - pL[1]) * tB];
          addArc(sL, pBot, sR, w * 0.42, w * 0.78, w * 0.36, { fade0: 0.12, fade1: 0.16, opSc: 0.90 });
        }
      } else if (formType === "open_bowl") {
        const hTop = 0.015 + 0.028 * rng();
        const hBot = 0.115 + 0.070 * rng();
        const pTop = [cx - nx * hTop, cy - ny * hTop];
        const pBot = [cx + asym * 0.5 + nx * hBot, cy + ny * hBot];
        fillCurvedRegion(stage1Ops, pL, pTop, pBot, pR, col, 3, 4, 0.91, 1);
        const w = (0.0044 + 0.0026 * rng()) * wScale;
        addArc(pL, pBot, pR, w * 0.36, w * 1.05, w * 0.36, { fade0: 0.06, fade1: 0.06, opSc: 0.95 });
        if (rng() < 0.62) {
          addArc(pL, [cx, cy + 0.006], pR, w * 0.40, w * 0.72, w * 0.38, { fade0: 0.12, fade1: 0.14, opSc: 0.88 });
        }
        if (rng() < 0.72) {
          const sx = cx + (rng() - 0.5) * halfW * 0.35;
          const sy0 = pBot[1] - 0.025;
          const sy1 = Math.min(0.985, sy0 + 0.095 + 0.065 * rng());
          arcs.push(makeCharcoal([sx, sy0], [sx, 0.5 * (sy0 + sy1)], [sx, sy1], w * 0.86, w * 0.68, pal.ink, {
            fade0: 0.0, fade1: 0.14, opacityScale: 0.92, stage: 2,
          }));
        }
      } else {
        const hTop = 0.068 + 0.055 * rng();
        const hBot = 0.065 + 0.052 * rng();
        const pTop = [cx + asym - nx * hTop, cy - ny * hTop];
        const pBot = [cx - asym * 0.7 + nx * hBot, cy + ny * hBot];
        fillCurvedRegion(stage1Ops, pL, pTop, pBot, pR, col, 3, 4, 0.92, 1);
        const w = (0.0044 + 0.0024 * rng()) * wScale;
        addArc(pL, pTop, pR, w * 0.32, w * 0.98, w * 0.32, { fade0: 0.05, fade1: 0.05, opSc: 0.95 });
        addArc(pL, pBot, pR, w * 0.34, w * 1.08, w * 0.34, { fade0: 0.05, fade1: 0.05, opSc: 0.97 });
      }
    }

    const leftLayout = [
      [0.68, 0.48, 0.25,  0.18, "crescent_up", "lilac"],
      [0.32, 0.51, 0.16, -0.14, "crescent_up", "light"],
      [0.76, 0.64, 0.26, -0.26, "dome_hill",   "taupe"],
      [0.46, 0.66, 0.22, -0.22, "almond",      "taupe"],
      [0.24, 0.62, 0.17,  0.10, "dome_hill",   "taupe"],
      [0.38, 0.72, 0.20,  0.04, "crescent_up", "aqua"],
      [0.78, 0.78, 0.22, -0.12, "open_bowl",   "lilac"],
      [0.45, 0.84, 0.22,  0.05, "open_bowl",   "taupe"],
      [0.24, 0.87, 0.16,  0.12, "open_bowl",   "aqua"],
      [0.70, 0.91, 0.21, -0.04, "dome_hill",   "aqua"],
    ];
    const rightLayout = [
      [0.30, 0.46, 0.17, -0.12, "dome_hill",   "lilac"],
      [0.66, 0.44, 0.24, -0.14, "dome_hill",   "taupe"],
      [0.86, 0.41, 0.18, -0.16, "dome_hill",   "lilac"],
      [0.42, 0.56, 0.22, -0.28, "crescent_up", "aqua"],
      [0.72, 0.58, 0.24, -0.20, "dome_hill",   "aqua"],
      [0.26, 0.65, 0.19, -0.24, "almond",      "taupe"],
      [0.54, 0.71, 0.23, -0.06, "almond",      "taupe"],
      [0.82, 0.72, 0.22,  0.14, "dome_hill",   "lilac"],
      [0.38, 0.84, 0.23,  0.04, "open_bowl",   "lilac"],
      [0.72, 0.85, 0.24, -0.08, "dome_hill",   "taupe"],
      [0.86, 0.93, 0.20, -0.06, "crescent_up", "aqua"],
    ];

    const jSpecs = [
      [0.50, 0.08, 0.24, -0.02, 0.15],
      [0.51, 0.18, 0.17, -0.02, 0.22],
      [0.52, 0.27, 0.11, -0.02, 0.29],
      [0.51, 0.35, 0.07,  0.03, 0.37],
      [0.48, 0.44, 0.15,  0.24, 0.43],
    ];

    for (let hi = 0; hi < hearts.length; hi++) {
      const cx0 = hearts[hi];
      const halfSpan = unitSpan * 0.51;
      const flip = hi % 2 === 1 ? -1 : 1; // Mirror alternating crowns subtly on multi-monitor!

      // Zone 1: Upper canopy sweeping asymmetric J-curves & broad U-cradles
      for (const side of [-1, 1]) {
        for (let ji = 0; ji < jSpecs.length; ji++) {
          const [oxF, oy, ixF, iy, bellyY] = jSpecs[ji];
          const xOut = cx0 + side * (unitSpan * oxF + (rng() - 0.5) * 0.05);
          const yOut = oy + (rng() - 0.5) * 0.03;
          const xIn = cx0 + side * (unitSpan * ixF + (rng() - 0.5) * 0.04);
          const yIn = iy + (rng() - 0.5) * 0.025;
          const xCtrl = xOut * 0.40 + xIn * 0.60 + side * (rng() - 0.5) * 0.04;
          const yCtrl = bellyY + 0.065 + 0.04 * rng();
          const p0 = [xOut, yOut];
          const p1 = [xCtrl, yCtrl];
          const p2 = [xIn, yIn];
          const pL = p0[0] > p2[0] ? p2 : p0;
          const pR = p0[0] > p2[0] ? p0 : p2;

          const pTop = [0.5 * (pL[0] + pR[0]), Math.min(pL[1], pR[1]) + 0.03];
          const fcol = pick(ji === 4 && rng() < 0.72 ? pAqua : (rng() < 0.32 ? pLight : pLilac), rng);
          fillCurvedRegion(stage1Ops, pL, pTop, p1, pR, fcol, 2, 4, 0.84, 1);

          const wB = 0.0028 + 0.0022 * (ji / 4.0) + 0.0009 * rng();
          addArc(p0, p1, p2, wB * 0.42, wB, wB * 0.44, {
            fade0: 0.14, fade1: 0.14, opSc: 0.72 + 0.22 * (ji / 4.0),
          });

          if (ji < 3) {
            const cxA = cx0 + side * unitSpan * (0.14 + 0.12 * ji);
            const cxB = cx0 + side * unitSpan * (0.36 + 0.11 * ji);
            const cyBot = 0.15 + 0.085 * ji + (rng() - 0.5) * 0.03;
            addArc([cxA, -0.02], [0.5 * (cxA + cxB) - side * 0.04, cyBot], [cxB, 0.05 + 0.07 * ji],
              0.0020, 0.0032, 0.0020, { fade0: 0.18, fade1: 0.22, opSc: 0.62 });
          }

          if (rng() < 0.80) {
            const tBar = 0.30 + 0.40 * rng();
            const [bx, by] = qbezPt(p0, p1, p2, tBar);
            const bh = 0.052 + 0.040 * rng();
            const bw = 0.050 + 0.050 * rng();
            arcs.push(makeCharcoal([bx, by - bh], [bx, by - bh * 0.5], [bx, by + 0.006], 0.0022, 0.0026, pal.ink, {
              fade0: 0.14, fade1: 0.04, opacityScale: 0.76, stage: 2,
            }));
            arcs.push(makeCharcoal([bx - bw * 0.55, by - bh * 0.82], [bx, by - bh * 0.82], [bx + bw * 0.55, by - bh * 0.82],
              0.0020, 0.0020, pal.ink, { fade0: 0.18, fade1: 0.18, opacityScale: 0.70, stage: 2 }));
          }
        }
      }

      // Broad top-center interlocking U-cradles
      const uCradles = [
        [cx0 - 0.24, cx0 - 0.02, 0.34],
        [cx0 - 0.10, cx0 + 0.12, 0.32],
        [cx0 + 0.02, cx0 + 0.25, 0.33],
      ];
      for (const [ux0Raw, ux1Raw, udRaw] of uCradles) {
        const ux0 = ux0Raw + (rng() - 0.5) * 0.03;
        const ux1 = ux1Raw + (rng() - 0.5) * 0.03;
        const ud = udRaw + (rng() - 0.5) * 0.035;
        const um = 0.5 * (ux0 + ux1);
        fillCurvedRegion(stage1Ops, [ux0, 0.02], [um, 0.04], [um, ud], [ux1, 0.02],
          pick(rng() < 0.38 ? pLight : pLilac, rng), 3, 3, 0.84, 1);
        addArc([ux0, -0.02], [ux0 - 0.01, ud * 0.90], [um, ud], 0.0028, 0.0046, 0.0052, { fade0: 0.10, fade1: 0.0, opSc: 0.88 });
        addArc([um, ud], [ux1 + 0.01, ud * 0.90], [ux1, -0.02], 0.0052, 0.0046, 0.0028, { fade0: 0.0, fade1: 0.10, opSc: 0.88 });
      }

      for (const dx of [-0.052, -0.012, 0.026]) {
        const vx = cx0 + dx + (rng() - 0.5) * 0.014;
        const ve = 0.25 + 0.09 * rng();
        arcs.push(makeCharcoal([vx, -0.01], [vx + (rng() - 0.5) * 0.016, ve * 0.5], [vx, ve], 0.0028, 0.0038, pal.ink, {
          fade0: 0.08, fade1: 0.16, opacityScale: 0.88, stage: 2,
        }));
      }

      // Zone 2: Varied-scale open bowls, domes & crescents radiating outward from heart
      for (const [xf, yf, hw, tlt, ftype, cgrp] of leftLayout) {
        const fx = cx0 - flip * xf * halfSpan + (rng() - 0.5) * 0.06;
        const fy = yf + (rng() - 0.5) * 0.045;
        emitCanopyForm(fx, fy, hw * (0.86 + 0.28 * rng()), flip * tlt + (rng() - 0.5) * 0.16,
          ftype, pick(getPalGroup(cgrp), rng), 0.92 + 0.18 * rng());
      }
      for (const [xf, yf, hw, tlt, ftype, cgrp] of rightLayout) {
        const fx = cx0 + flip * xf * halfSpan + (rng() - 0.5) * 0.06;
        const fy = yf + (rng() - 0.5) * 0.045;
        emitCanopyForm(fx, fy, hw * (0.86 + 0.28 * rng()), flip * tlt + (rng() - 0.5) * 0.16,
          ftype, pick(getPalGroup(cgrp), rng), 0.92 + 0.18 * rng());
      }

      // Zone 3: Sculpted golden ochre heart petals & central trunk axis + iconic T-crossbar
      const heartCells = [
        [[cx0 - 0.082 * flip, 0.37], [cx0 - 0.01 * flip, 0.42], [cx0 - 0.082 * flip, 0.51], [cx0 + 0.025 * flip, 0.58], pOchre],
        [[cx0 + 0.042 * flip, 0.47], [cx0 + 0.100 * flip, 0.36], [cx0 + 0.105 * flip, 0.49], [cx0 + 0.180 * flip, 0.46], pOchre],
        [[cx0 - 0.032 * flip, 0.72], [cx0 - 0.005 * flip, 0.71], [cx0 - 0.012 * flip, 0.94], [cx0 + 0.024 * flip, 0.94], pOchre],
        [[cx0 + 0.024 * flip, 0.73], [cx0 + 0.062 * flip, 0.76], [cx0 + 0.032 * flip, 0.96], [cx0 + 0.078 * flip, 0.93], pAqua],
      ];
      for (const [pA, pTop, pBot, pB, pGroup] of heartCells) {
        const pL = pA[0] < pB[0] ? pA : pB;
        const pR = pA[0] < pB[0] ? pB : pA;
        fillCurvedRegion(stage1Ops, pL, pTop, pBot, pR, pick(pGroup, rng), 3, 2, 0.92, 1);
      }

      addArc([cx0 - 0.082 * flip, 0.36], [cx0 + 0.068 * flip, 0.49], [cx0 + 0.012 * flip, 0.71], 0.0050, 0.0080, 0.0046, { fade0: 0.04, fade1: 0.08, opSc: 0.98 });
      addArc([cx0 - 0.085 * flip, 0.36], [cx0 - 0.082 * flip, 0.51], [cx0 + 0.030 * flip, 0.59], 0.0044, 0.0066, 0.0042, { fade0: 0.04, fade1: 0.06, opSc: 0.96 });
      addArc([cx0 + 0.040 * flip, 0.48], [cx0 + 0.100 * flip, 0.34], [cx0 + 0.190 * flip, 0.47], 0.0042, 0.0062, 0.0040, { fade0: 0.06, fade1: 0.06, opSc: 0.95 });
      addArc([cx0 + 0.050 * flip, 0.65], [cx0 + 0.220 * flip, 0.57], [cx0 + 0.390 * flip, 0.45], 0.0048, 0.0074, 0.0038, { fade0: 0.06, fade1: 0.10, opSc: 0.97 });

      arcs.push(makeCharcoal([cx0 - 0.026 * flip, 0.73], [cx0 - 0.024 * flip, 0.84], [cx0 - 0.025 * flip, 0.96], 0.0052, 0.0062, pal.ink, { fade0: 0.08, fade1: 0.10, opacityScale: 0.96, stage: 2 }));
      arcs.push(makeCharcoal([cx0 + 0.038 * flip, 0.70], [cx0 + 0.072 * flip, 0.84], [cx0 + 0.028 * flip, 0.97], 0.0038, 0.0048, pal.ink, { fade0: 0.10, fade1: 0.12, opacityScale: 0.94, stage: 2 }));
      arcs.push(makeCharcoal([cx0 - 0.015 * flip, 0.35], [cx0 + 0.040 * flip, 0.35], [cx0 + 0.095 * flip, 0.35], 0.0038, 0.0038, pal.ink, { fade0: 0.06, fade1: 0.06, opacityScale: 0.96, stage: 2 }));
      arcs.push(makeCharcoal([cx0 + 0.040 * flip, 0.35], [cx0 + 0.040 * flip, 0.41], [cx0 + 0.040 * flip, 0.46], 0.0038, 0.0034, pal.ink, { fade0: 0.0, fade1: 0.12, opacityScale: 0.95, stage: 2 }));
      addArc([cx0 - 0.28, 0.87], [cx0, 1.04], [cx0 + 0.28, 0.88], 0.0042, 0.0062, 0.0040, { fade0: 0.14, fade1: 0.14, opSc: 0.94 });
    }

    // Seamless panoramic bridge arcs weaving directly across monitor seams on 2+ monitor setups!
    for (let s = 1; s < totalScreens; s++) {
      const seamX = s * monitorAspect;
      emitCanopyForm(seamX, 0.48 + (rng() - 0.5) * 0.04, 0.24, (rng() - 0.5) * 0.14, "crescent_up", pick(pAqua, rng), 1.0);
      emitCanopyForm(seamX, 0.68 + (rng() - 0.5) * 0.04, 0.26, (rng() - 0.5) * 0.14, "dome_hill", pick(pTaupe, rng), 1.0);
      emitCanopyForm(seamX, 0.85 + (rng() - 0.5) * 0.04, 0.25, (rng() - 0.5) * 0.10, "open_bowl", pick(pLilac, rng), 0.95);
      addArc([seamX - 0.28, 0.16], [seamX, 0.30], [seamX + 0.28, 0.16], 0.0024, 0.0044, 0.0024, { fade0: 0.16, fade1: 0.16, opSc: 0.78 });
    }

    // Sort Stage 1 curved facets outward from nearest tree heart for a hypnotic live reveal!
    stage1Ops.sort((a, b) => {
      let da = 1e9, db = 1e9;
      for (const hx of hearts) {
        da = Math.min(da, Math.hypot(a.cx - hx, a.cy - 0.48));
        db = Math.min(db, Math.hypot(b.cx - hx, b.cy - 0.48));
      }
      return da - db;
    });
    ops.push(...stage1Ops);

    // Sort Stage 2 inky arcs gently outward from heart so the canopy blooms organically!
    arcs.sort((a, b) => {
      let da = 1e9, db = 1e9;
      for (const hx of hearts) {
        da = Math.min(da, Math.hypot(a.p1[0] - hx, a.p1[1] - 0.48));
        db = Math.min(db, Math.hypot(b.p1[0] - hx, b.p1[1] - 0.48));
      }
      return da - db;
    });
    ops.push(...arcs);

    // Stage 3: Wet-into-wet impasto veiling & subtle living hold touch-ups!
    const nVeil = Math.round(62 * Math.max(1.0, panoAspect));
    for (let i = 0; i < nVeil; i++) {
      const vx = rng() * panoAspect;
      const vy = rng();
      let nearHeart = false;
      for (const hx of hearts) {
        if (Math.abs(vx - hx) < 0.14 && vy > 0.34 && vy < 0.62) nearHeart = true;
      }
      if (nearHeart) continue;
      const col = pick(vy < 0.36 ? pLight : (rng() < 0.38 ? pAqua : (rng() < 0.5 ? pTaupe : pLilac)), rng);
      const dab = makeFilbert(
        vx, vy, (rng() - 0.5) * 0.48,
        0.032 + 0.036 * rng(), 0.012 + 0.010 * rng(),
        jitterColor(col, rng, 0.022), {
          thick: 0.40 + 0.24 * rng(),
          opacity: 0.46 + 0.24 * rng(),
          gloss: 0.28,
          edgeSoftPx: 0.92,
          phase: rng() * 6.283,
          stage: 3,
        }
      );
      if (i < nVeil - 14) ops.push(dab);
      else revisions.push(dab);
    }

    return { ops, revisions };
  }

  // ── Scene Playback & Multi-Monitor State ───────────────────────────────────
  const HOLD_SECONDS = 24;
  let currentSeed = seedParam != null ? seedParam : ((Date.now() ^ 0x5a17d3) >>> 0);
  let currentModeIdx = modeParam === "tree" ? 1 : 0;
  let currentPaletteIdx = paletteParam != null ? paletteParam : (currentModeIdx === 1 ? 1 : 0);

  let opQueue = [];
  let revisionQueue = [];
  let activeSweeps = [];
  let stagePauseTimer = 0;
  let lastStageSeen = -1;
  let holdTimer = 0;
  let revisionTimer = 0;
  let elapsedSec = 0;
  let paused = false;
  let showBezel = 0.0;
  let hasSyncedPeer = false;

  // Subtle deterministic per-canvas oil temperature & pigment drift (synced across monitors via seed!)
  function evolvePalette(basePal, seed) {
    const r = makeRng((seed ^ 0x9e3779b9) >>> 0);
    const temp = (r() - 0.5) * 0.055; // Gentle warm <-> cool studio oil medium shift
    const lift = (r() - 0.5) * 0.040; // Subtle tonal key breathing
    const tint = (r() - 0.5) * 0.032; // Gentle green <-> rose undertone shift
    const shiftRgb = (rgb, strength) => [
      clamp(rgb[0] + (temp + lift) * strength, 0, 1),
      clamp(rgb[1] + (tint + lift) * strength, 0, 1),
      clamp(rgb[2] + (-temp + lift) * strength, 0, 1),
    ];
    const shiftList = (arr, strength) => (arr ? arr.map((c) => shiftRgb(c, strength)) : undefined);
    return {
      name: basePal.name,
      surprise: !!basePal.surprise,
      frame: basePal.frame,
      ground: shiftList(basePal.ground, 0.75),
      warm: shiftList(basePal.warm, 1.15),
      light: shiftList(basePal.light, 0.65),
      cool: shiftList(basePal.cool, 1.0),
      aqua: shiftList(basePal.aqua, 1.05),
      dark: shiftList(basePal.dark, 0.90),
      ink: basePal.ink,
    };
  }

  let activePal = PALETTES[currentPaletteIdx];
  let sceneCounter = 0;

  function startScene(seed, modeIdx, paletteIdx, broadcast) {
    currentSeed = seed >>> 0;
    currentModeIdx = modeIdx % 2;
    currentPaletteIdx = ((paletteIdx % PALETTES.length) + PALETTES.length) % PALETTES.length;
    activePal = evolvePalette(PALETTES[currentPaletteIdx], currentSeed);
    const pal = activePal;
    const seedF = (currentSeed % 997) * 0.37;

    clearCanvas(pal, currentSeed);
    const built = currentModeIdx === 0
      ? buildCubistGridScene(pal, currentSeed)
      : buildAppleTreeScene(pal, currentSeed);
    opQueue = built.ops;
    revisionQueue = built.revisions;
    activeSweeps = [];
    stagePauseTimer = 0.05;
    lastStageSeen = -1;
    holdTimer = 0;
    revisionTimer = 1.1;

    if (instantRender) {
      beginStrokeBatch();
      while (opQueue.length > 0) {
        drawOpInBatch(opQueue.shift(), 0.0, 1.0, seedF);
      }
      endStrokeBatch();
      stagePauseTimer = 0;
    }

    if (broadcast && isPrimary) {
      bc.postMessage({
        cmd: "scene",
        seed: currentSeed,
        modeIdx: currentModeIdx,
        paletteIdx: currentPaletteIdx,
      });
    }
  }

  function nextScene(keepMode) {
    if (!isPrimary) {
      bc.postMessage({ cmd: "reqNext", keepMode: !!keepMode });
      return;
    }
    sceneCounter++;
    const nextSeed = ((Math.random() * 0xffffffff) >>> 0) || 1337;
    const nextMode = keepMode ? currentModeIdx : (modeParam === "grid" ? 0 : modeParam === "tree" ? 1 : (currentModeIdx + 1) % 2);
    // ~78% classic 1911-1915 Mondrian oil palettes (with subtle per-seed drift), ~22% rare surprise palette!
    let nextPal;
    const onSurpriseNow = currentPaletteIdx >= CLASSIC_PALETTE_COUNT;
    if (!onSurpriseNow && sceneCounter >= 2 && Math.random() < 0.24) {
      const surpriseCount = PALETTES.length - CLASSIC_PALETTE_COUNT;
      nextPal = CLASSIC_PALETTE_COUNT + Math.floor(Math.random() * surpriseCount);
    } else {
      const candidates = [];
      for (let i = 0; i < CLASSIC_PALETTE_COUNT; i++) {
        if (i !== currentPaletteIdx) candidates.push(i);
      }
      nextPal = candidates[Math.floor(Math.random() * candidates.length)];
    }
    startScene(nextSeed, nextMode, nextPal, true);
  }

  bc.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;
    if (msg.cmd === "hello" && isPrimary) {
      bc.postMessage({ cmd: "scene", seed: currentSeed, modeIdx: currentModeIdx, paletteIdx: currentPaletteIdx });
    } else if (msg.cmd === "scene" && !isPrimary) {
      hasSyncedPeer = true;
      startScene(msg.seed, msg.modeIdx, msg.paletteIdx, false);
    } else if (msg.cmd === "reqNext" && isPrimary) {
      nextScene(msg.keepMode);
    } else if (msg.cmd === "reqMode" && isPrimary) {
      const nextMode = (currentModeIdx + 1) % 2;
      const nextPal = (currentPaletteIdx === 0 || currentPaletteIdx === 1) ? nextMode : currentPaletteIdx;
      startScene(currentSeed, nextMode, nextPal, true);
    } else if (msg.cmd === "reqPalette" && isPrimary) {
      startScene(currentSeed, currentModeIdx, (currentPaletteIdx + 1) % PALETTES.length, true);
    } else if (msg.cmd === "pause") {
      paused = msg.paused;
    } else if (msg.cmd === "bezel") {
      showBezel = msg.showBezel;
    } else if (msg.cmd === "quit") {
      window.close();
    }
  };

  canvas.addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  });

  function savePNG() {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `mondrian-screen${screenIndex}-${Date.now()}.png`;
      a.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  }

  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === " " || k === "n") {
      e.preventDefault();
      nextScene(false);
    } else if (k === "r") {
      startScene(currentSeed, currentModeIdx, currentPaletteIdx, true);
    } else if (k === "m") {
      if (isPrimary) {
        const nextMode = (currentModeIdx + 1) % 2;
        const nextPal = (currentPaletteIdx === 0 || currentPaletteIdx === 1) ? nextMode : currentPaletteIdx;
        startScene(currentSeed, nextMode, nextPal, true);
      } else {
        bc.postMessage({ cmd: "reqMode" });
      }
    } else if (k === "c") {
      if (isPrimary) startScene(currentSeed, currentModeIdx, (currentPaletteIdx + 1) % PALETTES.length, true);
      else bc.postMessage({ cmd: "reqPalette" });
    } else if (k === "p") {
      paused = !paused;
      bc.postMessage({ cmd: "pause", paused });
    } else if (k === "s") {
      savePNG();
    } else if (k === "b") {
      showBezel = showBezel > 0.5 ? 0.0 : 1.0;
      bc.postMessage({ cmd: "bezel", showBezel });
    } else if (k === "q") {
      bc.postMessage({ cmd: "quit" });
      window.close();
    }
  });

  window.addEventListener("resize", () => {
    allocateBuffers();
    startScene(currentSeed, currentModeIdx, currentPaletteIdx, false);
  });

  // ── 60 FPS Iterative Painting & Living Gallery Lighting Loop ───────────────
  let lastTs = 0;
  function frame(ts) {
    if (!lastTs) lastTs = ts;
    const dt = Math.min((ts - lastTs) * 0.001, 0.033);
    lastTs = ts;

    if (!paused) {
      elapsedSec += dt;
      const seedF = (currentSeed % 997) * 0.37;

      if (stagePauseTimer > 0) {
        stagePauseTimer -= dt;
      } else if (activeSweeps.length > 0 || opQueue.length > 0) {
        // Launch rhythmic concurrent brushstrokes per stage (~18-24s total live build!)
        if (opQueue.length > 0) {
          const nextStage = opQueue[0].stage || 0;
          if (lastStageSeen !== -1 && nextStage !== lastStageSeen && activeSweeps.length === 0) {
            stagePauseTimer = 0.35;
            lastStageSeen = nextStage;
          } else if (lastStageSeen === -1 || nextStage === lastStageSeen) {
            lastStageSeen = nextStage;
            const screenMult = Math.max(1, Math.round(Math.sqrt(totalScreens)));
            const baseConc = nextStage === 0 ? 12 : nextStage === 1 ? 10 : nextStage === 2 ? 7 : 3;
            const maxConcurrent = baseConc * screenMult;
            const sweepSpeed = nextStage === 0 ? 7.0 : nextStage === 1 ? 5.2 : nextStage === 2 ? 4.4 : 3.2;
            while (
              activeSweeps.length < maxConcurrent &&
              opQueue.length > 0 &&
              (opQueue[0].stage || 0) === nextStage
            ) {
              const op = opQueue.shift();
              activeSweeps.push({ op, tCur: 0.0, speed: sweepSpeed });
            }
          }
        }

        // Batch-render all active directional brush sweeps directly onto canvasFBO (zero ping-pong!)
        if (activeSweeps.length > 0) {
          beginStrokeBatch();
          for (let i = activeSweeps.length - 1; i >= 0; i--) {
            const sw = activeSweeps[i];
            const tNext = Math.min(1.0, sw.tCur + sw.speed * dt);
            drawOpInBatch(sw.op, sw.tCur, tNext, seedF);
            sw.tCur = tNext;
            if (sw.tCur >= 0.999) {
              activeSweeps.splice(i, 1);
            }
          }
          endStrokeBatch();
        }
      } else {
        // Living hold phase: subtle iterative artist touch-ups every ~1.4s while light breathes!
        if (revisionQueue.length > 0) {
          revisionTimer -= dt;
          if (revisionTimer <= 0) {
            const rev = revisionQueue.shift();
            activeSweeps.push({ op: rev, tCur: 0.0, speed: 2.2 });
            revisionTimer = 1.45;
          }
        }
        if (isPrimary) {
          holdTimer += dt;
          if (holdTimer > HOLD_SECONDS) {
            holdTimer = 0;
            nextScene(false);
          }
        }
      }
    }

    // Raking gallery sunlight display pass
    const pal = PALETTES[currentPaletteIdx];
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(progDisplay);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, canvasFBO.colorTex);
    gl.uniform1i(locD.colorTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, canvasFBO.heightTex);
    gl.uniform1i(locD.heightTex, 1);

    gl.uniform2f(locD.texel, 1.0 / simW, 1.0 / simH);
    gl.uniform1f(locD.panoAspect, panoAspect);
    gl.uniform1i(locD.screen, screenIndex);
    gl.uniform1i(locD.screens, totalScreens);
    gl.uniform3fv(locD.frameColor, pal.frame);
    gl.uniform1f(locD.showBezel, showBezel);
    gl.uniform1f(locD.time, elapsedSec);

    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    requestAnimationFrame(frame);
  }

  // ── Bootstrap ──────────────────────────────────────────────────────────────
  allocateBuffers();
  if (isPrimary) {
    startScene(currentSeed, currentModeIdx, currentPaletteIdx, true);
  } else {
    clearCanvas(PALETTES[0], currentSeed);
    bc.postMessage({ cmd: "hello", screen: screenIndex });
    setTimeout(() => { if (!hasSyncedPeer) bc.postMessage({ cmd: "hello", screen: screenIndex }); }, 350);
    setTimeout(() => { if (!hasSyncedPeer) startScene(currentSeed, currentModeIdx, currentPaletteIdx, false); }, 1200);
  }

  requestAnimationFrame(frame);
})();
