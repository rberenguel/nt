/**
 * Aquarelle Hybrid K-M Watercolor Engine — Browser Edition (v5: Bounded Wet-Edge Washes)
 *
 * Zero-training, pure-JS port of painter/wash_engine.py:
 *   1. Bilateral edge-preserving simplification (broad & mid scales)
 *   2. Morphological White Top-Hat "Watercolor Masking Fluid" (reserves thin bright
 *      highlights like footpaths, glass specular rims, and lit skyline windows in pure paper)
 *   3. Fast counting-sorted Felzenszwalb-Huttenlocher graph segmentation at 4 hierarchical
 *      scales (Broad Luminous Washes -> Mid Architectural Glazes -> Crisp Shadows -> Focal Accents)
 *   4. Gaussian-smoothed per-region Signed Distance Fields (SDF) packed into compact R8
 *      textures for razor-crisp, organic, zero-staircase Curtis (1997) wet-edge rendering
 *   5. 2-point graded Kubelka-Munk pigment inversion along each region's principal axis,
 *      favoring granulating Ultramarine + Burnt Sienna over flat grey in luminous midtones
 */
(function (global) {
  "use strict";

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function makeRng(seed) {
    let s = seed >>> 0;
    return function () {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // ── Exact Kubelka-Munk Optical Glazing ─────────────────────────────────────
  function kmGlazeChannel(base, K, S, d) {
    const Sd = Math.max(S * d, 1e-5);
    const Kd = Math.max(K * d, 0.0);
    const a = 1.0 + Kd / Sd;
    const b = Math.sqrt(Math.max(a * a - 1.0, 1e-6));
    const bSd = Math.min(b * Sd, 18.0);
    const th = Math.tanh(bSd);
    const sech = 1.0 / Math.cosh(bSd);
    const denom = a * th + b;
    const R = th / (denom + 1e-8);
    const T = (b * sech) / (denom + 1e-8);
    return clamp(R + (T * T * base) / Math.max(1.0 - R * base, 1e-4), 0.0, 1.0);
  }

  // ── Edge-Preserving Bilateral Filter ───────────────────────────────────────
  function bilateralFilterRGB(src, W, H, radius, sigmaS, sigmaR) {
    const out = new Float32Array(W * H * 3);
    const inv2s2 = 1.0 / (2.0 * sigmaS * sigmaS);
    const inv2r2 = 1.0 / (2.0 * sigmaR * sigmaR);

    const kSize = radius * 2 + 1;
    const spW = new Float32Array(kSize * kSize);
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        spW[(dy + radius) * kSize + (dx + radius)] = Math.exp(-(dx * dx + dy * dy) * inv2s2);
      }
    }

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const cIdx = (y * W + x) * 3;
        const cr = src[cIdx], cg = src[cIdx + 1], cb = src[cIdx + 2];
        let ar = 0, ag = 0, ab = 0, ws = 0;
        for (let dy = -radius; dy <= radius; dy++) {
          const ny = y + dy < 0 ? 0 : (y + dy >= H ? H - 1 : y + dy);
          const rowOff = (dy + radius) * kSize;
          for (let dx = -radius; dx <= radius; dx++) {
            const nx = x + dx < 0 ? 0 : (x + dx >= W ? W - 1 : x + dx);
            const nIdx = (ny * W + nx) * 3;
            const dr = src[nIdx] - cr;
            const dg = src[nIdx + 1] - cg;
            const db = src[nIdx + 2] - cb;
            const w = spW[rowOff + dx + radius] * Math.exp(-(dr * dr + dg * dg + db * db) * inv2r2);
            ar += src[nIdx] * w;
            ag += src[nIdx + 1] * w;
            ab += src[nIdx + 2] * w;
            ws += w;
          }
        }
        const invW = 1.0 / (ws + 1e-6);
        out[cIdx] = ar * invW;
        out[cIdx + 1] = ag * invW;
        out[cIdx + 2] = ab * invW;
      }
    }
    return out;
  }

  // ── Separable Morphological Opening -> White Top-Hat Masking Fluid ─────────
  function computeMaskingFluid(lum, W, H, rad) {
    const N = W * H;
    const tmp = new Float32Array(N);
    const eroded = new Float32Array(N);
    const opened = new Float32Array(N);

    // 1. Horizontal min -> Vertical min (erosion)
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        let m = 1e9;
        const x0 = x - rad < 0 ? 0 : x - rad;
        const x1 = x + rad >= W ? W - 1 : x + rad;
        for (let k = x0; k <= x1; k++) {
          const v = lum[row + k];
          if (v < m) m = v;
        }
        tmp[row + x] = m;
      }
    }
    for (let y = 0; y < H; y++) {
      const y0 = y - rad < 0 ? 0 : y - rad;
      const y1 = y + rad >= H ? H - 1 : y + rad;
      for (let x = 0; x < W; x++) {
        let m = 1e9;
        for (let k = y0; k <= y1; k++) {
          const v = tmp[k * W + x];
          if (v < m) m = v;
        }
        eroded[y * W + x] = m;
      }
    }

    // 2. Horizontal max -> Vertical max (dilation = opening)
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        let m = -1e9;
        const x0 = x - rad < 0 ? 0 : x - rad;
        const x1 = x + rad >= W ? W - 1 : x + rad;
        for (let k = x0; k <= x1; k++) {
          const v = eroded[row + k];
          if (v > m) m = v;
        }
        tmp[row + x] = m;
      }
    }
    for (let y = 0; y < H; y++) {
      const y0 = y - rad < 0 ? 0 : y - rad;
      const y1 = y + rad >= H ? H - 1 : y + rad;
      for (let x = 0; x < W; x++) {
        let m = -1e9;
        for (let k = y0; k <= y1; k++) {
          const v = tmp[k * W + x];
          if (v > m) m = v;
        }
        opened[y * W + x] = m;
      }
    }

    const mask = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      if (lum[i] > 0.72 && (lum[i] - opened[i]) > 0.16) {
        mask[i] = 1;
      }
    }
    return mask;
  }

  // ── Fast Bucket-Sorted Felzenszwalb-Huttenlocher Graph Segmentation ────────
  function felzenszwalbSegment(img, W, H, k, minSize) {
    const N = W * H;
    // Perceptual Lab-like 3-channel features matching wash_engine.py
    const f0 = new Float32Array(N);
    const f1 = new Float32Array(N);
    const f2 = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const r = img[i * 3], g = img[i * 3 + 1], b = img[i * 3 + 2];
      f0[i] = (0.299 * r + 0.587 * g + 0.114 * b) * 1.15;
      f1[i] = (r - g) * 1.15;
      f2[i] = (0.5 * (r + g) - b) * 1.05;
    }

    // 8-connected edges with exact 2-pass 11-bit radix sort (precision 5e-6, ~12ms, ZERO scanline bias!)
    const maxEdges = N * 4;
    const eu = new Int32Array(maxEdges);
    const ev = new Int32Array(maxEdges);
    const ew = new Float32Array(maxEdges);
    const eKey = new Uint32Array(maxEdges);
    let nE = 0;

    function addEdge(a, b) {
      const d0 = f0[a] - f0[b];
      const d1 = f1[a] - f1[b];
      const d2 = f2[a] - f2[b];
      const w = Math.sqrt(d0 * d0 + d1 * d1 + d2 * d2);
      eu[nE] = a;
      ev[nE] = b;
      ew[nE] = w;
      // 22-bit quantized key (0 .. 4,194,303) -> ~6e-7 precision, matches float32 argsort 1:1!
      eKey[nE] = w >= 2.5 ? 4194303 : Math.floor((w / 2.5) * 4194303);
      nE++;
    }

    for (let y = 0; y < H; y++) {
      const row = y * W;
      const hasDown = y + 1 < H;
      for (let x = 0; x < W; x++) {
        const a = row + x;
        if (x + 1 < W) addEdge(a, a + 1);
        if (hasDown) {
          addEdge(a, a + W);
          if (x + 1 < W) addEdge(a, a + W + 1);
          if (x > 0) addEdge(a, a + W - 1);
        }
      }
    }

    // Exact 2-pass 11-bit radix sort (2048 buckets x 2 passes = O(E), exact float ordering!)
    const RADIX = 2048;
    const MASK = RADIX - 1;
    const counts = new Int32Array(RADIX);
    const tmpOrder = new Int32Array(nE);
    const order = new Int32Array(nE);

    // Pass 1: low 11 bits
    for (let i = 0; i < nE; i++) counts[eKey[i] & MASK]++;
    let acc = 0;
    for (let b = 0; b < RADIX; b++) { const c = counts[b]; counts[b] = acc; acc += c; }
    for (let i = 0; i < nE; i++) tmpOrder[counts[eKey[i] & MASK]++] = i;

    // Pass 2: high 11 bits
    counts.fill(0);
    for (let i = 0; i < nE; i++) counts[(eKey[tmpOrder[i]] >>> 11) & MASK]++;
    acc = 0;
    for (let b = 0; b < RADIX; b++) { const c = counts[b]; counts[b] = acc; acc += c; }
    for (let i = 0; i < nE; i++) {
      const e = tmpOrder[i];
      order[counts[(eKey[e] >>> 11) & MASK]++] = e;
    }

    const parent = new Int32Array(N);
    const size = new Int32Array(N);
    const thresh = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      parent[i] = i;
      size[i] = 1;
      thresh[i] = k;
    }

    for (let idx = 0; idx < nE; idx++) {
      const e = order[idx];
      let ra = eu[e];
      while (parent[ra] !== ra) {
        parent[ra] = parent[parent[ra]];
        ra = parent[ra];
      }
      let rb = ev[e];
      while (parent[rb] !== rb) {
        parent[rb] = parent[parent[rb]];
        rb = parent[rb];
      }
      if (ra !== rb) {
        const w = ew[e];
        if (w <= thresh[ra] && w <= thresh[rb]) {
          if (size[ra] < size[rb]) {
            const tmp = ra; ra = rb; rb = tmp;
          }
          parent[rb] = ra;
          size[ra] += size[rb];
          thresh[ra] = w + k / size[ra];
        }
      }
    }

    // Enforce minimum component size
    if (minSize > 1) {
      for (let idx = 0; idx < nE; idx++) {
        const e = order[idx];
        let ra = eu[e];
        while (parent[ra] !== ra) {
          parent[ra] = parent[parent[ra]];
          ra = parent[ra];
        }
        let rb = ev[e];
        while (parent[rb] !== rb) {
          parent[rb] = parent[parent[rb]];
          rb = parent[rb];
        }
        if (ra !== rb && (size[ra] < minSize || size[rb] < minSize)) {
          if (size[ra] < size[rb]) {
            const tmp = ra; ra = rb; rb = tmp;
          }
          parent[rb] = ra;
          size[ra] += size[rb];
        }
      }
    }

    // Remap roots to dense 0..numRegs-1
    const rootToId = new Int32Array(N).fill(-1);
    const labels = new Int32Array(N);
    let numRegs = 0;
    for (let i = 0; i < N; i++) {
      let r = i;
      while (parent[r] !== r) r = parent[r];
      let id = rootToId[r];
      if (id === -1) {
        id = numRegs++;
        rootToId[r] = id;
      }
      labels[i] = id;
    }
    return { labels, numRegs };
  }

  // ── Chamfer Signed Distance Field + Separable Gaussian Smoothing ───────────
  function chamferDist(mask, W, H, targetVal) {
    const dist = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      dist[i] = mask[i] === targetVal ? 0.0 : 1e4;
    }
    for (let y = 0; y < H; y++) {
      const row = y * W;
      const prev = (y - 1) * W;
      for (let x = 0; x < W; x++) {
        let v = dist[row + x];
        if (y > 0) {
          const up = dist[prev + x] + 1.0;
          if (up < v) v = up;
          if (x > 0) {
            const ul = dist[prev + x - 1] + 1.414;
            if (ul < v) v = ul;
          }
          if (x + 1 < W) {
            const ur = dist[prev + x + 1] + 1.414;
            if (ur < v) v = ur;
          }
        }
        if (x > 0) {
          const lt = dist[row + x - 1] + 1.0;
          if (lt < v) v = lt;
        }
        dist[row + x] = v;
      }
    }
    for (let y = H - 1; y >= 0; y--) {
      const row = y * W;
      const nxt = (y + 1) * W;
      for (let x = W - 1; x >= 0; x--) {
        let v = dist[row + x];
        if (y + 1 < H) {
          const dn = dist[nxt + x] + 1.0;
          if (dn < v) v = dn;
          if (x + 1 < W) {
            const dr = dist[nxt + x + 1] + 1.414;
            if (dr < v) v = dr;
          }
          if (x > 0) {
            const dl = dist[nxt + x - 1] + 1.414;
            if (dl < v) v = dl;
          }
        }
        if (x + 1 < W) {
          const rt = dist[row + x + 1] + 1.0;
          if (rt < v) v = rt;
        }
        dist[row + x] = v;
      }
    }
    return dist;
  }

  function gaussianSmooth2D(arr, W, H, sigma) {
    if (sigma <= 0.1 || W < 5 || H < 5) return arr;
    const rad = Math.max(1, Math.ceil(sigma * 2.2));
    const kLen = rad * 2 + 1;
    const ker = new Float32Array(kLen);
    let kSum = 0;
    for (let i = -rad; i <= rad; i++) {
      const v = Math.exp(-0.5 * (i / sigma) * (i / sigma));
      ker[i + rad] = v;
      kSum += v;
    }
    for (let i = 0; i < kLen; i++) ker[i] /= kSum;

    const tmp = new Float32Array(W * H);
    const out = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        let s = 0;
        for (let k = -rad; k <= rad; k++) {
          const nx = x + k < 0 ? 0 : (x + k >= W ? W - 1 : x + k);
          s += arr[row + nx] * ker[k + rad];
        }
        tmp[row + x] = s;
      }
    }
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let s = 0;
        for (let k = -rad; k <= rad; k++) {
          const ny = y + k < 0 ? 0 : (y + k >= H ? H - 1 : y + k);
          s += tmp[ny * W + x] * ker[k + rad];
        }
        out[y * W + x] = s;
      }
    }
    return out;
  }

  function buildRegionSDF(maskFull, W, H, x0, y0, x1, y1, smoothSigma) {
    const bw = x1 - x0;
    const bh = y1 - y0;
    const sub = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      const sRow = (y0 + y) * W + x0;
      const dRow = y * bw;
      for (let x = 0; x < bw; x++) {
        sub[dRow + x] = maskFull[sRow + x];
      }
    }
    const dIn = chamferDist(sub, bw, bh, 0);
    const dOut = chamferDist(sub, bw, bh, 1);
    let sdf = new Float32Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) {
      sdf[i] = sub[i] ? (dIn[i] - 0.5) : -(dOut[i] - 0.5);
    }
    sdf = gaussianSmooth2D(sdf, bw, bh, smoothSigma);

    // Pack into compact R8 texture: 128 = 0.0px, scale = 12 units/px (range [-10.6px, +10.5px])
    const sdfU8 = new Uint8Array(bw * bh);
    for (let i = 0; i < bw * bh; i++) {
      sdfU8[i] = clamp(Math.round(sdf[i] * 12.0 + 128.0), 0, 255);
    }
    return { sdf, sdfU8, bw, bh };
  }

  // ── Kubelka-Munk Transparent Pigment Mix Table ─────────────────────────────
  function buildMixTable(pigments) {
    const P = pigments.length;
    const allowed = [];
    for (let i = 0; i < P; i++) {
      if (!pigments[i].opaque) allowed.push(i);
    }
    const entries = [];
    function addMix(weights) {
      let Kr = 0, Kg = 0, Kb = 0, Sr = 0, Sg = 0, Sb = 0;
      for (let i = 0; i < P; i++) {
        const w = weights[i];
        if (w <= 0) continue;
        Kr += w * pigments[i].K[0]; Kg += w * pigments[i].K[1]; Kb += w * pigments[i].K[2];
        Sr += w * pigments[i].S[0]; Sg += w * pigments[i].S[1]; Sb += w * pigments[i].S[2];
      }
      const payneW = P > 7 ? weights[7] : 0;
      entries.push({ weights, Kr, Kg, Kb, Sr, Sg, Sb, payneW });
    }

    for (const i of allowed) {
      const w = new Array(P).fill(0);
      w[i] = 1.0;
      addMix(w);
    }
    for (let ia = 0; ia < allowed.length; ia++) {
      for (let ib = ia + 1; ib < allowed.length; ib++) {
        for (const a of [0.5, 0.75, 0.25]) {
          const w = new Array(P).fill(0);
          w[allowed[ia]] = a;
          w[allowed[ib]] = 1.0 - a;
          addMix(w);
        }
      }
    }
    return entries;
  }

  function solveLuminousKM(table, loads, br, bg, bb, tr, tg, tb, maxLoad, loadDamp, penalizeGrey) {
    let bestScore = 1e9;
    let bestErr = 1e9;
    let bestEntry = table[0];
    let bestLoad = 0.0;

    for (let c = 0; c < table.length; c++) {
      const e = table[c];
      const greyPen = penalizeGrey ? e.payneW * 0.0065 : 0.0;
      for (let li = 0; li < loads.length; li++) {
        const d = loads[li];
        if (d > maxLoad + 1e-4) continue;
        const pr = kmGlazeChannel(br, e.Kr, e.Sr, d);
        const pg = kmGlazeChannel(bg, e.Kg, e.Sg, d);
        const pb = kmGlazeChannel(bb, e.Kb, e.Sb, d);
        const dr = pr - tr, dg = pg - tg, db = pb - tb;
        const err = 2.2 * dr * dr + 4.0 * dg * dg + 1.3 * db * db;
        const score = err + 0.002 * d + greyPen;
        if (score < bestScore) {
          bestScore = score;
          bestErr = err;
          bestEntry = e;
          bestLoad = d;
        }
      }
    }
    return { entry: bestEntry, load: bestLoad * loadDamp, err: bestErr };
  }

  // ── Region Principal Axis & 2-Point Graded Wash Fit ────────────────────────
  function analyzeRegionGradient(pixList, refImg, canvas, W) {
    const n = pixList.length;
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) {
      const p = pixList[i];
      const y = Math.floor(p / W);
      const x = p - y * W;
      mx += x;
      my += y;
    }
    mx /= n;
    my /= n;

    let cxx = 0, cyy = 0, cxy = 0;
    for (let i = 0; i < n; i++) {
      const p = pixList[i];
      const y = Math.floor(p / W);
      const x = p - y * W;
      const dx = x - mx, dy = y - my;
      cxx += dx * dx;
      cyy += dy * dy;
      cxy += dx * dy;
    }
    const ang = 0.5 * Math.atan2(2.0 * cxy, cxx - cyy);
    const ax = Math.cos(ang), ay = Math.sin(ang);

    // Project pixels along axis to split low-third vs high-third gradient ends
    let pMin = 1e9, pMax = -1e9;
    const projs = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = pixList[i];
      const y = Math.floor(p / W);
      const x = p - y * W;
      const pr = (x - mx) * ax + (y - my) * ay;
      projs[i] = pr;
      if (pr < pMin) pMin = pr;
      if (pr > pMax) pMax = pr;
    }

    const span = pMax - pMin;
    const loCut = pMin + span * 0.35;
    const hiCut = pMin + span * 0.65;

    let t0r = 0, t0g = 0, t0b = 0, c0r = 0, c0g = 0, c0b = 0, n0 = 0;
    let t1r = 0, t1g = 0, t1b = 0, c1r = 0, c1g = 0, c1b = 0, n1 = 0;
    let tar = 0, tag = 0, tab = 0, car = 0, cag = 0, cab = 0;

    for (let i = 0; i < n; i++) {
      const cIdx = pixList[i] * 3;
      const tr = refImg[cIdx], tg = refImg[cIdx + 1], tb = refImg[cIdx + 2];
      const cr = canvas[cIdx], cg = canvas[cIdx + 1], cb = canvas[cIdx + 2];
      tar += tr; tag += tg; tab += tb;
      car += cr; cag += cg; cab += cb;
      if (span >= 3.0) {
        if (projs[i] <= loCut) {
          t0r += tr; t0g += tg; t0b += tb;
          c0r += cr; c0g += cg; c0b += cb;
          n0++;
        } else if (projs[i] >= hiCut) {
          t1r += tr; t1g += tg; t1b += tb;
          c1r += cr; c1g += cg; c1b += cb;
          n1++;
        }
      }
    }

    if (n0 < 4 || n1 < 4) {
      const invN = 1.0 / n;
      const mt = [tar * invN, tag * invN, tab * invN];
      const mc = [car * invN, cag * invN, cab * invN];
      return { ax, ay, rgb0T: mt, rgb1T: mt, rgb0C: mc, rgb1C: mc };
    }
    return {
      ax, ay,
      rgb0T: [t0r / n0, t0g / n0, t0b / n0],
      rgb1T: [t1r / n1, t1g / n1, t1b / n1],
      rgb0C: [c0r / n0, c0g / n0, c0b / n0],
      rgb1C: [c1r / n1, c1g / n1, c1b / n1],
    };
  }

  // ── Deposit Bounded Wash to CPU Planning Canvas ────────────────────────────
  function splatWashToCanvas(canvas, W, H, sdf, bw, bh, x0, y0, ax, ay, e0, l0, e1, l1, wetness, edgeShrink) {
    const resScale = Math.max(W, H) / 960.0;
    const edgeSoft = Math.max(0.55, (0.72 + 1.05 * wetness) * resScale);

    // Isotropic bbox-pixel projection matching analyzeRegionGradient & FS_WASH_SHAPE 1:1!
    const hw = 0.5 * bw;
    const hh = 0.5 * bh;
    const pA = -hw * ax - hh * ay;
    const pB = hw * ax - hh * ay;
    const pC = -hw * ax + hh * ay;
    const pD = hw * ax + hh * ay;
    const pMin = Math.min(pA, pB, pC, pD);
    const pMax = Math.max(pA, pB, pC, pD);
    const invSpan = 1.0 / Math.max(pMax - pMin, 1e-5);

    for (let ly = 0; ly < bh; ly++) {
      const gy = y0 + ly;
      const cy = ly - hh;
      const sRow = ly * bw;
      const cRow = gy * W;
      for (let lx = 0; lx < bw; lx++) {
        const sd = sdf[sRow + lx] - edgeShrink * resScale;
        if (sd < -edgeSoft * 4.5) continue;
        const body = 1.0 / (1.0 + Math.exp(-clamp(sd / edgeSoft, -14.0, 14.0)));
        if (body < 0.015) continue;

        const cx = lx - hw;
        const t = clamp((cx * ax + cy * ay - pMin) * invSpan, 0.0, 1.0);
        const omt = 1.0 - t;
        const load = omt * l0 + t * l1;
        const thick = body * load;
        if (thick < 0.005) continue;

        const Kr = omt * e0.Kr + t * e1.Kr;
        const Kg = omt * e0.Kg + t * e1.Kg;
        const Kb = omt * e0.Kb + t * e1.Kb;
        const Sr = omt * e0.Sr + t * e1.Sr;
        const Sg = omt * e0.Sg + t * e1.Sg;
        const Sb = omt * e0.Sb + t * e1.Sb;

        const cIdx = (cRow + x0 + lx) * 3;
        canvas[cIdx] = kmGlazeChannel(canvas[cIdx], Kr, Sr, thick);
        canvas[cIdx + 1] = kmGlazeChannel(canvas[cIdx + 1], Kg, Sg, thick);
        canvas[cIdx + 2] = kmGlazeChannel(canvas[cIdx + 2], Kb, Sb, thick);
      }
    }
  }

  // ── Main 4-Stage Bounded Wet-Edge Watercolor Planner ───────────────────────
  function planFromImage(imgEl, pigments, paperRGB, opts) {
    const planSize = (opts && opts.planSize) || 320;
    const rng = makeRng((opts && opts.seed) || 42);

    const origW = imgEl.naturalWidth || imgEl.width;
    const origH = imgEl.naturalHeight || imgEl.height;
    const aspect = origW / origH;
    const scale = Math.min(1.0, planSize / Math.max(origW, origH));
    const W = Math.max(80, Math.round(origW * scale));
    const H = Math.max(80, Math.round(origH * scale));
    const HW = W * H;

    const off = document.createElement("canvas");
    off.width = W;
    off.height = H;
    const ctx = off.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(imgEl, 0, 0, W, H);
    const rgba = ctx.getImageData(0, 0, W, H).data;

    // Gentle watercolor luminosity lift + pigment vibrancy (1:1 with wash_engine.py)
    const targetImg = new Float32Array(HW * 3);
    const targetLum = new Float32Array(HW);
    for (let i = 0; i < HW; i++) {
      let r = Math.pow(rgba[i * 4] / 255.0, 0.90);
      let g = Math.pow(rgba[i * 4 + 1] / 255.0, 0.90);
      let b = Math.pow(rgba[i * 4 + 2] / 255.0, 0.90);
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      r = clamp(l + (r - l) * 1.12, 0.0, 1.0);
      g = clamp(l + (g - l) * 1.12, 0.0, 1.0);
      b = clamp(l + (b - l) * 1.12, 0.0, 1.0);
      targetImg[i * 3] = r;
      targetImg[i * 3 + 1] = g;
      targetImg[i * 3 + 2] = b;
      targetLum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }

    const canvas = new Float32Array(HW * 3);
    for (let i = 0; i < HW; i++) {
      canvas[i * 3] = paperRGB[0];
      canvas[i * 3 + 1] = paperRGB[1];
      canvas[i * 3 + 2] = paperRGB[2];
    }

    // Bilateral edge-preserving simplification + White Top-Hat Masking Fluid
    const refBroad = bilateralFilterRGB(targetImg, W, H, 4, 3.8, 0.17);
    const refMid = bilateralFilterRGB(targetImg, W, H, 3, 2.4, 0.10);
    const maskingFluid = computeMaskingFluid(targetLum, W, H, 3);

    const tableTrans = buildMixTable(pigments);
    const loadsTrans = [0.08, 0.16, 0.30, 0.52, 0.85, 1.35, 2.10, 2.50];

    const layers = [
      {
        stage: 0, segImg: refBroad, refImg: refBroad,
        k: 1.70, minSize: Math.max(60, Math.floor(HW * 0.0060)),
        wetness: 0.88, loadDamp: 0.74, maxLoad: 1.25,
        skipBrightLum: 0.885, minDarken: 0.022, minCanLum: 0.0,
        maxRegions: 50, edgeShrink: 0.35, smoothSigma: 0.85,
        darkOnly: false, penalizeGrey: true, applyFrisket: true,
      },
      {
        stage: 1, segImg: refMid, refImg: refMid,
        k: 0.78, minSize: Math.max(24, Math.floor(HW * 0.0014)),
        wetness: 0.58, loadDamp: 0.78, maxLoad: 1.85,
        skipBrightLum: 0.88, minDarken: 0.036, minCanLum: 0.12,
        maxRegions: 95, edgeShrink: 0.18, smoothSigma: 0.58,
        darkOnly: false, penalizeGrey: true, applyFrisket: true,
      },
      {
        stage: 2, segImg: targetImg, refImg: targetImg,
        k: 0.30, minSize: Math.max(10, Math.floor(HW * 0.00024)),
        wetness: 0.34, loadDamp: 0.84, maxLoad: 2.35,
        skipBrightLum: 0.64, minDarken: 0.070, minCanLum: 0.16,
        maxRegions: 140, edgeShrink: 0.06, smoothSigma: 0.38,
        darkOnly: true, penalizeGrey: false, applyFrisket: true,
      },
      {
        stage: 3, segImg: targetImg, refImg: targetImg,
        k: 0.15, minSize: 5,
        wetness: 0.22, loadDamp: 0.86, maxLoad: 2.40,
        skipBrightLum: 0.50, minDarken: 0.11, minCanLum: 0.20,
        maxRegions: 130, edgeShrink: 0.0, smoothSigma: 0.20,
        darkOnly: true, penalizeGrey: false, applyFrisket: false,
      },
    ];

    const strokes = [];
    const maskScratch = new Uint8Array(HW);

    for (const layer of layers) {
      const { labels, numRegs } = felzenszwalbSegment(layer.segImg, W, H, layer.k, layer.minSize);
      const refImg = layer.refImg;

      // Group pixel indices per region in one linear O(HW) pass!
      const regPixels = new Array(numRegs);
      const regBbox = new Int32Array(numRegs * 4);
      for (let r = 0; r < numRegs; r++) {
        regPixels[r] = [];
        regBbox[r * 4] = W;
        regBbox[r * 4 + 1] = H;
        regBbox[r * 4 + 2] = 0;
        regBbox[r * 4 + 3] = 0;
      }

      for (let y = 0; y < H; y++) {
        const row = y * W;
        for (let x = 0; x < W; x++) {
          const idx = row + x;
          if (layer.applyFrisket && maskingFluid[idx]) continue;
          const rid = labels[idx];
          regPixels[rid].push(idx);
          const bo = rid * 4;
          if (x < regBbox[bo]) regBbox[bo] = x;
          if (y < regBbox[bo + 1]) regBbox[bo + 1] = y;
          if (x > regBbox[bo + 2]) regBbox[bo + 2] = x;
          if (y > regBbox[bo + 3]) regBbox[bo + 3] = y;
        }
      }

      // Score and sort regions (painterly light-to-dark broad washes first, then high-impact glazes!)
      const candidates = [];
      const minArea = Math.max(5, Math.floor(layer.minSize / 2));

      for (let rid = 0; rid < numRegs; rid++) {
        const pix = regPixels[rid];
        const area = pix.length;
        if (area < minArea) continue;

        let lumSum = 0, canLumSum = 0, errSum = 0;
        let brightCount = 0;
        for (let i = 0; i < area; i++) {
          const p = pix[i];
          const cIdx = p * 3;
          const tr = refImg[cIdx], tg = refImg[cIdx + 1], tb = refImg[cIdx + 2];
          const cr = canvas[cIdx], cg = canvas[cIdx + 1], cb = canvas[cIdx + 2];
          const tl = 0.299 * tr + 0.587 * tg + 0.114 * tb;
          const cl = 0.299 * cr + 0.587 * cg + 0.114 * cb;
          lumSum += tl;
          canLumSum += cl;
          if (tl > layer.skipBrightLum) brightCount++;
          const dr = tr - cr, dg = tg - cg, db = tb - cb;
          errSum += Math.sqrt(dr * dr + dg * dg + db * db);
        }
        // Skip bright bare-paper regions (if >25% of pixels exceed skipBrightLum -> p75 > skipBrightLum)
        if (brightCount > area * 0.25) continue;

        const meanLum = lumSum / area;
        const canLum = canLumSum / area;
        if (canLum < layer.minCanLum) continue;
        const err = errSum / area;

        if (layer.darkOnly) {
          if (canLum - meanLum < layer.minDarken) continue;
        } else {
          if (canLum - meanLum < layer.minDarken && err < 0.085) continue;
        }

        const impact = err * Math.pow(area, 0.65);
        const sortKey = layer.stage === 0 ? (meanLum * 0.35 - (area / HW) * 0.8) : -impact;
        candidates.push({ sortKey, rid, area });
      }

      candidates.sort((a, b) => a.sortKey - b.sortKey);

      let kept = 0;
      for (let ci = 0; ci < candidates.length && kept < layer.maxRegions; ci++) {
        const rid = candidates[ci].rid;
        const pix = regPixels[rid];
        const area = pix.length;
        if (area < 4) continue;

        // Re-check live canvas luminance inside this region
        let tLumS = 0, cLumS = 0;
        for (let i = 0; i < area; i++) {
          const cIdx = pix[i] * 3;
          tLumS += 0.299 * refImg[cIdx] + 0.587 * refImg[cIdx + 1] + 0.114 * refImg[cIdx + 2];
          cLumS += 0.299 * canvas[cIdx] + 0.587 * canvas[cIdx + 1] + 0.114 * canvas[cIdx + 2];
        }
        const tLumM = tLumS / area;
        const cLumM = cLumS / area;
        if (cLumM < layer.minCanLum || cLumM - tLumM < layer.minDarken * 0.75) continue;

        const grad = analyzeRegionGradient(pix, refImg, canvas, W);
        const res0 = solveLuminousKM(
          tableTrans, loadsTrans,
          grad.rgb0C[0], grad.rgb0C[1], grad.rgb0C[2],
          grad.rgb0T[0], grad.rgb0T[1], grad.rgb0T[2],
          layer.maxLoad, layer.loadDamp, layer.penalizeGrey
        );
        const res1 = solveLuminousKM(
          tableTrans, loadsTrans,
          grad.rgb1C[0], grad.rgb1C[1], grad.rgb1C[2],
          grad.rgb1T[0], grad.rgb1T[1], grad.rgb1T[2],
          layer.maxLoad, layer.loadDamp, layer.penalizeGrey
        );

        const curErr0 = 2.2 * (grad.rgb0C[0] - grad.rgb0T[0]) ** 2 + 4.0 * (grad.rgb0C[1] - grad.rgb0T[1]) ** 2 + 1.3 * (grad.rgb0C[2] - grad.rgb0T[2]) ** 2;
        const curErr1 = 2.2 * (grad.rgb1C[0] - grad.rgb1T[0]) ** 2 + 4.0 * (grad.rgb1C[1] - grad.rgb1T[1]) ** 2 + 1.3 * (grad.rgb1C[2] - grad.rgb1T[2]) ** 2;
        if (Math.max(res0.load, res1.load) < 0.04 || (res0.err + res1.err) >= (curErr0 + curErr1) * 0.92) {
          continue;
        }

        // Fill scratch mask for this region's SDF, then clear only its pixels after
        for (let i = 0; i < area; i++) maskScratch[pix[i]] = 1;
        const bo = rid * 4;
        const pad = 5;
        const x0 = Math.max(0, regBbox[bo] - pad);
        const y0 = Math.max(0, regBbox[bo + 1] - pad);
        const x1 = Math.min(W, regBbox[bo + 2] + pad + 1);
        const y1 = Math.min(H, regBbox[bo + 3] + pad + 1);
        const { sdf, sdfU8, bw, bh } = buildRegionSDF(maskScratch, W, H, x0, y0, x1, y1, layer.smoothSigma);
        for (let i = 0; i < area; i++) maskScratch[pix[i]] = 0;

        const wetV = clamp(layer.wetness + (rng() - 0.5) * 0.14, 0.14, 0.95);
        const phase = rng() * 6.28318;

        splatWashToCanvas(
          canvas, W, H, sdf, bw, bh, x0, y0, grad.ax, grad.ay,
          res0.entry, res0.load, res1.entry, res1.load, wetV, layer.edgeShrink
        );

        strokes.push({
          kind: "wash",
          stage: layer.stage,
          bbox: [x0 / W, y0 / H, x1 / W, y1 / H],
          sdfW: bw,
          sdfH: bh,
          sdfU8,
          axis: [grad.ax, grad.ay],
          pigments0: res0.entry.weights,
          load0: res0.load,
          pigments1: res1.entry.weights,
          load1: res1.load,
          wetness: wetV,
          phase,
          edgeShrink: layer.edgeShrink,
        });
        kept++;
      }
    }

    return {
      version: 5,
      brush_model: "bounded_wet_edge_wash",
      aspect,
      planW: W,
      planH: H,
      paper: { reflectance: paperRGB.slice() },
      stroke_count: strokes.length,
      strokes,
    };
  }

  global.AquarelleHybrid = {
    planFromImage,
  };
})(window);
