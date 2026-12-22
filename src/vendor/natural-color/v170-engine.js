// Pure JS zero-dependency v1.7.0 Natural Color & Tone Matching Engine (CommonJS)
// Designed for Photoshop UXP & WebView: O(N) inference, ultra-low memory, zero NaN.
// Supports both 3-channel RGB and 4-channel RGBA buffers.

const EPS = 1e-8;

const DEFAULT_V170_WEIGHTS = {
  max_samples: 2500,
  reg: 0.008,
  irls_iters: 4,
  huber_k: 0.045,
  hl_weight: 0.65,
  use_tone: true,
  per_channel_tone: true,
  tone_knots: 9,
  tone_smooth: 0.05,
  tone_id_lam: 0.012,
  use_oklab: true,
  oklab_damp: 0.55,
  hl_protect: true,
  hl_shoulder: 0.84,
  hl_max_out: 0.985,
  use_seam_field: true,
  seam_grid: 12,
  seam_corr_thresh: 0.90,
  seam_strength: 0.92,
  gate_min_gain: 0.002,
  gate_noop_rmse: 0.015,
};

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function clamp01(v) {
  return clamp(v, 0, 1);
}

function clampByte(v) {
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v);
  return r < 0 ? 0 : r > 255 ? 255 : r;
}

function srgbToLinear(c) {
  const v = clamp01(c);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c) {
  const v = clamp01(c);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function srgbToOklab(r, g, b) {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(Math.max(0, l));
  const m_ = Math.cbrt(Math.max(0, m));
  const s_ = Math.cbrt(Math.max(0, s));
  return [
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  ];
}

function oklabToLinearSrgb(L, a, b) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

function solveLinearSystem(A, b) {
  const n = b.length;
  const M = new Array(n);
  for (let i = 0; i < n; i++) {
    M[i] = new Float64Array(n + 1);
    for (let j = 0; j < n; j++) M[i][j] = A[i][j];
    M[i][n] = b[i];
  }
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(M[row][col]);
      if (v > maxVal) {
        maxVal = v;
        pivot = row;
      }
    }
    if (maxVal < 1e-11 || !Number.isFinite(maxVal)) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const inv = 1 / M[col][col];
    for (let j = col; j <= n; j++) M[col][j] *= inv;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const f = M[row][col];
      if (f === 0) continue;
      for (let j = col; j <= n; j++) M[row][j] -= f * M[col][j];
    }
  }
  const sol = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(M[i][n])) return null;
    sol[i] = M[i][n];
  }
  return sol;
}

function inferComponents(img) {
  if (!img || !img.data || !img.width || !img.height) return 0;
  if (Number.isInteger(img.components) && (img.components === 3 || img.components === 4)) {
    return img.components;
  }
  const area = img.width * img.height;
  if (img.data.length === area * 4) return 4;
  if (img.data.length === area * 3) return 3;
  return 0;
}

function samplePairs(srcImg, refImg, maxSamples, maskData) {
  const sComp = inferComponents(srcImg);
  const rComp = inferComponents(refImg);
  if (!sComp || !rComp) return [];
  const w = Math.min(srcImg.width, refImg.width);
  const h = Math.min(srcImg.height, refImg.height);
  if (w <= 0 || h <= 0) return [];
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / maxSamples)));
  const src = srcImg.data;
  const ref = refImg.data;
  const mask = maskData?.data || null;
  const mComp = mask ? (mask.length === srcImg.width * srcImg.height ? 1 : inferComponents(maskData) || 4) : 0;
  const pairs = [];
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const sIdx = (y * srcImg.width + x) * sComp;
      const rIdx = (y * refImg.width + x) * rComp;
      if ((sComp === 4 && src[sIdx + 3] < 128) || (rComp === 4 && ref[rIdx + 3] < 128)) continue;
      const mw = mask ? clamp01(mask[(y * srcImg.width + x) * mComp] / 255) : 1;
      if (mw <= 0.05) continue;
      const s0 = src[sIdx] / 255, s1 = src[sIdx + 1] / 255, s2 = src[sIdx + 2] / 255;
      const r0 = ref[rIdx] / 255, r1 = ref[rIdx + 1] / 255, r2 = ref[rIdx + 2] / 255;
      pairs.push({
        s: [s0, s1, s2],
        r: [r0, r1, r2],
        sLin: [srgbToLinear(s0), srgbToLinear(s1), srgbToLinear(s2)],
        rLin: [srgbToLinear(r0), srgbToLinear(r1), srgbToLinear(r2)],
        w: mw,
      });
    }
  }
  return pairs;
}

