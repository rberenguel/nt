// Aquarelle — WebGL2 Two-Constant Kubelka-Munk & Bristle-Spline Watercolor Engine
// Supports:
//   1. Live closed-loop ONNX Neural Painting of any raw photo list (photos/manifest.js)
//   2. Progressive replay of precomputed *.strokes.json files (URL or drag-and-drop)
//   3. Interactive freehand Kubelka-Munk + Titanium White gouache brush painting
//   4. Dual-screen BroadcastChannel("aquarelle") synchronization

(function () {
  "use strict";

  const params = new URLSearchParams(window.location.search);
  const screenIndex = parseInt(params.get("screen") || "0", 10);
  const totalScreens = params.has("screens") ? parseInt(params.get("screens"), 10) : 1;
  const isPrimary = screenIndex === 0;
  const explicitPaintingUrl = params.get("painting");
  // "hybrid" (Path B: bounded wet-edge K-M watercolor) or "nn" (Path A: ONNX neural painter)
  let engineMode = (params.get("mode") || "hybrid").toLowerCase() === "nn" ? "nn" : "hybrid";
  // Dual-monitor layout: "auto" (diptych for standard photos, panorama for ultra-wide >= 2.05),
  // "diptych" (always distinct full painting per screen), or "panorama" (always span across screens)
  const layoutPref = (params.get("layout") || "auto").toLowerCase();
  const PANORAMA_ASPECT_THRESHOLD = 2.05;

  document.title = `Aquarelle ${screenIndex}`;

  const canvas = document.getElementById("aquarelleCanvas");
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    depth: false,
    antialias: false,
    preserveDrawingBuffer: true,
  });

  if (!gl) {
    document.body.innerHTML = "<p style='padding:24px'>WebGL 2 is required for Aquarelle.</p>";
    return;
  }

  const hasFloatFBO = !!gl.getExtension("EXT_color_buffer_float");
  const hasHalfFloatFBO = !!gl.getExtension("EXT_color_buffer_half_float");
  gl.getExtension("OES_texture_float_linear");
  gl.getExtension("OES_texture_half_float_linear");

  const FBO_INTERNAL = hasHalfFloatFBO || hasFloatFBO ? gl.RGBA16F : gl.RGBA8;
  const FBO_TYPE = hasHalfFloatFBO || hasFloatFBO ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;

  // ── Multi-screen BroadcastChannel ──────────────────────────────────────────
  const bc = new BroadcastChannel("aquarelle");

  // ── Shared 9-Pigment Kubelka-Munk Table (mirrors pigments.json) ───────────
  const DEFAULT_PAPER = [0.972, 0.956, 0.922];
  const PIGMENTS = [
    { id: "french_ultramarine", name: "French Ultramarine", rw: [0.11,  0.21,  0.72],  rb: [0.025, 0.045, 0.19],  gran: 0.75, opaque: false },
    { id: "phthalo_blue",       name: "Phthalo Blue",       rw: [0.05,  0.42,  0.76],  rb: [0.012, 0.085, 0.17],  gran: 0.15, opaque: false },
    { id: "hansa_yellow",       name: "Hansa Yellow",       rw: [0.95,  0.86,  0.10],  rb: [0.22,  0.18,  0.025], gran: 0.12, opaque: false },
    { id: "yellow_ochre",       name: "Yellow Ochre",       rw: [0.85,  0.64,  0.20],  rb: [0.40,  0.27,  0.075], gran: 0.55, opaque: false },
    { id: "alizarin_crimson",   name: "Alizarin Crimson",   rw: [0.74,  0.10,  0.19],  rb: [0.16,  0.022, 0.042], gran: 0.18, opaque: false },
    { id: "burnt_sienna",       name: "Burnt Sienna",       rw: [0.68,  0.27,  0.11],  rb: [0.24,  0.085, 0.035], gran: 0.65, opaque: false },
    { id: "viridian",           name: "Viridian",           rw: [0.11,  0.56,  0.44],  rb: [0.028, 0.14,  0.11],  gran: 0.70, opaque: false },
    { id: "paynes_grey",        name: "Payne's Grey",       rw: [0.13,  0.16,  0.23],  rb: [0.032, 0.040, 0.058], gran: 0.45, opaque: false },
    { id: "titanium_white",     name: "Titanium White",     rw: [0.985, 0.980, 0.968], rb: [0.895, 0.885, 0.870], gran: 0.06, opaque: true  },
  ];

  function invertKM(rw, rb) {
    const eps = 1e-5;
    const K = [0, 0, 0];
    const S = [0, 0, 0];
    for (let c = 0; c < 3; c++) {
      const w = Math.min(1 - eps, Math.max(eps + 1e-4, rw[c]));
      const bVal = Math.min(w - eps, Math.max(eps, rb[c]));
      const a = 0.5 * (w + 1.0 + (1.0 - w) / bVal);
      const b = Math.sqrt(Math.max(eps, a * a - 1.0));
      const u = Math.max(1.0 + eps, (1.0 / bVal - a) / b);
      const s = (0.5 * Math.log((u + 1.0) / (u - 1.0))) / b;
      K[c] = s * (a - 1.0);
      S[c] = s;
    }
    return { K, S };
  }

  for (const p of PIGMENTS) {
    const ks = invertKM(p.rw, p.rb);
    p.K = ks.K;
    p.S = ks.S;
  }

  function mixPigments(weights) {
    const K = [0, 0, 0];
    const S = [0, 0, 0];
    let gran = 0;
    let sum = 0;
    const n = Math.min(weights.length, PIGMENTS.length);
    for (let i = 0; i < n; i++) sum += Math.max(0, weights[i] || 0);
    const inv = sum > 1e-6 ? 1.0 / sum : 1.0;
    for (let i = 0; i < n; i++) {
      const w = Math.max(0, weights[i] || 0) * inv;
      K[0] += w * PIGMENTS[i].K[0];
      K[1] += w * PIGMENTS[i].K[1];
      K[2] += w * PIGMENTS[i].K[2];
      S[0] += w * PIGMENTS[i].S[0];
      S[1] += w * PIGMENTS[i].S[1];
      S[2] += w * PIGMENTS[i].S[2];
      gran += w * PIGMENTS[i].gran;
    }
    return { K, S, gran };
  }

  // ── Shader Compilation ─────────────────────────────────────────────────────
  function compileShader(type, src) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.error("Shader compile error:", gl.getShaderInfoLog(sh));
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
      console.error("Program link error:", gl.getProgramInfoLog(prog));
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

  const VS_QUAD = `#version 300 es
  layout(location = 0) in vec2 a_pos;
  out vec2 v_uv;
  void main() {
    v_uv = a_pos * 0.5 + 0.5;
    gl_Position = vec4(a_pos, 0.0, 1.0);
  }`;

  const GLSL_COMMON = `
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

  float paperTooth(vec2 uv, float aspect) {
    vec2 p = vec2(uv.x * aspect, uv.y);
    float n = 0.0;
    n += 0.24 * vnoise(p * 34.0);
    n += 0.34 * vnoise(p * 92.0 + 13.7);
    n += 0.26 * vnoise(p * 215.0 + 41.2);
    n += 0.16 * vnoise(p * 460.0 + 7.9);
    return clamp(n, 0.0, 1.0);
  }

  vec3 kmGlazeKS(vec3 R0, vec3 Kx, vec3 Sx) {
    float density = dot(Kx + Sx, vec3(1.0));
    if (density < 1e-5) return R0;
    vec3 S_safe = max(Sx, vec3(1e-5));
    vec3 K_safe = max(Kx, vec3(1e-5));
    vec3 a = 1.0 + K_safe / S_safe;
    vec3 b = sqrt(max(a * a - 1.0, vec3(1e-5)));
    vec3 bsx = min(b * S_safe, vec3(20.0));
    vec3 th = tanh(bsx);
    vec3 en = exp(-bsx);
    vec3 sech = (2.0 * en) / (1.0 + en * en);
    vec3 denom = max(a * th + b, vec3(1e-5));
    vec3 R1 = th / denom;
    vec3 T1 = (b * sech) / denom;
    vec3 outR = R1 + (T1 * T1 * R0) / max(1.0 - R1 * R0, vec3(1e-5));
    return clamp(outR, 0.0, 1.0);
  }
  `;

  const FS_CLEAR = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  layout(location = 0) out vec4 outDry;
  layout(location = 1) out vec4 outWetK;
  layout(location = 2) out vec4 outWetS;
  uniform vec3 u_paper;
  uniform float u_aspect;
  ${GLSL_COMMON}
  void main() {
    float tooth = paperTooth(v_uv, u_aspect);
    vec3 paperCol = u_paper * (0.985 + 0.030 * tooth);
    outDry = vec4(clamp(paperCol, 0.0, 1.0), tooth);
    outWetK = vec4(0.0);
    outWetS = vec4(0.0);
  }`;

  const FS_STROKE = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  layout(location = 0) out vec4 outDry;
  layout(location = 1) out vec4 outWetK;
  layout(location = 2) out vec4 outWetS;

  uniform sampler2D u_dry;
  uniform sampler2D u_wetK;
  uniform sampler2D u_wetS;
  uniform float u_aspect;

  uniform vec2 u_center;  // (cx, cy) in image coords [0, 1]
  uniform float u_angle;
  uniform vec2 u_size;    // (half_len, half_wid) in isotropic height units
  uniform float u_bend;
  uniform float u_flat;
  uniform vec3 u_K;
  uniform vec3 u_S;
  uniform float u_load;
  uniform float u_wetness;
  uniform float u_gran;
  uniform float u_phase;

  ${GLSL_COMMON}

  void main() {
    vec4 dry = texture(u_dry, v_uv);
    vec4 wetK = texture(u_wetK, v_uv);
    vec4 wetS = texture(u_wetS, v_uv);

    vec2 imgUv = vec2(v_uv.x, 1.0 - v_uv.y);
    vec2 p = vec2(imgUv.x * u_aspect, imgUv.y);
    vec2 c = vec2(u_center.x * u_aspect, u_center.y);
    vec2 d = p - c;

    float L = max(u_size.x, 0.0015);
    float W = max(u_size.y, 0.0015);
    float maxR = length(vec2(L, W)) * 1.45 + 0.04;
    if (dot(d, d) > maxR * maxR) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    float ca = cos(u_angle);
    float sa = sin(u_angle);
    float du = d.x * ca + d.y * sa;
    float dvRaw = -d.x * sa + d.y * ca;

    float uNorm = clamp(du / L, -1.5, 1.5);
    float dv = dvRaw - u_bend * L * (uNorm * uNorm - 0.333333);

    // Exact isotropic rounded-rectangle SDF (soft chiseled oval, never cardboard strips)
    float mMin = min(L, W);
    float rc = (1.0 - 0.62 * clamp(u_flat, 0.0, 1.0)) * mMin;
    vec2 bCore = max(vec2(L - rc, W - rc), vec2(1e-5));
    vec2 q = abs(vec2(du, dv)) - bCore;
    float sd = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - rc;

    float scaleRef = clamp(mMin, 0.005, 0.08);
    if (sd > scaleRef * 1.8 + 0.03) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    float tooth = dry.a;
    float warp = vnoise(vec2(v_uv.x * u_aspect, v_uv.y) * 9.5 + 3.1);

    float wobble = scaleRef * (
      (warp - 0.5) * (0.16 * u_wetness + 0.035)
      + (tooth - 0.5) * (0.09 * u_wetness + 0.045)
    );
    float sdOrg = sd + wobble;

    float edgeSoft = max(scaleRef * (0.11 + 0.16 * u_wetness), 0.0012);
    float body = 1.0 / (1.0 + exp(sdOrg / edgeSoft));
    float tipFade = 1.0 / (1.0 + exp(-(1.0 - abs(uNorm)) / 0.16));
    body *= tipFade;

    float ringBand = exp(-pow((sdOrg + edgeSoft * 1.1) / (edgeSoft * 1.6 + 1e-5), 2.0));
    float ringBreak = (0.35 + 0.65 * warp) * (0.5 + 0.5 * sin(uNorm * 5.0 + u_phase));
    float centerLift = 1.0 - 0.14 * u_wetness / (1.0 + exp((sdOrg + scaleRef * 0.35) / (scaleRef * 0.3 + 1e-5)));
    float capillary = centerLift + 0.24 * u_wetness * ringBreak * ringBand;

    float dryFac = pow(clamp(1.0 - u_wetness, 0.0, 1.0), 1.2);
    float latNorm = clamp(dv / W, -1.5, 1.5);
    float bWave = 0.5 + 0.5 * sin(latNorm * 18.0 + u_phase);
    float bFine = 0.5 + 0.5 * cos(latNorm * 35.0 - u_phase * 1.7);
    float drySkip = dryFac * 0.62 * (0.6 * bWave + 0.4 * bFine) * (0.30 + 0.70 * tooth);
    float tailFade = 1.0 - 0.22 * dryFac * pow(max(uNorm, 0.0), 2.0);
    float bristleMod = clamp(1.0 - drySkip, 0.14, 1.0) * tailFade;

    float granMod = clamp(1.0 + u_gran * (0.5 - tooth) * 0.44, 0.60, 1.40);
    float thickness = clamp(body * capillary * bristleMod * granMod, 0.0, 1.6) * u_load;

    float wetFrac = smoothstep(0.10, 0.85, u_wetness);
    float dryThick = thickness * (1.0 - wetFrac);
    float wetThick = thickness * wetFrac;

    vec3 newDryRGB = dry.rgb;
    if (dryThick > 1e-5) {
      newDryRGB = kmGlazeKS(newDryRGB, u_K * dryThick, u_S * dryThick);
    }

    vec3 newWetK = wetK.rgb + u_K * wetThick;
    vec3 newWetS = wetS.rgb + u_S * wetThick;
    float newWater = clamp(max(wetK.a, body * u_wetness * 0.88), 0.0, 1.0);
    float newGran = mix(wetS.a, u_gran, clamp(body * 0.7, 0.0, 1.0));

    outDry = vec4(newDryRGB, tooth);
    outWetK = vec4(newWetK, newWater);
    outWetS = vec4(newWetS, newGran);
  }`;

  const FS_SIM = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  layout(location = 0) out vec4 outDry;
  layout(location = 1) out vec4 outWetK;
  layout(location = 2) out vec4 outWetS;

  uniform sampler2D u_dry;
  uniform sampler2D u_wetK;
  uniform sampler2D u_wetS;
  uniform vec2 u_texel;
  uniform float u_dt;
  uniform float u_evapRate;
  uniform float u_flowSpeed;

  ${GLSL_COMMON}

  void main() {
    vec4 dry = texture(u_dry, v_uv);
    vec4 wK = texture(u_wetK, v_uv);
    vec4 wS = texture(u_wetS, v_uv);

    float water = wK.a;
    float tooth = dry.a;

    if (water < 0.002 && dot(wK.rgb + wS.rgb, vec3(1.0)) < 1e-4) {
      outDry = dry;
      outWetK = vec4(0.0);
      outWetS = vec4(0.0);
      return;
    }

    vec4 wK_L = texture(u_wetK, v_uv - vec2(u_texel.x, 0.0));
    vec4 wK_R = texture(u_wetK, v_uv + vec2(u_texel.x, 0.0));
    vec4 wK_D = texture(u_wetK, v_uv - vec2(0.0, u_texel.y));
    vec4 wK_U = texture(u_wetK, v_uv + vec2(0.0, u_texel.y));

    vec4 wS_L = texture(u_wetS, v_uv - vec2(u_texel.x, 0.0));
    vec4 wS_R = texture(u_wetS, v_uv + vec2(u_texel.x, 0.0));
    vec4 wS_D = texture(u_wetS, v_uv - vec2(0.0, u_texel.y));
    vec4 wS_U = texture(u_wetS, v_uv + vec2(0.0, u_texel.y));

    float t_L = texture(u_dry, v_uv - vec2(u_texel.x, 0.0)).a;
    float t_R = texture(u_dry, v_uv + vec2(u_texel.x, 0.0)).a;
    float t_D = texture(u_dry, v_uv - vec2(0.0, u_texel.y)).a;
    float t_U = texture(u_dry, v_uv + vec2(0.0, u_texel.y)).a;

    vec2 paperSlope = vec2(t_R - t_L, t_U - t_D);
    vec2 wetGrad = vec2(wK_R.a - wK_L.a, wK_U.a - wK_D.a) * 0.5;
    float edgeMag = length(wetGrad);

    vec2 flow = (paperSlope * 0.28 - wetGrad * 0.14) * u_flowSpeed * water;
    vec2 srcUv = clamp(v_uv - flow * u_dt, u_texel, 1.0 - u_texel);

    vec4 advK = texture(u_wetK, srcUv);
    vec4 advS = texture(u_wetS, srcUv);
    float useAdv = smoothstep(0.01, 0.08, advK.a) * smoothstep(0.01, 0.08, water);
    vec3 curK = mix(wK.rgb, advK.rgb, useAdv * 0.24);
    vec3 curS = mix(wS.rgb, advS.rgb, useAdv * 0.24);

    float wl = smoothstep(0.01, 0.08, wK_L.a);
    float wr = smoothstep(0.01, 0.08, wK_R.a);
    float wd = smoothstep(0.01, 0.08, wK_D.a);
    float wu = smoothstep(0.01, 0.08, wK_U.a);
    float wSum = wl + wr + wd + wu;
    if (wSum > 0.01 && water > 0.02) {
      vec3 avgK = (wK_L.rgb * wl + wK_R.rgb * wr + wK_D.rgb * wd + wK_U.rgb * wu) / wSum;
      vec3 avgS = (wS_L.rgb * wl + wS_R.rgb * wr + wS_D.rgb * wd + wS_U.rgb * wu) / wSum;
      float diffRate = clamp(water * 0.05 * u_dt * 60.0, 0.0, 0.14);
      curK = mix(curK, avgK, diffRate);
      curS = mix(curS, avgS, diffRate);
    }

    // Mass-conserving evaporation & optical K-M settling (no stained-glass edge piling!)
    float gran = wS.a;
    float settleBias = 1.0 + gran * (0.5 - tooth) * 0.42;
    float edgeSettle = 1.0 + smoothstep(0.03, 0.20, edgeMag) * 0.10;
    float evap = u_evapRate * (0.85 + 0.5 * (1.0 - water)) * u_dt;
    float newWater = max(0.0, water - evap);

    float settleFrac = (water > 0.004)
      ? clamp(((water - newWater) / water) * settleBias * edgeSettle, 0.0, 1.0)
      : 1.0;

    vec3 newDryRGB = kmGlazeKS(dry.rgb, curK * settleFrac, curS * settleFrac);
    vec3 remK = curK * (1.0 - settleFrac);
    vec3 remS = curS * (1.0 - settleFrac);
    if (newWater < 0.002) {
      newDryRGB = kmGlazeKS(newDryRGB, remK, remS);
      remK = vec3(0.0);
      remS = vec3(0.0);
      newWater = 0.0;
    }

    outDry = vec4(newDryRGB, tooth);
    outWetK = vec4(remK, newWater);
    outWetS = vec4(remS, gran);
  }`;

  // Downsample composite shader for fast 128x128 closed-loop NN readback
  const FS_READBACK = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;
  uniform sampler2D u_dry;
  uniform sampler2D u_wetK;
  uniform sampler2D u_wetS;
  uniform vec4 u_tileRect; // (tx, ty, tw, th) in image coords (y=0 top)
  ${GLSL_COMMON}
  void main() {
    // Output row 0 at bottom in WebGL readPixels -> flip v_uv.y so readPixels matches top-down image
    float imgX = u_tileRect.x + v_uv.x * u_tileRect.z;
    float imgY = u_tileRect.y + (1.0 - v_uv.y) * u_tileRect.w;
    vec2 glUv = vec2(imgX, 1.0 - imgY);
    vec4 dry = texture(u_dry, glUv);
    vec4 wK = texture(u_wetK, glUv);
    vec4 wS = texture(u_wetS, glUv);
    vec3 rgb = kmGlazeKS(dry.rgb, wK.rgb, wS.rgb);
    fragColor = vec4(rgb, 1.0);
  }`;

  const FS_DISPLAY = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  out vec4 fragColor;

  uniform sampler2D u_dry;
  uniform sampler2D u_wetK;
  uniform sampler2D u_wetS;
  uniform vec2 u_texel;
  uniform vec2 u_canvasSize;
  uniform float u_paintAspect;
  uniform int u_screen;
  uniform int u_screens;
  uniform vec3 u_paper;
  uniform float u_showBezel;

  ${GLSL_COMMON}

  void main() {
    float panoU = (v_uv.x + float(u_screen)) / float(u_screens);
    vec2 panoUv = vec2(panoU, v_uv.y);
    float viewAspect = (u_canvasSize.x * float(u_screens)) / max(u_canvasSize.y, 1.0);

    float margin = 0.93;
    float boxW, boxH;
    if (viewAspect > u_paintAspect) {
      boxH = margin;
      boxW = margin * (u_paintAspect / viewAspect);
    } else {
      boxW = margin;
      boxH = margin * (viewAspect / u_paintAspect);
    }
    vec2 minB = vec2(0.5 - 0.5 * boxW, 0.5 - 0.5 * boxH);
    vec2 paintUv = (panoUv - minB) / vec2(boxW, boxH);

    if (paintUv.x < 0.0 || paintUv.x > 1.0 || paintUv.y < 0.0 || paintUv.y > 1.0) {
      float edgeDist = length(max(abs(paintUv - 0.5) - 0.5, 0.0));
      float dropShadow = 1.0 - 0.055 * exp(-edgeDist * 140.0);
      float bgGrain = 0.985 + 0.025 * paperTooth(panoUv, viewAspect);
      vec3 mount = u_paper * 0.965 * bgGrain * dropShadow;
      if (u_showBezel > 0.5 && (v_uv.x < 0.003 || v_uv.x > 0.997)) {
        mount = mix(mount, vec3(1.0, 0.2, 0.0), 0.85);
      }
      fragColor = vec4(mount, 1.0);
      return;
    }

    vec4 dry = texture(u_dry, paintUv);
    vec4 wK = texture(u_wetK, paintUv);
    vec4 wS = texture(u_wetS, paintUv);

    vec3 rgb = kmGlazeKS(dry.rgb, wK.rgb, wS.rgb);

    float tR = texture(u_dry, paintUv + vec2(u_texel.x * 2.0, 0.0)).a;
    float tU = texture(u_dry, paintUv + vec2(0.0, u_texel.y * 2.0)).a;
    float relief = ((tR - dry.a) * 0.7 + (tU - dry.a) * 0.7) * 0.21;
    rgb *= (1.0 + relief);

    float water = wK.a;
    if (water > 0.05) {
      float wR = texture(u_wetK, paintUv + vec2(u_texel.x, 0.0)).a;
      float wU = texture(u_wetK, paintUv + vec2(0.0, u_texel.y)).a;
      vec3 n = normalize(vec3((water - wR) * 6.0, (water - wU) * 6.0, 1.0));
      vec3 l = normalize(vec3(-0.35, 0.55, 1.0));
      float spec = pow(max(dot(n, l), 0.0), 28.0);
      rgb += vec3(spec * water * 0.18);
    }

    if (u_showBezel > 0.5 && (v_uv.x < 0.003 || v_uv.x > 0.997)) {
      rgb = mix(rgb, vec3(1.0, 0.2, 0.0), 0.85);
    }

    fragColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
  }`;

  // Tapered curved-polyline watercolor stroke shader with seamless directional sweep (u_revealRange)
  const FS_POLYLINE = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  layout(location = 0) out vec4 outDry;
  layout(location = 1) out vec4 outWetK;
  layout(location = 2) out vec4 outWetS;

  uniform sampler2D u_dry;
  uniform sampler2D u_wetK;
  uniform sampler2D u_wetS;
  uniform float u_aspect;
  uniform vec4 u_bbox;        // (minU, minV, maxU, maxV) in image coords for fast early-out
  uniform vec2 u_revealRange; // (tStart, tEnd) in [0, 1] for progressive directional brush sweep!
  uniform int u_numPts;
  uniform vec2 u_pts[16];     // up to 16 polyline points in image coords [0, 1]
  uniform float u_radii[16];  // per-vertex local brush width (variable-width distance transform!)
  uniform vec3 u_K;
  uniform vec3 u_S;
  uniform float u_load;
  uniform float u_wetness;
  uniform float u_gran;

  ${GLSL_COMMON}

  void main() {
    vec4 dry = texture(u_dry, v_uv);
    vec4 wetK = texture(u_wetK, v_uv);
    vec4 wetS = texture(u_wetS, v_uv);

    vec2 imgUv = vec2(v_uv.x, 1.0 - v_uv.y);
    if (imgUv.x < u_bbox.x || imgUv.x > u_bbox.z || imgUv.y < u_bbox.y || imgUv.y > u_bbox.w) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    vec2 sc = vec2(u_aspect, 1.0);
    vec2 p = imgUv * sc;
    float qMin = 1e6;
    float bestT = 0.0;

    int segs = max(1, u_numPts - 1);
    float fSegs = float(segs);
    float minR = 0.0010;

    for (int i = 0; i < 15; i++) {
      if (i >= segs) break;
      vec2 a = u_pts[i] * sc;
      vec2 b = u_pts[i + 1] * sc;
      float tA = float(i) / fSegs;
      float tB = float(i + 1) / fSegs;
      // Variable-width region clearance + graceful pointed sable-brush tip taper!
      float rA = max(minR, u_radii[i] * (0.26 + 0.74 * pow(max(0.0, sin(tA * 3.14159265)), 0.65)));
      float rB = max(minR, u_radii[i + 1] * (0.26 + 0.74 * pow(max(0.0, sin(tB * 3.14159265)), 0.65)));

      vec2 d = b - a;
      float lenSq = dot(d, d) + 1e-9;
      float proj = clamp(dot(p - a, d) / lenSq, 0.0, 1.0);
      vec2 rVec = p - (a + proj * d);
      float rI = mix(rA, rB, proj);
      float q = length(rVec) / rI;
      if (q < qMin) {
        qMin = q;
        bestT = (float(i) + proj) / fSegs;
      }
    }

    // Exact telescoping CDF partition-of-unity along bestT in [0, 1]:
    // Sum of (F(t_{k+1}) - F(t_k)) === 1.0 identically for ANY step size (zero banding!)
    float feather = 0.035;
    float fEnd = (u_revealRange.y >= 0.999) ? 1.0 : smoothstep(bestT - feather, bestT + feather, u_revealRange.y);
    float fStart = (u_revealRange.x <= 0.001) ? 0.0 : smoothstep(bestT - feather, bestT + feather, u_revealRange.x);
    float revealMask = max(0.0, fEnd - fStart);

    if (qMin > 1.75 || revealMask <= 0.002) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    float tooth = dry.a;
    float warp = vnoise(vec2(v_uv.x * u_aspect, v_uv.y) * 9.5 + 3.1);
    float wobble = (warp - 0.5) * (0.18 * u_wetness + 0.035) + (tooth - 0.5) * (0.09 * u_wetness + 0.045);
    float qOrg = qMin + wobble;

    float edgeSoft = 0.055 + 0.13 * u_wetness;
    float body = 1.0 / (1.0 + exp(-(1.0 - qOrg) / edgeSoft));

    float centerLift = 1.0 - 0.13 * u_wetness * exp(-(qMin * qMin) / 0.45);
    float ring = 0.18 * u_wetness * (0.35 + 0.65 * warp) * exp(-pow((qOrg - 0.90) / 0.09, 2.0));
    float capillary = centerLift + ring;

    // Authentic cold-press paper-tooth dry-brush skip (zero periodic stripes!)
    float dryFac = pow(clamp(1.0 - u_wetness, 0.0, 1.0), 1.35);
    float skipField = 0.68 * tooth + 0.32 * warp;
    float dryThresh = 0.14 + 0.36 * dryFac * (0.55 + 0.45 * bestT);
    float paperCatch = 1.0 / (1.0 + exp(-(skipField - dryThresh) / 0.14));
    float dryMod = 1.0 - dryFac * 0.64 * (1.0 - paperCatch);

    float granMod = clamp(1.0 + u_gran * (0.5 - tooth) * 0.38, 0.66, 1.34);
    float thickness = clamp(body * capillary * dryMod * granMod * u_load * revealMask, 0.0, 3.2);

    // Keep fine detail strokes (wet <= 0.35) crisp on dry paper while Stages 0-1 bloom wet-on-wet!
    float wetFrac = smoothstep(0.35, 0.88, u_wetness);
    float dryThick = thickness * (1.0 - wetFrac);
    float wetThick = thickness * wetFrac;

    vec3 newDryRGB = dry.rgb;
    if (dryThick > 1e-5) {
      newDryRGB = kmGlazeKS(newDryRGB, u_K * dryThick, u_S * dryThick);
    }

    vec3 newWetK = wetK.rgb + u_K * wetThick;
    vec3 newWetS = wetS.rgb + u_S * wetThick;
    float newWater = clamp(max(wetK.a, body * revealMask * wetFrac * u_wetness * 0.85), 0.0, 1.0);
    float newGran = mix(wetS.a, u_gran, clamp(body * revealMask * 0.7, 0.0, 1.0));

    outDry = vec4(newDryRGB, tooth);
    outWetK = vec4(newWetK, newWater);
    outWetS = vec4(newWetS, newGran);
  }`;

  // Bounded Wet-Edge Watercolor Wash Shader (v5: Curtis 1997 capillary tide-line + directional mop-brush sweep!)
  const FS_WASH_SHAPE = `#version 300 es
  precision highp float;
  in vec2 v_uv;
  layout(location = 0) out vec4 outDry;
  layout(location = 1) out vec4 outWetK;
  layout(location = 2) out vec4 outWetS;

  uniform sampler2D u_dry;
  uniform sampler2D u_wetK;
  uniform sampler2D u_wetS;
  uniform sampler2D u_sdfTex;
  uniform float u_aspect;
  uniform vec2 u_simSize;
  uniform vec4 u_bbox;        // (minU, minV, maxU, maxV) in image coords [0, 1]
  uniform vec2 u_bboxPx;      // (sdfW, sdfH) in plan pixels for isotropic axis projection
  uniform vec2 u_axis;        // principal wash sweep/gradient axis unit vector
  uniform vec2 u_projBounds;  // (pMin, pMax) along u_axis over isotropic bboxPx
  uniform vec2 u_revealRange; // (tStart, tEnd) in [0, 1] for seamless directional mop-brush sweep!
  uniform float u_sdfScale;   // converts plan-px SDF -> canvas-px SDF
  uniform vec3 u_K0;
  uniform vec3 u_S0;
  uniform float u_load0;
  uniform vec3 u_K1;
  uniform vec3 u_S1;
  uniform float u_load1;
  uniform float u_wetness;
  uniform float u_gran;
  uniform float u_phase;
  uniform float u_edgeShrink;

  ${GLSL_COMMON}

  void main() {
    vec4 dry = texture(u_dry, v_uv);
    vec4 wetK = texture(u_wetK, v_uv);
    vec4 wetS = texture(u_wetS, v_uv);

    vec2 imgUv = vec2(v_uv.x, 1.0 - v_uv.y);
    if (imgUv.x < u_bbox.x || imgUv.x > u_bbox.z || imgUv.y < u_bbox.y || imgUv.y > u_bbox.w) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    vec2 localUv = (imgUv - u_bbox.xy) / max(u_bbox.zw - u_bbox.xy, vec2(1e-5));
    float sdfRaw = (texture(u_sdfTex, localUv).r * 255.0 - 128.0) / 12.0;
    float sdfPx = sdfRaw * u_sdfScale;

    float resScale = max(u_simSize.x, u_simSize.y) / 960.0;
    float tooth = dry.a;
    vec2 paperPos = vec2(imgUv.x * u_aspect, imgUv.y);
    float wLo = vnoise(paperPos * 16.0 + u_phase * 0.7);
    float wMid = vnoise(paperPos * 42.0 + 3.1 - u_phase * 0.5);
    float phShift = 0.5 + 0.5 * sin(u_phase * 3.7);
    float warp = mix(wMid, wLo, phShift);

    float wobblePx = (2.3 * u_wetness + 0.65) * resScale;
    float toothPx = (1.8 * u_wetness + 0.85) * resScale;
    float sdfOrg = sdfPx - u_edgeShrink * resScale + (warp - 0.5) * wobblePx + (tooth - 0.5) * toothPx;

    // Wet Stage 0-1 washes feather gently wet-on-wet; Stage 2-3 accents stay razor-crisp!
    float edgeSoft = max(0.55, (0.72 + 1.05 * u_wetness) * resScale);
    if (sdfOrg < -edgeSoft * 6.0) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    // Isotropic principal-axis wash gradient & exact telescoping mop-brush reveal wave!
    vec2 centeredPx = (localUv - 0.5) * u_bboxPx;
    float proj = dot(centeredPx, u_axis);
    float tAxis = clamp((proj - u_projBounds.x) / max(u_projBounds.y - u_projBounds.x, 1e-5), 0.0, 1.0);
    float tWave = clamp(tAxis + (warp - 0.5) * 0.06 + (tooth - 0.5) * 0.02, 0.0, 1.0);

    // Exact telescoping CDF difference: sums to 1.000000 identically for ANY dt/speed -> ZERO banding!
    float feather = 0.045;
    float fEnd = (u_revealRange.y >= 0.999) ? 1.0 : smoothstep(tWave - feather, tWave + feather, u_revealRange.y);
    float fStart = (u_revealRange.x <= 0.001) ? 0.0 : smoothstep(tWave - feather, tWave + feather, u_revealRange.x);
    float revealMask = max(0.0, fEnd - fStart);

    if (revealMask <= 0.0015) {
      outDry = dry;
      outWetK = wetK;
      outWetS = wetS;
      return;
    }

    float body = 1.0 / (1.0 + exp(-clamp(sdfOrg / edgeSoft, -16.0, 16.0)));

    // Delicate, organically broken Curtis (1997) capillary tide-line (NO stained-glass closed outlines!)
    float ringCenter = 2.0 * resScale;
    float ringWidth = max(0.8, (2.2 + 1.4 * u_wetness) * resScale);
    float ringBand = exp(-pow((sdfOrg - ringCenter) / ringWidth, 2.0));
    float ringBreak = smoothstep(0.32, 0.86, warp); // breaks cleanly to 0 along ~40% of perimeter!
    float interiorLift = 1.0 - 0.07 * u_wetness * (1.0 / (1.0 + exp(-clamp((sdfOrg - 4.0 * resScale) / max(1.0, 3.0 * resScale), -12.0, 12.0))));
    float capillary = interiorLift + 0.17 * u_wetness * ringBreak * ringBand;

    // Organic wet-in-wet mottling & pigment bloom (natural breathing watercolor washes)
    float mLo = vnoise(paperPos * 11.0 + 7.3);
    float mHi = vnoise(paperPos * 28.0 + 13.7);
    float mWave = 0.5 + 0.5 * cos(u_phase * 2.1 + mLo * 3.8 + mHi * 1.9);
    float mottle = 0.84 + 0.30 * (0.62 * mLo + 0.38 * mHi) * (0.45 + 0.55 * mWave);

    // Dry-brush paper-tooth sparkle on drier Stage 2-3 accents
    float dryFac = pow(clamp(1.0 - u_wetness, 0.0, 1.0), 1.35);
    float dryMod = clamp(1.0 - dryFac * 0.42 * clamp((tooth - 0.44) * 2.2, 0.0, 1.0), 0.36, 1.0);
    float granMod = clamp(1.0 + u_gran * (0.5 - tooth) * 0.64, 0.50, 1.52);

    vec3 K = mix(u_K0, u_K1, tAxis);
    vec3 S = mix(u_S0, u_S1, tAxis);
    float load = mix(u_load0, u_load1, tAxis);

    float thickness = clamp(body * capillary * mottle * dryMod * granMod * load * revealMask, 0.0, 3.6);

    // Subtle live wet sheen without re-outlining via FS_SIM edge piling
    float wetFrac = smoothstep(0.62, 0.96, u_wetness) * 0.14;
    float dryThick = thickness * (1.0 - wetFrac);
    float wetThick = thickness * wetFrac;

    vec3 newDryRGB = dry.rgb;
    if (dryThick > 1e-5) {
      newDryRGB = kmGlazeKS(newDryRGB, K * dryThick, S * dryThick);
    }

    vec3 newWetK = wetK.rgb + K * wetThick;
    vec3 newWetS = wetS.rgb + S * wetThick;
    float newWater = clamp(max(wetK.a, body * revealMask * u_wetness * 0.45), 0.0, 1.0);
    float newGran = mix(wetS.a, u_gran, clamp(body * revealMask * 0.7, 0.0, 1.0));

    outDry = vec4(newDryRGB, tooth);
    outWetK = vec4(newWetK, newWater);
    outWetS = vec4(newWetS, newGran);
  }`;

  const progClear = createProgram(VS_QUAD, FS_CLEAR);
  const progStroke = createProgram(VS_QUAD, FS_STROKE);
  const progPolyline = createProgram(VS_QUAD, FS_POLYLINE);
  const progWash = createProgram(VS_QUAD, FS_WASH_SHAPE);
  const progSim = createProgram(VS_QUAD, FS_SIM);
  const progReadback = createProgram(VS_QUAD, FS_READBACK);
  const progDisplay = createProgram(VS_QUAD, FS_DISPLAY);

  // Reusable R8 SDF texture for bounded wet-edge watercolor washes
  const washSdfTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, washSdfTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  let lastUploadedWash = null;

  // ── Ping-Pong 3-MRT Framebuffers + Tiny 128x128 NN Readback FBO ───────────
  let simW = 1280;
  let simH = 800;
  let paintAspect = simW / simH;
  let paperRGB = DEFAULT_PAPER.slice();

  function makeTex(w, h, internalFmt, type) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFmt, w, h, 0, gl.RGBA, type, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  function makeStateBundle(w, h) {
    const dry = makeTex(w, h, FBO_INTERNAL, FBO_TYPE);
    const wetK = makeTex(w, h, FBO_INTERNAL, FBO_TYPE);
    const wetS = makeTex(w, h, FBO_INTERNAL, FBO_TYPE);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dry, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, wetK, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT2, gl.TEXTURE_2D, wetS, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1, gl.COLOR_ATTACHMENT2]);
    return { fbo, dry, wetK, wetS };
  }

  function destroyBundle(b) {
    if (!b) return;
    gl.deleteFramebuffer(b.fbo);
    gl.deleteTexture(b.dry);
    gl.deleteTexture(b.wetK);
    gl.deleteTexture(b.wetS);
  }

  let bundles = [makeStateBundle(simW, simH), makeStateBundle(simW, simH)];
  let readIdx = 0;

  // Tiny 128x128 RGBA8 FBO for instantaneous closed-loop NN canvas snapshots
  const PATCH_SIZE = 128;
  const readbackTex = makeTex(PATCH_SIZE, PATCH_SIZE, gl.RGBA8, gl.UNSIGNED_BYTE);
  const readbackFbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, readbackFbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, readbackTex, 0);
  const readbackPixels = new Uint8Array(PATCH_SIZE * PATCH_SIZE * 4);

  function allocateForAspect(aspect) {
    paintAspect = Math.max(0.4, Math.min(3.5, aspect || 1.6));
    const longEdge = 1600;
    const newW = paintAspect >= 1.0 ? longEdge : Math.round(longEdge * paintAspect);
    const newH = paintAspect >= 1.0 ? Math.round(longEdge / paintAspect) : longEdge;
    if (newW !== simW || newH !== simH) {
      simW = newW;
      simH = newH;
      destroyBundle(bundles[0]);
      destroyBundle(bundles[1]);
      bundles = [makeStateBundle(simW, simH), makeStateBundle(simW, simH)];
      readIdx = 0;
    }
  }

  function bindReadTextures(prog, dryLoc, wetKLoc, wetSLoc) {
    const src = bundles[readIdx];
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, src.dry);
    gl.uniform1i(dryLoc, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, src.wetK);
    gl.uniform1i(wetKLoc, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, src.wetS);
    gl.uniform1i(wetSLoc, 2);
  }

  function clearPaper() {
    const dst = bundles[1 - readIdx];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.useProgram(progClear);
    gl.uniform3fv(gl.getUniformLocation(progClear, "u_paper"), paperRGB);
    gl.uniform1f(gl.getUniformLocation(progClear, "u_aspect"), paintAspect);
    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    readIdx = 1 - readIdx;
  }

  function normalizeStroke(s) {
    // Support both v2 analytical chisel strokes and legacy v1 Bezier strokes seamlessly
    if (typeof s.cx === "number") return s;
    const p0 = s.p0 || [0.5, 0.5];
    const p2 = s.p2 || [0.51, 0.5];
    const dx = (p2[0] - p0[0]) * paintAspect;
    const dy = p2[1] - p0[1];
    return {
      cx: 0.5 * (p0[0] + p2[0]),
      cy: 0.5 * (p0[1] + p2[1]),
      angle: Math.atan2(dy, dx),
      hl: Math.max(0.01, 0.5 * Math.hypot(dx, dy) + (s.r1 || 0.02)),
      hw: Math.max(0.004, s.r1 || 0.02),
      bend: 0.0,
      flat: 0.35,
      pigments: s.pigments,
      load: s.load,
      wetness: s.wetness,
      stage: s.stage || 0,
    };
  }

  function applyPolylineStroke(s, tStart, tEnd) {
    const pts = s.pts;
    if (!pts || pts.length < 2) return;
    const count = Math.min(16, pts.length);
    const flatPts = new Float32Array(32);
    const flatRadii = new Float32Array(16);
    const hasRadii = Array.isArray(s.radii) && s.radii.length >= count;
    let minU = 1, maxU = 0, minV = 1, maxV = 0, rMax = 0.005;
    for (let i = 0; i < count; i++) {
      const u = pts[i][0];
      const v = pts[i][1];
      const rVal = hasRadii ? s.radii[i] : (s.r || 0.02);
      flatPts[i * 2] = u;
      flatPts[i * 2 + 1] = v;
      flatRadii[i] = rVal;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
      if (rVal > rMax) rMax = rVal;
    }
    const padU = (rMax * 2.0 + 0.02) / paintAspect;
    const padV = rMax * 2.0 + 0.02;

    const { K, S, gran } = mixPigments(s.pigments);
    const dst = bundles[1 - readIdx];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.useProgram(progPolyline);

    bindReadTextures(
      progPolyline,
      gl.getUniformLocation(progPolyline, "u_dry"),
      gl.getUniformLocation(progPolyline, "u_wetK"),
      gl.getUniformLocation(progPolyline, "u_wetS")
    );

    gl.uniform1f(gl.getUniformLocation(progPolyline, "u_aspect"), paintAspect);
    gl.uniform4f(gl.getUniformLocation(progPolyline, "u_bbox"), minU - padU, minV - padV, maxU + padU, maxV + padV);
    gl.uniform2f(gl.getUniformLocation(progPolyline, "u_revealRange"), tStart == null ? 0.0 : tStart, tEnd == null ? 1.0 : tEnd);
    gl.uniform1i(gl.getUniformLocation(progPolyline, "u_numPts"), count);
    gl.uniform2fv(gl.getUniformLocation(progPolyline, "u_pts"), flatPts);
    gl.uniform1fv(gl.getUniformLocation(progPolyline, "u_radii"), flatRadii);
    gl.uniform3fv(gl.getUniformLocation(progPolyline, "u_K"), K);
    gl.uniform3fv(gl.getUniformLocation(progPolyline, "u_S"), S);
    gl.uniform1f(gl.getUniformLocation(progPolyline, "u_load"), s.load);
    gl.uniform1f(gl.getUniformLocation(progPolyline, "u_wetness"), s.wetness);
    gl.uniform1f(gl.getUniformLocation(progPolyline, "u_gran"), gran);

    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    readIdx = 1 - readIdx;
  }

  function applyWashStroke(s, tStart, tEnd) {
    if (!s || !s.sdfU8 || !s.bbox) return;
    if (lastUploadedWash !== s) {
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, washSdfTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, s.sdfW, s.sdfH, 0, gl.RED, gl.UNSIGNED_BYTE, s.sdfU8);
      lastUploadedWash = s;
    }

    const m0 = mixPigments(s.pigments0);
    const m1 = mixPigments(s.pigments1 || s.pigments0);
    const gran = 0.5 * (m0.gran + m1.gran);

    const ax = s.axis ? s.axis[0] : 0.0;
    const ay = s.axis ? s.axis[1] : 1.0;
    const hw = 0.5 * s.sdfW;
    const hh = 0.5 * s.sdfH;
    const pA = -hw * ax - hh * ay;
    const pB = hw * ax - hh * ay;
    const pC = -hw * ax + hh * ay;
    const pD = hw * ax + hh * ay;
    const pMin = Math.min(pA, pB, pC, pD);
    const pMax = Math.max(pA, pB, pC, pD);

    const bbox = s.bbox;
    const sdfScale = Math.max(1.0, ((bbox[2] - bbox[0]) * simW) / Math.max(1, s.sdfW));

    const dst = bundles[1 - readIdx];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.useProgram(progWash);

    bindReadTextures(
      progWash,
      gl.getUniformLocation(progWash, "u_dry"),
      gl.getUniformLocation(progWash, "u_wetK"),
      gl.getUniformLocation(progWash, "u_wetS")
    );
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, washSdfTex);
    gl.uniform1i(gl.getUniformLocation(progWash, "u_sdfTex"), 3);

    gl.uniform1f(gl.getUniformLocation(progWash, "u_aspect"), paintAspect);
    gl.uniform2f(gl.getUniformLocation(progWash, "u_simSize"), simW, simH);
    gl.uniform4f(gl.getUniformLocation(progWash, "u_bbox"), bbox[0], bbox[1], bbox[2], bbox[3]);
    gl.uniform2f(gl.getUniformLocation(progWash, "u_bboxPx"), s.sdfW, s.sdfH);
    gl.uniform2f(gl.getUniformLocation(progWash, "u_axis"), ax, ay);
    gl.uniform2f(gl.getUniformLocation(progWash, "u_projBounds"), pMin, pMax);
    gl.uniform2f(gl.getUniformLocation(progWash, "u_revealRange"), tStart == null ? 0.0 : tStart, tEnd == null ? 1.0 : tEnd);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_sdfScale"), sdfScale);
    gl.uniform3fv(gl.getUniformLocation(progWash, "u_K0"), m0.K);
    gl.uniform3fv(gl.getUniformLocation(progWash, "u_S0"), m0.S);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_load0"), s.load0);
    gl.uniform3fv(gl.getUniformLocation(progWash, "u_K1"), m1.K);
    gl.uniform3fv(gl.getUniformLocation(progWash, "u_S1"), m1.S);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_load1"), s.load1 != null ? s.load1 : s.load0);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_wetness"), s.wetness);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_gran"), gran);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_phase"), s.phase || 0.0);
    gl.uniform1f(gl.getUniformLocation(progWash, "u_edgeShrink"), s.edgeShrink || 0.0);

    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    readIdx = 1 - readIdx;
  }

  function applyStroke(rawS, idx, tStart, tEnd) {
    if (rawS && rawS.kind === "wash") {
      applyWashStroke(rawS, tStart, tEnd);
      return;
    }
    if (rawS && Array.isArray(rawS.pts)) {
      applyPolylineStroke(rawS, tStart, tEnd);
      return;
    }
    const s = normalizeStroke(rawS);
    const { K, S, gran } = mixPigments(s.pigments);
    const dst = bundles[1 - readIdx];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.useProgram(progStroke);

    bindReadTextures(
      progStroke,
      gl.getUniformLocation(progStroke, "u_dry"),
      gl.getUniformLocation(progStroke, "u_wetK"),
      gl.getUniformLocation(progStroke, "u_wetS")
    );

    gl.uniform1f(gl.getUniformLocation(progStroke, "u_aspect"), paintAspect);
    gl.uniform2f(gl.getUniformLocation(progStroke, "u_center"), s.cx, s.cy);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_angle"), s.angle);
    gl.uniform2f(gl.getUniformLocation(progStroke, "u_size"), s.hl, s.hw);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_bend"), s.bend || 0.0);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_flat"), typeof s.flat === "number" ? s.flat : 0.7);
    gl.uniform3fv(gl.getUniformLocation(progStroke, "u_K"), K);
    gl.uniform3fv(gl.getUniformLocation(progStroke, "u_S"), S);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_load"), s.load);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_wetness"), s.wetness);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_gran"), gran);
    gl.uniform1f(gl.getUniformLocation(progStroke, "u_phase"), (idx || 0) * 1.6180339 * Math.PI);

    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    readIdx = 1 - readIdx;
  }

  function stepSimulation(dt) {
    const dst = bundles[1 - readIdx];
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
    gl.viewport(0, 0, simW, simH);
    gl.useProgram(progSim);

    bindReadTextures(
      progSim,
      gl.getUniformLocation(progSim, "u_dry"),
      gl.getUniformLocation(progSim, "u_wetK"),
      gl.getUniformLocation(progSim, "u_wetS")
    );

    gl.uniform2f(gl.getUniformLocation(progSim, "u_texel"), 1.0 / simW, 1.0 / simH);
    gl.uniform1f(gl.getUniformLocation(progSim, "u_dt"), dt);
    gl.uniform1f(gl.getUniformLocation(progSim, "u_evapRate"), 0.26);
    gl.uniform1f(gl.getUniformLocation(progSim, "u_flowSpeed"), 0.0014);

    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    readIdx = 1 - readIdx;
  }

  function readCanvasTile128(tx, ty, tw, th) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, readbackFbo);
    gl.viewport(0, 0, PATCH_SIZE, PATCH_SIZE);
    gl.useProgram(progReadback);
    bindReadTextures(
      progReadback,
      gl.getUniformLocation(progReadback, "u_dry"),
      gl.getUniformLocation(progReadback, "u_wetK"),
      gl.getUniformLocation(progReadback, "u_wetS")
    );
    gl.uniform4f(gl.getUniformLocation(progReadback, "u_tileRect"), tx, ty, tw, th);
    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.readPixels(0, 0, PATCH_SIZE, PATCH_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, readbackPixels);
    return readbackPixels;
  }

  // ── Live In-Browser ONNX Neural Painter ────────────────────────────────────
  const config = window.AQUARELLE_CONFIG || { modelUrl: "models/aquarelle_nn.onnx", holdSeconds: 20, playlist: [] };
  let ortSession = null;
  let nnStatus = "Checking ONNX model...";

  // Offscreen 2D canvas for cropping raw photo tiles to 128x128
  const photoScratch = document.createElement("canvas");
  photoScratch.width = PATCH_SIZE;
  photoScratch.height = PATCH_SIZE;
  const photoCtx = photoScratch.getContext("2d", { willReadFrequently: true });

  async function initONNXModel() {
    if (!window.ort || !config.modelUrl) {
      nnStatus = "Offline / JSON replay mode";
      return false;
    }
    try {
      window.ort.env.wasm.numThreads = 1;
      ortSession = await window.ort.InferenceSession.create(config.modelUrl, {
        executionProviders: ["wasm"],
      });
      nnStatus = "Live ONNX NN ready";
      return true;
    } catch (err) {
      nnStatus = "No ONNX model yet (replaying strokes.json)";
      console.info("[aquarelle] ONNX model not loaded:", err.message || err);
      return false;
    }
  }

  async function predictTileStrokes(imgEl, tile) {
    if (!ortSession || !imgEl) return [];
    const { tx, ty, tw, th, progress, stage, minErr } = tile;

    // 1. Crop target photo tile -> 128x128 RGBA
    const sx = tx * imgEl.naturalWidth;
    const sy = ty * imgEl.naturalHeight;
    const sw = tw * imgEl.naturalWidth;
    const sh = th * imgEl.naturalHeight;
    photoCtx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, PATCH_SIZE, PATCH_SIZE);
    const tgtRGBA = photoCtx.getImageData(0, 0, PATCH_SIZE, PATCH_SIZE).data;

    // 2. Read live WebGL2 canvas tile -> 128x128 RGBA (bottom-to-top in readPixels -> flip row)
    const canRGBA = readCanvasTile128(tx, ty, tw, th);

    // 3. Pack [1, 10, 128, 128] NCHW float32 tensor & measure mean residual error
    const hw = PATCH_SIZE * PATCH_SIZE;
    const inputArr = new Float32Array(10 * hw);
    let errSum = 0.0;
    for (let y = 0; y < PATCH_SIZE; y++) {
      const glRow = PATCH_SIZE - 1 - y;
      for (let x = 0; x < PATCH_SIZE; x++) {
        const dstIdx = y * PATCH_SIZE + x;
        const tOff = dstIdx * 4;
        const cOff = (glRow * PATCH_SIZE + x) * 4;

        const tr = tgtRGBA[tOff] / 255.0;
        const tg = tgtRGBA[tOff + 1] / 255.0;
        const tb = tgtRGBA[tOff + 2] / 255.0;
        const cr = canRGBA[cOff] / 255.0;
        const cg = canRGBA[cOff + 1] / 255.0;
        const cb = canRGBA[cOff + 2] / 255.0;

        const dr = tr - cr;
        const dg = tg - cg;
        const db = tb - cb;
        errSum += Math.abs(dr) + Math.abs(dg) + Math.abs(db);

        inputArr[0 * hw + dstIdx] = tr;
        inputArr[1 * hw + dstIdx] = tg;
        inputArr[2 * hw + dstIdx] = tb;
        inputArr[3 * hw + dstIdx] = cr;
        inputArr[4 * hw + dstIdx] = cg;
        inputArr[5 * hw + dstIdx] = cb;
        inputArr[6 * hw + dstIdx] = dr;
        inputArr[7 * hw + dstIdx] = dg;
        inputArr[8 * hw + dstIdx] = db;
        inputArr[9 * hw + dstIdx] = progress;
      }
    }

    // Adaptive focal detail: skip flat regions that already match target!
    const meanAbsErr = errSum / (3.0 * hw);
    if (minErr && meanAbsErr < minErr) {
      return [];
    }

    const tensor = new window.ort.Tensor("float32", inputArr, [1, 10, PATCH_SIZE, PATCH_SIZE]);
    const results = await ortSession.run({ image_pair: tensor });
    const out = results.strokes.data;
    const P = PIGMENTS.length;
    const D = 10 + P; // cx, cy, cos2a, sin2a, hl, hw, bend, flat, pigments[P], load, wetness
    const strokes = [];

    // Exact affine mapping from square tile -> full canvas isotropic space
    const sxIso = tw * paintAspect;
    const syIso = th;

    for (let i = 0; i < 16; i++) {
      const base = i * D;
      const load = out[base + 8 + P];
      if (load < 0.05) continue;
      const pigments = [];
      for (let p = 0; p < P; p++) pigments.push(out[base + 8 + p]);

      // 180°-invariant double-angle decoding
      const localAngle = 0.5 * Math.atan2(out[base + 3], out[base + 2]);
      const cosA = Math.cos(localAngle);
      const sinA = Math.sin(localAngle);
      const vx = cosA * sxIso;
      const vy = sinA * syIso;
      const nx = -sinA * sxIso;
      const ny = cosA * syIso;

      strokes.push({
        cx: tx + out[base + 0] * tw,
        cy: ty + out[base + 1] * th,
        angle: Math.atan2(vy, vx),
        hl: out[base + 4] * Math.hypot(vx, vy),
        hw: out[base + 5] * Math.hypot(nx, ny),
        bend: out[base + 6],
        flat: out[base + 7],
        pigments,
        load,
        wetness: out[base + 9 + P],
        stage,
      });
    }
    return strokes;
  }

  // ── Playback & Screensaver Playlist State ──────────────────────────────────
  let mode = "idle"; // "json" | "nn" | "freehand"
  let currentTitle = "Aquarelle";
  let strokeQueue = [];
  let activeSweeps = []; // Live directionally-sweeping strokes [{ stroke, tCur, speed, idx }]
  let stagePauseTimer = 0;
  let lastStageSeen = -1;
  let strokesPainted = 0;
  let totalExpectedStrokes = 0;
  let currentJsonPainting = null;

  // Live NN state
  let activePhotoImg = null;
  let nnTileQueue = [];
  let nnInferring = false;

  // Playlist & Smart Auto-Layout multi-monitor state
  let rawPlaylist = Array.isArray(config.playlist) ? config.playlist.slice() : [];
  let playlist = rawPlaylist.slice();
  let playlistIdx = -1;
  let nextStrokeDelay = 0.35;
  let holdTimer = 0;
  let peerWaitTimer = 0;
  let paused = false;
  let showBezel = 0.0;

  // Dual-monitor coordination: isSpanning=true -> 1 ultra-wide painting across all screens;
  // isSpanning=false -> Gallery Diptych (each monitor paints its own full framed photo!)
  let isSpanning = totalScreens > 1 && layoutPref === "panorama";
  let roundId = 0;
  let myRoundId = 0;
  let sentDoneForRound = false;
  let peerAssignments = {}; // screenIdx -> { url, seed, roundId }
  let connectedPeers = new Set();
  let peerDoneScreens = new Set();
  let hasReceivedPeerInit = false;

  function shuffleArray(arr) {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = out[i];
      out[i] = out[j];
      out[j] = tmp;
    }
    return out;
  }

  if (config.shuffle && playlist.length > 1) {
    playlist = shuffleArray(playlist);
  }

  function nextPlaylistUrl(excludeUrl) {
    if (playlist.length === 0) return null;
    for (let tries = 0; tries < playlist.length; tries++) {
      playlistIdx++;
      if (playlistIdx >= playlist.length) {
        playlistIdx = 0;
        if (config.shuffle && rawPlaylist.length > 1) {
          const prevLast = playlist[playlist.length - 1];
          playlist = shuffleArray(rawPlaylist);
          if (playlist[0] === prevLast) {
            const tmp = playlist[0];
            playlist[0] = playlist[playlist.length - 1];
            playlist[playlist.length - 1] = tmp;
          }
        }
      }
      const candidate = playlist[playlistIdx];
      if (!excludeUrl || candidate !== excludeUrl || playlist.length === 1) {
        return candidate;
      }
    }
    return playlist[0];
  }

  function shouldSpanAspect(aspect) {
    if (totalScreens <= 1) return false;
    if (layoutPref === "panorama") return true;
    if (layoutPref === "diptych") return false;
    return aspect >= PANORAMA_ASPECT_THRESHOLD;
  }

  const dropOverlay = document.getElementById("dropOverlay");

  function updateHUD() {
    // Clean gallery screensaver mode — no HUD overlay
  }

  function startJsonPainting(data, broadcast) {
    mode = "json";
    currentJsonPainting = data;
    activePhotoImg = null;
    nnTileQueue = [];
    currentTitle = data.title || "Aquarelle Study";
    paperRGB = (data.paper && data.paper.reflectance) ? data.paper.reflectance.slice() : DEFAULT_PAPER.slice();
    allocateForAspect(data.aspect || 1.6);
    clearPaper();
    strokeQueue = data.strokes.slice();
    activeSweeps = [];
    stagePauseTimer = 0.25;
    lastStageSeen = -1;
    strokesPainted = 0;
    totalExpectedStrokes = data.strokes.length;
    nextStrokeDelay = 0.25;
    holdTimer = 0;
    peerWaitTimer = 0;
    sentDoneForRound = false;
    updateHUD();
    if (broadcast && isPrimary && isSpanning) {
      bc.postMessage({ cmd: "initSpan", aspect: paintAspect, paper: paperRGB, title: currentTitle });
    }
  }

  function startLiveNNPhoto(imgEl, title) {
    mode = "nn";
    currentJsonPainting = null;
    activePhotoImg = imgEl;
    currentTitle = title || "Live Neural Watercolor";
    paperRGB = DEFAULT_PAPER.slice();
    const aspect = imgEl.naturalWidth / Math.max(1, imgEl.naturalHeight);
    allocateForAspect(aspect);
    clearPaper();

    // Adaptive 4-pass coarse-to-fine tile schedule (skips flat areas via minErr;
    // avoids tiny 6x6 stamp grids!)
    nnTileQueue = [];
    for (const [gridN, progress, stage, minErr] of [
      [1, 0.00, 0, 0.00],
      [2, 0.35, 1, 0.03],
      [3, 0.72, 2, 0.055],
      [4, 0.98, 3, 0.075],
    ]) {
      const tw = 1.0 / gridN;
      const th = 1.0 / gridN;
      for (let gy = 0; gy < gridN; gy++) {
        for (let gx = 0; gx < gridN; gx++) {
          nnTileQueue.push({ tx: gx * tw, ty: gy * th, tw, th, progress, stage, minErr });
        }
      }
    }
    strokeQueue = [];
    strokesPainted = 0;
    totalExpectedStrokes = 0;
    nextStrokeDelay = 0.25;
    holdTimer = 0;
    peerWaitTimer = 0;
    sentDoneForRound = false;
    updateHUD();
    if (isPrimary && isSpanning) {
      bc.postMessage({ cmd: "initSpan", aspect: paintAspect, paper: paperRGB, title: currentTitle });
    }
  }

  function loadImageElement(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Failed to load image: " + url));
      img.src = url;
    });
  }

  function cleanTitle(pathStr) {
    return pathStr.split("/").pop().replace(/\.strokes\.json$|\.[^.]+$/, "").replace(/[_-]+/g, " ");
  }

  function startHybridPhoto(imgEl, title, opts) {
    if (!window.AquarelleHybrid) {
      if (ortSession) startLiveNNPhoto(imgEl, title);
      return;
    }
    const seed = (opts && opts.seed) || 42;
    const broadcast = opts && opts.broadcast !== undefined ? opts.broadcast : isSpanning;
    activePhotoImg = imgEl;
    currentTitle = title || "Hybrid Watercolor";
    // Yield one frame before planning (~350ms)
    setTimeout(() => {
      const plan = window.AquarelleHybrid.planFromImage(imgEl, PIGMENTS, DEFAULT_PAPER, { planSize: 320, seed });
      plan.title = currentTitle;
      startJsonPainting(plan, broadcast);
      activePhotoImg = imgEl; // keep reference so pressing M can compare Hybrid vs NN live!
    }, 20);
  }

  async function loadEntryLocal(url, seed, broadcast) {
    if (url.endsWith(".json")) {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const data = await resp.json();
      startJsonPainting(data, broadcast);
      return data.aspect || 1.5;
    }
    const img = await loadImageElement(url);
    const aspect = img.naturalWidth / Math.max(1, img.naturalHeight);
    if (engineMode === "hybrid" && window.AquarelleHybrid) {
      startHybridPhoto(img, cleanTitle(url), { seed, broadcast });
    } else if (ortSession) {
      startLiveNNPhoto(img, cleanTitle(url));
    } else if (window.AquarelleHybrid) {
      startHybridPhoto(img, cleanTitle(url), { seed, broadcast });
    } else if (window.DEFAULT_AQUARELLE_PAINTING) {
      startJsonPainting(window.DEFAULT_AQUARELLE_PAINTING, broadcast);
    }
    return aspect;
  }

  async function advancePlaylist() {
    if (!isPrimary) {
      bc.postMessage({ cmd: "reqNext" });
      return;
    }
    roundId++;
    myRoundId = roundId;
    peerDoneScreens.clear();
    peerAssignments = {};
    peerWaitTimer = 0;

    if (explicitPaintingUrl) {
      try {
        if (explicitPaintingUrl.endsWith(".json")) {
          const resp = await fetch(explicitPaintingUrl);
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          const data = await resp.json();
          isSpanning = shouldSpanAspect(data.aspect || 1.5);
          startJsonPainting(data, isSpanning);
        } else {
          const img = await loadImageElement(explicitPaintingUrl);
          const aspect = img.naturalWidth / Math.max(1, img.naturalHeight);
          isSpanning = shouldSpanAspect(aspect);
          startHybridPhoto(img, cleanTitle(explicitPaintingUrl), { seed: 42, broadcast: isSpanning });
        }
        if (!isSpanning && totalScreens > 1) {
          for (let s = 1; s < totalScreens; s++) {
            const assign = { screen: s, url: explicitPaintingUrl, seed: 42 + s * 97 + roundId * 13, roundId };
            peerAssignments[s] = assign;
            bc.postMessage({ cmd: "diptychLoad", ...assign });
          }
        }
        return;
      } catch (e) {
        console.warn("[aquarelle] Could not load explicit painting:", e);
      }
    }

    if (playlist.length > 0 && (window.AquarelleHybrid || ortSession)) {
      const url0 = nextPlaylistUrl();
      try {
        if (url0.endsWith(".json")) {
          const resp = await fetch(url0);
          if (!resp.ok) throw new Error("HTTP " + resp.status);
          const data = await resp.json();
          isSpanning = shouldSpanAspect(data.aspect || 1.5);
          startJsonPainting(data, isSpanning);
        } else {
          const img0 = await loadImageElement(url0);
          const aspect0 = img0.naturalWidth / Math.max(1, img0.naturalHeight);
          isSpanning = shouldSpanAspect(aspect0);
          if (engineMode === "nn" && ortSession) {
            startLiveNNPhoto(img0, cleanTitle(url0));
          } else {
            startHybridPhoto(img0, cleanTitle(url0), { seed: 42 + roundId * 7, broadcast: isSpanning });
          }
        }

        // Gallery Diptych mode: assign distinct photos to secondary monitors!
        if (!isSpanning && totalScreens > 1) {
          for (let s = 1; s < totalScreens; s++) {
            const peerUrl = nextPlaylistUrl(url0);
            const assign = { screen: s, url: peerUrl, seed: 42 + s * 97 + roundId * 13, roundId };
            peerAssignments[s] = assign;
            bc.postMessage({ cmd: "diptychLoad", ...assign });
          }
        }
        return;
      } catch (e) {
        console.warn("[aquarelle] Playlist item failed:", url0, e);
      }
    }

    const jsonItems = playlist.filter((u) => u.endsWith(".json"));
    if (jsonItems.length > 0) {
      playlistIdx = (playlistIdx + 1) % jsonItems.length;
      try {
        isSpanning = totalScreens > 1 && layoutPref === "panorama";
        await loadEntryLocal(jsonItems[playlistIdx], 42, isSpanning);
        return;
      } catch (e) {
        console.warn("[aquarelle] JSON item failed:", e);
      }
    }
    if (window.DEFAULT_AQUARELLE_PAINTING) {
      isSpanning = shouldSpanAspect(window.DEFAULT_AQUARELLE_PAINTING.aspect || 1.5);
      startJsonPainting(window.DEFAULT_AQUARELLE_PAINTING, isSpanning);
    }
  }

  function replayCurrent(fromBroadcast) {
    if (!isPrimary && !fromBroadcast) {
      bc.postMessage({ cmd: "reqReplay" });
      return;
    }
    if (isPrimary && !isSpanning && totalScreens > 1) {
      peerDoneScreens.clear();
      peerWaitTimer = 0;
      bc.postMessage({ cmd: "replayLocal" });
    }
    if (mode === "nn" && activePhotoImg) {
      startLiveNNPhoto(activePhotoImg, currentTitle);
    } else if (currentJsonPainting) {
      startJsonPainting(currentJsonPainting, isPrimary && isSpanning);
    } else {
      clearPaper();
    }
  }

  // ── Click to Toggle Fullscreen ─────────────────────────────────────────────
  canvas.addEventListener("click", () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  });

  // ── Drag & Drop Raw Photos OR *.strokes.json ──────────────────────────────
  window.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropOverlay.classList.add("visible");
  });
  window.addEventListener("dragleave", (e) => {
    if (e.relatedTarget === null) dropOverlay.classList.remove("visible");
  });
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    dropOverlay.classList.remove("visible");
    const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!file) return;

    if (file.name.endsWith(".json")) {
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(reader.result);
          if (parsed && Array.isArray(parsed.strokes)) startJsonPainting(parsed, true);
        } catch (err) {
          console.error("Invalid strokes JSON:", err);
        }
      };
      reader.readAsText(file);
    } else if (file.type.startsWith("image/")) {
      const url = URL.createObjectURL(file);
      loadImageElement(url).then((img) => {
        if (engineMode === "nn" && ortSession) {
          startLiveNNPhoto(img, cleanTitle(file.name));
        } else {
          startHybridPhoto(img, cleanTitle(file.name));
        }
        URL.revokeObjectURL(url);
      });
    }
  });

  // ── BroadcastChannel Sync (Smart Auto-Layout: Diptych + Panorama) ──────────
  bc.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;

    if (msg.cmd === "hello" && isPrimary && msg.screen > 0) {
      connectedPeers.add(msg.screen);
      if (isSpanning) {
        bc.postMessage({ cmd: "initSpan", aspect: paintAspect, paper: paperRGB, title: currentTitle });
        if (currentJsonPainting && strokesPainted > 0) {
          const alreadyPainted = currentJsonPainting.strokes.slice(0, strokesPainted);
          bc.postMessage({ cmd: "catchupStrokes", screen: msg.screen, strokes: alreadyPainted });
        }
      } else if (peerAssignments[msg.screen]) {
        bc.postMessage({ cmd: "diptychLoad", ...peerAssignments[msg.screen] });
      }
    } else if (msg.cmd === "diptychLoad" && !isPrimary && msg.screen === screenIndex) {
      hasReceivedPeerInit = true;
      isSpanning = false;
      myRoundId = msg.roundId || 0;
      sentDoneForRound = false;
      loadEntryLocal(msg.url, msg.seed, false).catch((err) => {
        console.warn("[aquarelle] Diptych peer load failed:", msg.url, err);
      });
    } else if ((msg.cmd === "initSpan" || msg.cmd === "initCanvas") && !isPrimary) {
      hasReceivedPeerInit = true;
      isSpanning = true;
      mode = "span_peer";
      strokeQueue = [];
      activeSweeps = [];
      nnTileQueue = [];
      paperRGB = msg.paper || DEFAULT_PAPER.slice();
      currentTitle = msg.title || "Aquarelle";
      allocateForAspect(msg.aspect || 2.4);
      clearPaper();
      updateHUD();
    } else if (msg.cmd === "catchupStrokes" && !isPrimary && msg.screen === screenIndex && Array.isArray(msg.strokes)) {
      for (let i = 0; i < msg.strokes.length; i++) {
        applyStroke(msg.strokes[i], i, 0.0, 1.0);
      }
    } else if (msg.cmd === "stroke") {
      if (!isPrimary && isSpanning) {
        applyStroke(msg.stroke, msg.idx || 0, msg.tStart, msg.tEnd);
      } else if (msg.freehand && isSpanning) {
        applyStroke(msg.stroke, msg.idx || 0, msg.tStart, msg.tEnd);
      }
    } else if (msg.cmd === "screenDone" && isPrimary && msg.roundId === roundId) {
      peerDoneScreens.add(msg.screen);
    } else if (msg.cmd === "reqNext" && isPrimary) {
      advancePlaylist();
    } else if (msg.cmd === "reqReplay" && isPrimary) {
      replayCurrent(false);
    } else if (msg.cmd === "replayLocal" && !isPrimary && !isSpanning) {
      replayCurrent(true);
    } else if (msg.cmd === "clear") {
      clearPaper();
      strokeQueue = [];
      activeSweeps = [];
      nnTileQueue = [];
      updateHUD();
    } else if (msg.cmd === "pause") {
      paused = msg.paused;
    } else if (msg.cmd === "bezel") {
      showBezel = msg.showBezel;
    } else if (msg.cmd === "quit") {
      window.close();
    }
  };

  // ── Keyboard Shortcuts ─────────────────────────────────────────────────────
  function savePNG() {
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `aquarelle-screen${screenIndex}-${Date.now()}.png`;
      a.click();
      URL.revokeObjectURL(url);
    }, "image/png");
  }

  window.addEventListener("keydown", (e) => {
    const k = e.key.toLowerCase();
    if (k === " " || k === "r") {
      e.preventDefault();
      replayCurrent();
    } else if (k === "n") {
      advancePlaylist();
    } else if (k === "m") {
      engineMode = engineMode === "hybrid" ? "nn" : "hybrid";
      if (engineMode === "nn" && !ortSession) {
        engineMode = "hybrid";
      } else if (activePhotoImg) {
        if (engineMode === "nn") startLiveNNPhoto(activePhotoImg, currentTitle);
        else startHybridPhoto(activePhotoImg, currentTitle);
      } else {
        advancePlaylist();
      }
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

  // ── Resize & Main Loop ─────────────────────────────────────────────────────
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(window.innerWidth * dpr));
    canvas.height = Math.max(1, Math.round(window.innerHeight * dpr));
  }
  window.addEventListener("resize", resize);
  resize();

  let lastTs = 0;
  function frame(ts) {
    if (!lastTs) lastTs = ts;
    const dt = Math.min((ts - lastTs) * 0.001, 0.033);
    lastTs = ts;

    if (!paused) {
      // Primary always drives its own queue; Secondary also drives its own queue in Diptych mode!
      const runsOwnQueue = isPrimary || !isSpanning;
      if (runsOwnQueue) {
        if (stagePauseTimer > 0) {
          stagePauseTimer -= dt;
        } else if (activeSweeps.length > 0 || strokeQueue.length > 0) {
          // 1. Advance active directionally-sweeping strokes smoothly across the paper!
          for (let i = activeSweeps.length - 1; i >= 0; i--) {
            const sw = activeSweeps[i];
            const tNext = Math.min(1.0, sw.tCur + sw.speed * dt);
            applyStroke(sw.stroke, sw.idx, sw.tCur, tNext);
            if (isPrimary && isSpanning) {
              bc.postMessage({ cmd: "stroke", stroke: sw.stroke, idx: sw.idx, tStart: sw.tCur, tEnd: tNext });
            }
            sw.tCur = tNext;
            if (sw.tCur >= 0.999) {
              activeSweeps.splice(i, 1);
            }
          }

          // 2. Launch new sweeping strokes (paced per watercolor stage)
          if (strokeQueue.length > 0) {
            const nextStage = strokeQueue[0].stage || 0;
            if (lastStageSeen !== -1 && nextStage !== lastStageSeen && activeSweeps.length === 0) {
              stagePauseTimer = 0.85; // brief pause so washes settle & bloom between layers
              lastStageSeen = nextStage;
            } else if (lastStageSeen === -1 || nextStage === lastStageSeen) {
              lastStageSeen = nextStage;
              const isWash = strokeQueue[0].kind === "wash";
              const isPoly = Array.isArray(strokeQueue[0].pts);
              if (isWash) {
                // Bounded wet-edge washes (~140-330 total): regal sweeping mop-brush waves per stage!
                const maxConcurrent = nextStage === 0 ? 1 : (nextStage === 1 ? 2 : (nextStage === 2 ? 3 : 4));
                const sweepSpeed = nextStage === 0 ? 1.7 : (nextStage === 1 ? 3.0 : (nextStage === 2 ? 4.8 : 6.5));
                while (activeSweeps.length < maxConcurrent && strokeQueue.length > 0 && (strokeQueue[0].stage || 0) === nextStage) {
                  const s = strokeQueue.shift();
                  activeSweeps.push({ stroke: s, tCur: 0.0, speed: sweepSpeed, idx: strokesPainted });
                  strokesPainted++;
                }
                updateHUD();
              } else if (isPoly) {
                // Variable-width polyline strokes
                const maxConcurrent = nextStage === 0 ? 1 : (nextStage === 1 ? 2 : 3);
                const sweepSpeed = nextStage === 0 ? 3.2 : (nextStage === 1 ? 4.8 : 6.2);
                while (activeSweeps.length < maxConcurrent && strokeQueue.length > 0 && (strokeQueue[0].stage || 0) === nextStage) {
                  const s = strokeQueue.shift();
                  activeSweeps.push({ stroke: s, tCur: 0.0, speed: sweepSpeed, idx: strokesPainted });
                  strokesPainted++;
                }
                updateHUD();
              } else {
                // Legacy v1/v2 or ONNX chisel strokes
                nextStrokeDelay -= dt;
                if (nextStrokeDelay <= 0) {
                  const s = strokeQueue.shift();
                  applyStroke(s, strokesPainted);
                  if (isPrimary && isSpanning) {
                    bc.postMessage({ cmd: "stroke", stroke: s, idx: strokesPainted });
                  }
                  strokesPainted++;
                  updateHUD();
                  nextStrokeDelay = nextStage === 0 ? 0.11 : (nextStage === 1 ? 0.07 : 0.045);
                }
              }
            }
          }
        } else if (mode === "nn" && nnTileQueue.length > 0 && !nnInferring) {
          // Closed-loop neural inference: read current live WebGL2 canvas -> predict next tile!
          nnInferring = true;
          const tile = nnTileQueue.shift();
          predictTileStrokes(activePhotoImg, tile)
            .then((newStrokes) => {
              strokeQueue.push(...newStrokes);
              updateHUD();
            })
            .catch((err) => console.error("[aquarelle] NN tile inference error:", err))
            .finally(() => {
              nnInferring = false;
            });
        } else if ((mode === "json" || mode === "nn") && !nnInferring) {
          if (!isPrimary) {
            // Secondary diptych monitor notifies Primary once its painting finishes
            if (!sentDoneForRound) {
              sentDoneForRound = true;
              bc.postMessage({ cmd: "screenDone", screen: screenIndex, roundId: myRoundId });
            }
          } else {
            // Primary waits until connected diptych peers also finish (or 15s fallback) before holdSeconds
            let peersReady = true;
            if (!isSpanning && connectedPeers.size > 0) {
              for (const p of connectedPeers) {
                if (!peerDoneScreens.has(p)) {
                  peersReady = false;
                  break;
                }
              }
            }
            if (!peersReady && peerWaitTimer < 15.0) {
              peerWaitTimer += dt;
            } else {
              holdTimer += dt;
              if (holdTimer > (config.holdSeconds || 20)) {
                holdTimer = 0;
                advancePlaylist();
              }
            }
          }
        }
      }

      stepSimulation(dt * 0.5);
      stepSimulation(dt * 0.5);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.useProgram(progDisplay);

    bindReadTextures(
      progDisplay,
      gl.getUniformLocation(progDisplay, "u_dry"),
      gl.getUniformLocation(progDisplay, "u_wetK"),
      gl.getUniformLocation(progDisplay, "u_wetS")
    );
    gl.uniform2f(gl.getUniformLocation(progDisplay, "u_texel"), 1.0 / simW, 1.0 / simH);
    gl.uniform2f(gl.getUniformLocation(progDisplay, "u_canvasSize"), canvas.width, canvas.height);
    gl.uniform1f(gl.getUniformLocation(progDisplay, "u_paintAspect"), paintAspect);
    gl.uniform1i(gl.getUniformLocation(progDisplay, "u_screen"), isSpanning ? screenIndex : 0);
    gl.uniform1i(gl.getUniformLocation(progDisplay, "u_screens"), isSpanning ? totalScreens : 1);
    gl.uniform3fv(gl.getUniformLocation(progDisplay, "u_paper"), paperRGB);
    gl.uniform1f(gl.getUniformLocation(progDisplay, "u_showBezel"), showBezel);

    gl.bindVertexArray(quadVAO);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    requestAnimationFrame(frame);
  }

  // ── Bootstrap ──────────────────────────────────────────────────────────────
  clearPaper();
  updateHUD();

  initONNXModel().then(() => {
    updateHUD();
    if (isPrimary) {
      advancePlaylist();
    } else {
      // Handshake with Primary (retry briefly in case Secondary opened before Primary)
      bc.postMessage({ cmd: "hello", screen: screenIndex });
      setTimeout(() => {
        if (!hasReceivedPeerInit) bc.postMessage({ cmd: "hello", screen: screenIndex });
      }, 400);
      setTimeout(() => {
        if (!hasReceivedPeerInit) bc.postMessage({ cmd: "hello", screen: screenIndex });
      }, 1200);
    }
  });

  requestAnimationFrame(frame);
})();