function fitIrlsMatrix(pairs, cfg) {
  const n = pairs.length;
  const baseW = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const s = pairs[i].sLin;
    const lum = 0.2126 * s[0] + 0.7152 * s[1] + 0.0722 * s[2];
    let w = lum > 0.78 ? cfg.hl_weight : 1.0;
    const maxC = Math.max(s[0], s[1], s[2]);
    const minC = Math.min(s[0], s[1], s[2]);
    if (maxC > 0.98 || minC < 0.005) w *= 0.35;
    baseW[i] = w * pairs[i].w;
  }

  const wArr = new Float64Array(baseW);
  const reg = cfg.reg;
  let M = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  let off = [0, 0, 0];

  for (let it = 0; it < cfg.irls_iters; it++) {
    const A = [
      [reg, 0, 0, 0],
      [0, reg, 0, 0],
      [0, 0, reg, 0],
      [0, 0, 0, reg * 2.5],
    ];
    const B = [[reg, 0, 0, 0], [0, reg, 0, 0], [0, 0, reg, 0]];
    for (let i = 0; i < n; i++) {
      const p = pairs[i];
      const w = wArr[i];
      const x0 = p.sLin[0], x1 = p.sLin[1], x2 = p.sLin[2], x3 = 1;
      const xs = [x0, x1, x2, x3];
      for (let r = 0; r < 4; r++) {
        const wx = w * xs[r];
        for (let c = 0; c < 4; c++) A[r][c] += wx * xs[c];
        B[0][r] += wx * p.rLin[0];
        B[1][r] += wx * p.rLin[1];
        B[2][r] += wx * p.rLin[2];
      }
    }
    const newM = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    const newOff = [0, 0, 0];
    for (let ch = 0; ch < 3; ch++) {
      const sol = solveLinearSystem(A, B[ch]);
      if (!sol) return { matrix: M, offset: off, weights: wArr };
      newM[ch] = [sol[0], sol[1], sol[2]];
      newOff[ch] = sol[3];
    }
    M = newM;
    off = newOff;

    const hk = cfg.huber_k;
    for (let i = 0; i < n; i++) {
      const s = pairs[i].sLin;
      const r = pairs[i].rLin;
      const p0 = M[0][0] * s[0] + M[0][1] * s[1] + M[0][2] * s[2] + off[0] - r[0];
      const p1 = M[1][0] * s[0] + M[1][1] * s[1] + M[1][2] * s[2] + off[1] - r[1];
      const p2 = M[2][0] * s[0] + M[2][1] * s[1] + M[2][2] * s[2] + off[2] - r[2];
      const res = Math.sqrt((p0 * p0 + p1 * p1 + p2 * p2) / 3 + 1e-12);
      const rob = res <= hk ? 1.0 : hk / Math.max(res, 1e-6);
      wArr[i] = baseW[i] * rob;
    }
  }
  return { matrix: M, offset: off, weights: wArr };
}

function fitMonotonicToneLut(sVals, rVals, weights, K, smoothLam, idLam) {
  const A = Array.from({ length: K }, () => new Float64Array(K));
  const b = new Float64Array(K);
  const n = sVals.length;

  for (let i = 0; i < n; i++) {
    const pos = clamp01(sVals[i]) * (K - 1);
    const idx = Math.min(Math.floor(pos), K - 2);
    const frac = pos - idx;
    const f0 = 1 - frac;
    const f1 = frac;
    const w = weights[i];
    const rv = rVals[i];
    A[idx][idx] += w * f0 * f0;
    A[idx][idx + 1] += w * f0 * f1;
    A[idx + 1][idx] += w * f1 * f0;
    A[idx + 1][idx + 1] += w * f1 * f1;
    b[idx] += w * f0 * rv;
    b[idx + 1] += w * f1 * rv;
  }

  for (let i = 0; i < K - 2; i++) {
    const row = new Float64Array(K);
    row[i] = 1; row[i + 1] = -2; row[i + 2] = 1;
    for (let r = i; r <= i + 2; r++) {
      for (let c = i; c <= i + 2; c++) A[r][c] += smoothLam * row[r] * row[c];
    }
  }
  for (let i = 0; i < K; i++) {
    A[i][i] += idLam;
    b[i] += idLam * (i / (K - 1));
  }

  const sol = solveLinearSystem(A, b);
  const yKnots = new Float64Array(K);
  if (!sol) {
    for (let i = 0; i < K; i++) yKnots[i] = i / (K - 1);
    return yKnots;
  }
  for (let i = 0; i < K; i++) yKnots[i] = clamp01(sol[i]);
  const minStep = 0.15 / (K - 1);
  yKnots[0] = Math.min(Math.max(yKnots[0], 0), 0.15);
  for (let i = 1; i < K; i++) {
    if (yKnots[i] < yKnots[i - 1] + minStep) {
      yKnots[i] = Math.min(1, yKnots[i - 1] + minStep);
    }
  }
  return yKnots;
}

function evalLut(v, yKnots) {
  const K = yKnots.length;
  const pos = clamp01(v) * (K - 1);
  const idx = Math.min(Math.floor(pos), K - 2);
  const frac = pos - idx;
  return yKnots[idx] * (1 - frac) + yKnots[idx + 1] * frac;
}

function softHighlightProtect(v, shoulderStart, maxOut) {
  if (v <= shoulderStart) return Math.max(0, v);
  const over = v - shoulderStart;
  const span = Math.max(maxOut - shoulderStart, 1e-4);
  return shoulderStart + span * (over / (over + span));
}

function quickMedian(arr) {
  if (!arr.length) return 0;
  const sorted = Float64Array.from(arr).sort();
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function computeSeamField(srcImg, refImg, predSrgbFlat, cfg) {
  const sComp = inferComponents(srcImg);
  const rComp = inferComponents(refImg);
  if (!sComp || !rComp) return null;
  const g = cfg.seam_grid;
  const w = srcImg.width, h = srcImg.height;
  if (w !== refImg.width || h !== refImg.height) return null;
  const sy = Math.max(1, Math.floor(h / g));
  const sx = Math.max(1, Math.floor(w / g));
  const src = srcImg.data;
  const ref = refImg.data;

  const aiL = [], refL = [];
  for (let y = 0; y < h; y += sy) {
    for (let x = 0; x < w; x += sx) {
      const ps = (y * w + x) * sComp;
      const pr = (y * w + x) * rComp;
      aiL.push((src[ps] + src[ps + 1] + src[ps + 2]) / 765);
      refL.push((ref[pr] + ref[pr + 1] + ref[pr + 2]) / 765);
    }
  }
  const n = aiL.length;
  if (n < 9) return null;
  let mA = 0, mR = 0;
  for (let i = 0; i < n; i++) { mA += aiL[i]; mR += refL[i]; }
  mA /= n; mR /= n;
  let num = 0, dA = 0, dR = 0;
  for (let i = 0; i < n; i++) {
    const a = aiL[i] - mA, r = refL[i] - mR;
    num += a * r; dA += a * a; dR += r * r;
  }
  const denom = Math.sqrt(dA * dR);
  const corr = denom > 1e-8 ? num / denom : 0;
  if (corr < cfg.seam_corr_thresh) return null;

  const bh = Math.floor(h / g);
  const bw = Math.floor(w / g);
  if (bh < 2 || bw < 2) return null;

  const grid = new Float64Array(g * g * 3);
  const patchR = new Float64Array(bh * bw);
  const patchG = new Float64Array(bh * bw);
  const patchB = new Float64Array(bh * bw);

  for (let gy = 0; gy < g; gy++) {
    for (let gx = 0; gx < g; gx++) {
      let k = 0;
      for (let dy = 0; dy < bh; dy++) {
        const y = gy * bh + dy;
        for (let dx = 0; dx < bw; dx++) {
          const x = gx * bw + dx;
          const idx3 = (y * w + x) * 3;
          const idxR = (y * w + x) * rComp;
          patchR[k] = ref[idxR] / 255 - predSrgbFlat[idx3];
          patchG[k] = ref[idxR + 1] / 255 - predSrgbFlat[idx3 + 1];
          patchB[k] = ref[idxR + 2] / 255 - predSrgbFlat[idx3 + 2];
          k++;
        }
      }
      const gIdx = (gy * g + gx) * 3;
      grid[gIdx] = clamp(quickMedian(patchR), -0.12, 0.12);
      grid[gIdx + 1] = clamp(quickMedian(patchG), -0.12, 0.12);
      grid[gIdx + 2] = clamp(quickMedian(patchB), -0.12, 0.12);
    }
  }

  const tmp = new Float64Array(grid.length);
  const smooth = new Float64Array(grid.length);
  for (let gy = 0; gy < g; gy++) {
    const y0 = Math.max(0, gy - 1), y1 = Math.min(g - 1, gy + 1);
    const cnt = y1 - y0 + 1;
    for (let gx = 0; gx < g; gx++) {
      let s0 = 0, s1 = 0, s2 = 0;
      for (let yy = y0; yy <= y1; yy++) {
        const idx = (yy * g + gx) * 3;
        s0 += grid[idx]; s1 += grid[idx + 1]; s2 += grid[idx + 2];
      }
      const out = (gy * g + gx) * 3;
      tmp[out] = s0 / cnt; tmp[out + 1] = s1 / cnt; tmp[out + 2] = s2 / cnt;
    }
  }
  for (let gy = 0; gy < g; gy++) {
    for (let gx = 0; gx < g; gx++) {
      const x0 = Math.max(0, gx - 1), x1 = Math.min(g - 1, gx + 1);
      const cnt = x1 - x0 + 1;
      let s0 = 0, s1 = 0, s2 = 0;
      for (let xx = x0; xx <= x1; xx++) {
        const idx = (gy * g + xx) * 3;
        s0 += tmp[idx]; s1 += tmp[idx + 1]; s2 += tmp[idx + 2];
      }
      const out = (gy * g + gx) * 3;
      smooth[out] = s0 / cnt; smooth[out + 1] = s1 / cnt; smooth[out + 2] = s2 / cnt;
    }
  }
  return { gridSize: g, data: smooth };
}

function solveV170Model(sourceImageData, referenceImageData, weightsConfig = {}, options = {}) {
  const cfg = { ...DEFAULT_V170_WEIGHTS, ...weightsConfig };
  const pairs = samplePairs(sourceImageData, referenceImageData, cfg.max_samples, options.maskData);
  if (pairs.length < 16) {
    return { enabled: false, reason: 'insufficient-pairs', cfg };
  }

  const { matrix, offset, weights } = fitIrlsMatrix(pairs, cfg);
  const n = pairs.length;
  const predR = new Float64Array(n);
  const predG = new Float64Array(n);
  const predB = new Float64Array(n);
  const predLum = new Float64Array(n);
  const refR = new Float64Array(n);
  const refG = new Float64Array(n);
  const refB = new Float64Array(n);
  const refLum = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const s = pairs[i].sLin;
    const pr = linearToSrgb(Math.max(0, matrix[0][0] * s[0] + matrix[0][1] * s[1] + matrix[0][2] * s[2] + offset[0]));
    const pg = linearToSrgb(Math.max(0, matrix[1][0] * s[0] + matrix[1][1] * s[1] + matrix[1][2] * s[2] + offset[1]));
    const pb = linearToSrgb(Math.max(0, matrix[2][0] * s[0] + matrix[2][1] * s[1] + matrix[2][2] * s[2] + offset[2]));
    predR[i] = pr; predG[i] = pg; predB[i] = pb;
    predLum[i] = 0.2126 * pr + 0.7152 * pg + 0.0722 * pb;
    const r = pairs[i].r;
    refR[i] = r[0]; refG[i] = r[1]; refB[i] = r[2];
    refLum[i] = 0.2126 * r[0] + 0.7152 * r[1] + 0.0722 * r[2];
  }

  let masterLut = null;
  let chLuts = null;
  if (cfg.use_tone) {
    masterLut = fitMonotonicToneLut(predLum, refLum, weights, cfg.tone_knots, cfg.tone_smooth, cfg.tone_id_lam);
    if (cfg.per_channel_tone) {
      chLuts = [
        fitMonotonicToneLut(predR, refR, weights, cfg.tone_knots, cfg.tone_smooth * 1.5, cfg.tone_id_lam * 1.5),
        fitMonotonicToneLut(predG, refG, weights, cfg.tone_knots, cfg.tone_smooth * 1.5, cfg.tone_id_lam * 1.5),
        fitMonotonicToneLut(predB, refB, weights, cfg.tone_knots, cfg.tone_smooth * 1.5, cfg.tone_id_lam * 1.5),
      ];
    }
  }

  let okShift = [0, 0, 0];
  if (cfg.use_oklab) {
    let wSum = EPS;
    let sL = 0, sA = 0, sB = 0;
    for (let i = 0; i < n; i++) {
      let r0 = predR[i], r1 = predG[i], r2 = predB[i];
      if (chLuts) {
        r0 = evalLut(r0, chLuts[0]);
        r1 = evalLut(r1, chLuts[1]);
        r2 = evalLut(r2, chLuts[2]);
      } else if (masterLut) {
        const lt = evalLut(predLum[i], masterLut);
        const ratio = clamp((lt + 0.02) / (predLum[i] + 0.02), 0.5, 2.0);
        r0 = clamp01(r0 * ratio); r1 = clamp01(r1 * ratio); r2 = clamp01(r2 * ratio);
      }
      const okP = srgbToOklab(r0, r1, r2);
      const okR = srgbToOklab(refR[i], refG[i], refB[i]);
      const w = weights[i];
      sL += w * (okR[0] - okP[0]);
      sA += w * (okR[1] - okP[1]);
      sB += w * (okR[2] - okP[2]);
      wSum += w;
    }
    okShift = [(sL / wSum) * cfg.oklab_damp, (sA / wSum) * cfg.oklab_damp, (sB / wSum) * cfg.oklab_damp];
  }

  let srcErr = 0, modErr = 0;
  for (let i = 0; i < n; i++) {
    const s = pairs[i].s;
    const sl = pairs[i].sLin;
    const r = pairs[i].r;
    srcErr += (s[0] - r[0]) ** 2 + (s[1] - r[1]) ** 2 + (s[2] - r[2]) ** 2;
    let l0 = Math.max(0, matrix[0][0] * sl[0] + matrix[0][1] * sl[1] + matrix[0][2] * sl[2] + offset[0]);
    let l1 = Math.max(0, matrix[1][0] * sl[0] + matrix[1][1] * sl[1] + matrix[1][2] * sl[2] + offset[1]);
    let l2 = Math.max(0, matrix[2][0] * sl[0] + matrix[2][1] * sl[1] + matrix[2][2] * sl[2] + offset[2]);
    if (cfg.hl_protect) {
      l0 = softHighlightProtect(l0, cfg.hl_shoulder, cfg.hl_max_out);
      l1 = softHighlightProtect(l1, cfg.hl_shoulder, cfg.hl_max_out);
      l2 = softHighlightProtect(l2, cfg.hl_shoulder, cfg.hl_max_out);
    }
    let o0 = linearToSrgb(l0), o1 = linearToSrgb(l1), o2 = linearToSrgb(l2);
    if (chLuts) {
      o0 = evalLut(o0, chLuts[0]); o1 = evalLut(o1, chLuts[1]); o2 = evalLut(o2, chLuts[2]);
    } else if (masterLut) {
      const lp = 0.2126 * o0 + 0.7152 * o1 + 0.0722 * o2;
      const lt = evalLut(lp, masterLut);
      const ratio = clamp((lt + 0.02) / (lp + 0.02), 0.5, 2.0);
      o0 = clamp01(o0 * ratio); o1 = clamp01(o1 * ratio); o2 = clamp01(o2 * ratio);
    }
    modErr += (o0 - r[0]) ** 2 + (o1 - r[1]) ** 2 + (o2 - r[2]) ** 2;
  }
  const srcRmse = Math.sqrt(srcErr / (3 * n));
  const modRmse = Math.sqrt(modErr / (3 * n));
  const enabled = (srcRmse - modRmse) >= cfg.gate_min_gain || srcRmse >= cfg.gate_noop_rmse;

  const psAnchors = [0, 0.25, 0.5, 0.75, 1.0];
  const nativeLayerPlan = {
    curves: {
      master: psAnchors.map((a) => [Math.round(a * 255), clampByte((masterLut ? evalLut(a, masterLut) : a) * 255)]),
      red: psAnchors.map((a) => [Math.round(a * 255), clampByte((chLuts ? evalLut(a, chLuts[0]) : a) * 255)]),
      green: psAnchors.map((a) => [Math.round(a * 255), clampByte((chLuts ? evalLut(a, chLuts[1]) : a) * 255)]),
      blue: psAnchors.map((a) => [Math.round(a * 255), clampByte((chLuts ? evalLut(a, chLuts[2]) : a) * 255)]),
    },
    colorBalance: {
      midtones: [
        clamp(Math.round(okShift[1] * 180), -100, 100),
        clamp(Math.round(-okShift[1] * 60 - okShift[2] * 40), -100, 100),
        clamp(Math.round(-okShift[2] * 180), -100, 100),
      ],
    },
  };

  return {
    version: '1.7.0',
    enabled,
    cfg,
    matrix,
    offset,
    masterLut: masterLut ? Array.from(masterLut) : null,
    chLuts: chLuts ? chLuts.map((c) => Array.from(c)) : null,
    okShift,
    nativeLayerPlan,
    summary: { enabled, pairCount: n, srcRmse: Number(srcRmse.toFixed(5)), modRmse: Number(modRmse.toFixed(5)) },
  };
}

function evaluateV170Pixel(r01, g01, b01, model) {
  if (!model || !model.enabled) return [r01, g01, b01];
  const cfg = model.cfg;
  const M = model.matrix;
  const off = model.offset;
  const masterLut = model.masterLut;
  const chLuts = model.chLuts;
  const okShift = model.okShift;
  const useOk = cfg.use_oklab && Math.hypot(okShift[0], okShift[1], okShift[2]) > 1e-4;

  const lr = srgbToLinear(r01);
  const lg = srgbToLinear(g01);
  const lb = srgbToLinear(b01);

  let ol0 = Math.max(0, M[0][0] * lr + M[0][1] * lg + M[0][2] * lb + off[0]);
  let ol1 = Math.max(0, M[1][0] * lr + M[1][1] * lg + M[1][2] * lb + off[1]);
  let ol2 = Math.max(0, M[2][0] * lr + M[2][1] * lg + M[2][2] * lb + off[2]);
  if (cfg.hl_protect) {
    ol0 = softHighlightProtect(ol0, cfg.hl_shoulder, cfg.hl_max_out);
    ol1 = softHighlightProtect(ol1, cfg.hl_shoulder, cfg.hl_max_out);
    ol2 = softHighlightProtect(ol2, cfg.hl_shoulder, cfg.hl_max_out);
  }
  let s0 = linearToSrgb(ol0), s1 = linearToSrgb(ol1), s2 = linearToSrgb(ol2);
  if (chLuts) {
    s0 = evalLut(s0, chLuts[0]); s1 = evalLut(s1, chLuts[1]); s2 = evalLut(s2, chLuts[2]);
  } else if (masterLut) {
    const lp = 0.2126 * s0 + 0.7152 * s1 + 0.0722 * s2;
    const lt = evalLut(lp, masterLut);
    const ratio = clamp((lt + 0.02) / (lp + 0.02), 0.5, 2.0);
    s0 = clamp01(s0 * ratio); s1 = clamp01(s1 * ratio); s2 = clamp01(s2 * ratio);
  }
  if (useOk) {
    const ok = srgbToOklab(s0, s1, s2);
    const C = Math.hypot(ok[1], ok[2]);
    const cw = clamp(C / 0.04, 0.2, 1.0);
    const hlw = clamp((0.96 - ok[0]) / 0.12, 0.15, 1.0);
    const rgbL = oklabToLinearSrgb(
      clamp01(ok[0] + okShift[0] * hlw),
      ok[1] + okShift[1] * cw * hlw,
      ok[2] + okShift[2] * cw * hlw
    );
    s0 = linearToSrgb(rgbL[0]); s1 = linearToSrgb(rgbL[1]); s2 = linearToSrgb(rgbL[2]);
  }
  return [s0, s1, s2];
}

function renderV170Correction(sourceImageData, model, referenceImageData = null, options = {}) {
  const comp = inferComponents(sourceImageData);
  const w = sourceImageData?.width || 0;
  const h = sourceImageData?.height || 0;
  if (!comp || w <= 0 || h <= 0) {
    return { imageData: sourceImageData, stats: { bypassed: true, seamActive: false } };
  }
  const src = sourceImageData.data;
  const out = new sourceImageData.data.constructor(src.length);
  if (!model || !model.enabled) {
    out.set(src);
    return { imageData: { width: w, height: h, components: comp, data: out }, stats: { bypassed: true, seamActive: false } };
  }

  const cfg = model.cfg;
  const M = model.matrix;
  const off = model.offset;
  const masterLut = model.masterLut;
  const chLuts = model.chLuts;
  const okShift = model.okShift;
  const useOk = cfg.use_oklab && Math.hypot(okShift[0], okShift[1], okShift[2]) > 1e-4;
  const mask = options.maskData?.data || null;
  const mComp = mask ? (mask.length === w * h ? 1 : inferComponents(options.maskData) || 4) : 0;
  const pixelCount = w * h;
  const predFlat = new Float64Array(pixelCount * 3);

  for (let i = 0; i < pixelCount; i++) {
    const p = i * comp;
    if (comp === 4 && src[p + 3] === 0) {
      out[p] = src[p]; out[p + 1] = src[p + 1]; out[p + 2] = src[p + 2]; out[p + 3] = 0;
      continue;
    }
    const lr = srgbToLinear(src[p] / 255);
    const lg = srgbToLinear(src[p + 1] / 255);
    const lb = srgbToLinear(src[p + 2] / 255);

    let ol0 = Math.max(0, M[0][0] * lr + M[0][1] * lg + M[0][2] * lb + off[0]);
    let ol1 = Math.max(0, M[1][0] * lr + M[1][1] * lg + M[1][2] * lb + off[1]);
    let ol2 = Math.max(0, M[2][0] * lr + M[2][1] * lg + M[2][2] * lb + off[2]);
    if (cfg.hl_protect) {
      ol0 = softHighlightProtect(ol0, cfg.hl_shoulder, cfg.hl_max_out);
      ol1 = softHighlightProtect(ol1, cfg.hl_shoulder, cfg.hl_max_out);
      ol2 = softHighlightProtect(ol2, cfg.hl_shoulder, cfg.hl_max_out);
    }
    let s0 = linearToSrgb(ol0), s1 = linearToSrgb(ol1), s2 = linearToSrgb(ol2);
    if (chLuts) {
      s0 = evalLut(s0, chLuts[0]); s1 = evalLut(s1, chLuts[1]); s2 = evalLut(s2, chLuts[2]);
    } else if (masterLut) {
      const lp = 0.2126 * s0 + 0.7152 * s1 + 0.0722 * s2;
      const lt = evalLut(lp, masterLut);
      const ratio = clamp((lt + 0.02) / (lp + 0.02), 0.5, 2.0);
      s0 = clamp01(s0 * ratio); s1 = clamp01(s1 * ratio); s2 = clamp01(s2 * ratio);
    }
    if (useOk) {
      const ok = srgbToOklab(s0, s1, s2);
      const C = Math.hypot(ok[1], ok[2]);
      const cw = clamp(C / 0.04, 0.2, 1.0);
      const hlw = clamp((0.96 - ok[0]) / 0.12, 0.15, 1.0);
      const rgbL = oklabToLinearSrgb(
        clamp01(ok[0] + okShift[0] * hlw),
        ok[1] + okShift[1] * cw * hlw,
        ok[2] + okShift[2] * cw * hlw
      );
      s0 = linearToSrgb(rgbL[0]); s1 = linearToSrgb(rgbL[1]); s2 = linearToSrgb(rgbL[2]);
    }
    const i3 = i * 3;
    predFlat[i3] = s0; predFlat[i3 + 1] = s1; predFlat[i3 + 2] = s2;
  }

  const seamField = (cfg.use_seam_field && referenceImageData) ? computeSeamField(sourceImageData, referenceImageData, predFlat, cfg) : null;

  for (let y = 0; y < h; y++) {
    let gy0 = 0, gy1 = 0, wy = 0;
    if (seamField) {
      const fy = clamp((y + 0.5) * (seamField.gridSize / h) - 0.5, 0, seamField.gridSize - 1);
      gy0 = Math.floor(fy); gy1 = Math.min(gy0 + 1, seamField.gridSize - 1); wy = fy - gy0;
    }
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const p = i * comp;
      if (comp === 4 && src[p + 3] === 0) continue;
      const i3 = i * 3;
      let s0 = predFlat[i3], s1 = predFlat[i3 + 1], s2 = predFlat[i3 + 2];
      if (seamField) {
        const g = seamField.gridSize;
        const fx = clamp((x + 0.5) * (g / w) - 0.5, 0, g - 1);
        const gx0 = Math.floor(fx), gx1 = Math.min(gx0 + 1, g - 1), wx = fx - gx0;
        const sd = seamField.data;
        const k00 = (gy0 * g + gx0) * 3, k01 = (gy0 * g + gx1) * 3;
        const k10 = (gy1 * g + gx0) * 3, k11 = (gy1 * g + gx1) * 3;
        const r0 = (sd[k00] * (1 - wx) + sd[k01] * wx) * (1 - wy) + (sd[k10] * (1 - wx) + sd[k11] * wx) * wy;
        const r1 = (sd[k00 + 1] * (1 - wx) + sd[k01 + 1] * wx) * (1 - wy) + (sd[k10 + 1] * (1 - wx) + sd[k11 + 1] * wx) * wy;
        const r2 = (sd[k00 + 2] * (1 - wx) + sd[k01 + 2] * wx) * (1 - wy) + (sd[k10 + 2] * (1 - wx) + sd[k11 + 2] * wx) * wy;
        s0 = clamp01(s0 + cfg.seam_strength * r0);
        s1 = clamp01(s1 + cfg.seam_strength * r1);
        s2 = clamp01(s2 + cfg.seam_strength * r2);
      }
      const mw = mask ? clamp01(mask[i * mComp] / 255) : 1;
      if (mw < 0.999) {
        s0 = src[p] / 255 + (s0 - src[p] / 255) * mw;
        s1 = src[p + 1] / 255 + (s1 - src[p + 1] / 255) * mw;
        s2 = src[p + 2] / 255 + (s2 - src[p + 2] / 255) * mw;
      }
      out[p] = clampByte(s0 * 255);
      out[p + 1] = clampByte(s1 * 255);
      out[p + 2] = clampByte(s2 * 255);
      if (comp === 4) out[p + 3] = src[p + 3];
    }
  }
  return { imageData: { width: w, height: h, components: comp, data: out }, stats: { bypassed: false, seamActive: Boolean(seamField) } };
}

function matchNaturalColorV170(sourceImageData, referenceImageData, weightsConfig = {}, options = {}) {
  const model = solveV170Model(sourceImageData, referenceImageData, weightsConfig, options);
  const rendered = renderV170Correction(sourceImageData, model, referenceImageData, options);
  return { model, ...rendered };
}

module.exports = {
  DEFAULT_V170_WEIGHTS,
  srgbToLinear,
  linearToSrgb,
  srgbToOklab,
  oklabToLinearSrgb,
  evalLut,
  softHighlightProtect,
  solveV170Model,
  evaluateV170Pixel,
  renderV170Correction,
  matchNaturalColorV170,
  fitMonotonicToneLut,
};
