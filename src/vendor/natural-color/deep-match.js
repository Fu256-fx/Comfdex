// Document-RGB fitting only. Metrics describe this model, not Photoshop rendering
// or perceptual Delta E. Old modes deliberately do not call this module.
const { createSeamContext } = require('./deep-seam.js');
const { solveV170Model, evaluateV170Pixel, evalLut } = require('./v170-engine.js');
const clamp = (v, lo = 0, hi = 255) => Math.min(hi, Math.max(lo, v));
const KNOTS = [0, 32, 64, 96, 128, 160, 192, 224, 255];
const REGION_NAMES = ['红色域', '黄色域', '绿色域', '青色域', '蓝色域', '洋红域', '低饱和区域'];
const identity = () => KNOTS.map(x => ({ horizontal: x, vertical: x }));

function solve(matrix, vector) {
  const a = matrix.map((row, i) => [...row, vector[i]]), n = vector.length;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let i = col + 1; i < n; i++) if (Math.abs(a[i][col]) > Math.abs(a[pivot][col])) pivot = i;
    if (Math.abs(a[pivot][col]) < 1e-10) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const scale = a[col][col];
    for (let j = col; j <= n; j++) a[col][j] /= scale;
    for (let i = 0; i < n; i++) if (i !== col) {
      const f = a[i][col];
      for (let j = col; j <= n; j++) a[i][j] -= f * a[col][j];
    }
  }
  return a.map(row => row[n]);
}

function regress(rows, n, ridge, prior) {
  const a = Array.from({ length: n }, () => Array(n).fill(0)), b = Array(n).fill(0);
  for (const { x, y, w } of rows) {
    for (let i = 0; i < n; i++) {
      b[i] += x[i] * y * w;
      for (let j = 0; j < n; j++) a[i][j] += x[i] * x[j] * w;
    }
  }
  for (let i = 0; i < n; i++) { a[i][i] += ridge; b[i] += ridge * prior[i]; }
  return solve(a, b) || prior.slice();
}

// Natural cubic lookup approximates the native Curves spline. Validation still
// needs a Photoshop readback; we never label this approximation native proof.
function curveLut(points, options) {
  const n = points.length, second = Array(n).fill(0), u = Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const span = points[i + 1].horizontal - points[i - 1].horizontal;
    const s = (points[i].horizontal - points[i - 1].horizontal) / span;
    const p = s * second[i - 1] + 2;
    second[i] = (s - 1) / p;
    const d = (points[i + 1].vertical - points[i].vertical) / (points[i + 1].horizontal - points[i].horizontal) -
      (points[i].vertical - points[i - 1].vertical) / (points[i].horizontal - points[i - 1].horizontal);
    u[i] = (6 * d / span - s * u[i - 1]) / p;
  }
  for (let i = n - 2; i >= 0; i--) second[i] = second[i] * second[i + 1] + u[i];
  const lut = new Float64Array(256);
  let j = 1;
  for (let x = 0; x < 256; x++) {
    while (j < n - 1 && x > points[j].horizontal) j++;
    const l = points[j - 1], r = points[j], h = r.horizontal - l.horizontal;
    const a = (r.horizontal - x) / h, b = (x - l.horizontal) / h;
    const value = a * l.vertical + b * r.vertical +
      ((a * a * a - a) * second[j - 1] + (b * b * b - b) * second[j]) * h * h / 6;
    lut[x] = options?.unclamped === true ? value : clamp(value);
  }
  return lut;
}
// Fit and score the same spline. Unit bases have negative lobes, so clamping
// them would destroy linearity and reproduce the previous fitting mismatch.
const CURVE_BASIS = KNOTS.map((_, index) => curveLut(KNOTS.map((horizontal, i) =>
  ({ horizontal, vertical: i === index ? 1 : 0 })), { unclamped: true }));
function lookup(lut, v) {
  v = clamp(v); const i = Math.floor(v), f = v - i;
  return lut[i] * (1 - f) + lut[Math.min(255, i + 1)] * f;
}

function blur(snapshot, radius = 2) {
  const { width: w, height: h, components: c, data } = snapshot;
  const temp = new Float32Array(w * h * 3), out = new Float32Array(temp.length);
  for (let y = 0; y < h; y++) for (let ch = 0; ch < 3; ch++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += data[(y * w + clamp(k, 0, w - 1)) * c + ch];
    for (let x = 0; x < w; x++) {
      temp[(y * w + x) * 3 + ch] = sum / (2 * radius + 1);
      sum += data[(y * w + clamp(x + radius + 1, 0, w - 1)) * c + ch] - data[(y * w + clamp(x - radius, 0, w - 1)) * c + ch];
    }
  }
  for (let x = 0; x < w; x++) for (let ch = 0; ch < 3; ch++) {
    let sum = 0;
    for (let k = -radius; k <= radius; k++) sum += temp[(clamp(k, 0, h - 1) * w + x) * 3 + ch];
    for (let y = 0; y < h; y++) {
      out[(y * w + x) * 3 + ch] = sum / (2 * radius + 1);
      sum += temp[(clamp(y + radius + 1, 0, h - 1) * w + x) * 3 + ch] - temp[(clamp(y - radius, 0, h - 1) * w + x) * 3 + ch];
    }
  }
  return out;
}

function colorWeight(rgb, region) {
  const [r, g, b] = rgb, max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const chroma = clamp(d / 35, 0, 1);
  if (region === 6) return 1 - chroma;
  if (d < 1e-5) return 0;
  let hue = max === r ? (g - b) / d : max === g ? 2 + (b - r) / d : 4 + (r - g) / d;
  hue = (hue + 6) % 6;
  let distance = Math.abs(hue - region); distance = Math.min(distance, 6 - distance);
  const t = clamp(1 - distance / 1.2, 0, 1);
  return chroma * t * t * (3 - 2 * t);
}

function predict(rgb, layers, index) {
  let p = rgb.slice();
  let clipped = 0;
  const recordClip = () => { for (let ch = 0; ch < 3; ch++) {
    if (p[ch] <= 0.5) clipped |= 1 << ch;
    if (p[ch] >= 254.5) clipped |= 1 << (ch + 3);
  } };
  recordClip();
  for (const layer of layers) {
    if (layer.kind === 'mixer') {
      const mixed = layer.matrix.map(row => clamp(row[0] * p[0] + row[1] * p[1] + row[2] * p[2] + row[3]));
      const weight = layer.mask ? layer.mask.data[index] / 255 : 1;
      p = weight === 1 ? mixed : p.map((v, ch) => v + weight * (mixed[ch] - v));
    } else {
      const weight = layer.mask ? layer.mask.data[index] / 255 : 1;
      p = p.map((v, ch) => v + weight * (lookup(layer.luts[ch], v) - v));
    }
    recordClip();
  }
  p.clipped = clipped;
  return p;
}

function metrics(samples, layers, region = null) {
  let error = 0, weight = 0, clipped = 0;
  for (const s of samples) {
    const p = predict(s.target, layers, s.index), w = s.weight * (region === null ? 1 : colorWeight(s.target, region));
    for (let ch = 0; ch < 3; ch++) {
      error += (p[ch] - s.ref[ch]) ** 2 * w;
      // A later curve cannot recover details clipped by an earlier layer.
      if (((p.clipped & (1 << ch)) && s.ref[ch] > 5) || ((p.clipped & (1 << (ch + 3))) && s.ref[ch] < 250)) clipped += w;
    }
    weight += w;
  }
  return { rmse: Math.sqrt(error / Math.max(1, weight * 3)), clipped: clipped / Math.max(1, weight * 3), samples: weight };
}

function assessImprovement(samples, before, after, explain = false, clippingBudget = 0.002) {
  const a = metrics(samples, before), b = metrics(samples, after);
  const reasons = [];
  const gainLimit = a.rmse - Math.max(0.025, a.rmse * 0.002);
  if (b.rmse >= gainLimit) {
    reasons.push({ code: 'overall', name: '整体误差', before: a.rmse, after: b.rmse, limit: gainLimit });
    if (!explain) return { accepted: false };
  }
  if (b.clipped > a.clipped + clippingBudget) {
    reasons.push({ code: 'clipping', name: '截断比例', before: a.clipped, after: b.clipped, limit: a.clipped + clippingBudget });
    if (!explain) return { accepted: false };
  }
  // Do not buy an average improvement by damaging a smaller color region.
  for (let region = 0; region <= 6; region++) {
    const x = metrics(samples, before, region), y = metrics(samples, after, region);
    const limit = x.rmse + Math.max(0.5, x.rmse * 0.08);
    if (x.samples >= 25 && y.rmse > limit) {
      reasons.push({ code: 'color-region', name: REGION_NAMES[region], before: x.rmse, after: y.rmse, limit });
      if (!explain) return { accepted: false };
    }
  }
  return { accepted: !reasons.length, reasons, before: a, after: b };
}
function improves(samples, before, after) {
  // Reserve half the audit clipping allowance during selection; later layers
  // cannot recover a channel already clipped by a global correction.
  return assessImprovement(samples, before, after, false, 0.001).accepted;
}

function stabilityIssues(samples, before, after) {
  if(!samples.length)return [];
  const a=metrics(samples,before),b=metrics(samples,after),issues=[];
  const limit=a.rmse+Math.max(.15,a.rmse*.02);
  if(b.rmse>limit)issues.push({code:'stability',name:'整体误差',before:a.rmse,after:b.rmse,limit});
  if(b.clipped>a.clipped+.001)issues.push({code:'clipping',name:'截断比例',before:a.clipped,after:b.clipped,limit:a.clipped+.001});
  for(let region=0;region<7;region++) {
    const x=metrics(samples,before,region),y=metrics(samples,after,region),maximum=x.rmse+Math.max(.5,x.rmse*.08);
    if(x.samples>=25&&y.rmse>maximum)issues.push({code:'color-region',name:REGION_NAMES[region],before:x.rmse,after:y.rmse,limit:maximum});
  }
  return issues;
}
const noWorse=(samples,before,after)=>!stabilityIssues(samples,before,after).length;
function mergeSamples(main,extra) {
  const map=new Map(main.map(s=>[s.index,s]));
  for(const s of extra)map.set(s.index,s);
  return Array.from(map.values());
}

function balanceTrainingSamples(samples) {
  // Dominant chromatic areas can overwhelm small gray/white areas. Estimate
  // their coverage using training blocks only; never reweight audit/selection.
  const total = samples.reduce((sum, s) => sum + s.weight, 0);
  const fraction = samples.reduce((sum, s) => sum + s.weight * colorWeight(s.target, 6), 0) / total;
  const boost = clamp(0.25 / Math.max(1e-6, fraction) - 1, 0, 4);
  const balanced = samples.map(s => ({ ...s, weight: s.weight * (1 + boost * colorWeight(s.target, 6)) }));
  // Preserve total weight so this change does not implicitly weaken ridge priors.
  const normalizer = total / balanced.reduce((sum, s) => sum + s.weight, 0);
  for (const s of balanced) s.weight *= normalizer;
  return { samples: balanced, neutralFraction: fraction, neutralBoost: boost };
}

function fitMixer(samples, ridge) {
  let weights = samples.map(s => s.weight), matrix;
  for (let pass = 0; pass < 3; pass++) {
    matrix = [0, 1, 2].map(ch => {
      const prior = [0, 0, 0, 0]; prior[ch] = 1;
      const row = regress(samples.map((s, i) => ({ x: [...s.target.map(v => v / 255), 1], y: s.ref[ch] / 255, w: weights[i] })), 4, ridge, prior);
      // Native Channel Mixer percentage values are integer-quantized before scoring.
      return row.map((v, i) => i === 3 ? Math.round(clamp(v * 100, -30, 30)) * 2.55 : Math.round(clamp(v * 100, -150, 200)) / 100);
    });
    weights = samples.map(s => {
      const p = predict(s.target, [{ kind: 'mixer', matrix }], s.index);
      const e = Math.sqrt(p.reduce((sum, v, ch) => sum + (v - s.ref[ch]) ** 2, 0) / 3);
      return s.weight * Math.min(1, 12 / Math.max(1, e));
    });
  }
  return { kind: 'mixer', name: '通道联合校正', matrix };
}

// Affine fits can extrapolate on rare source colors absent from fit blocks.
// Check the entire current source color field before choosing a mixer. Only
// source RGB/alpha are read here; held-out reference labels remain unused.
function sourceMixerSafe(layer, pixels, target) {
  for(let i=0;i<target.width*target.height;i++){
    if(target.components===4&&target.data[i*4+3]<128)continue;
    const r=pixels[i*3],g=pixels[i*3+1],b=pixels[i*3+2];
    for(let ch=0;ch<3;ch++){
      const old=pixels[i*3+ch],row=layer.matrix[ch];
      const value=row[0]*r+row[1]*g+row[2]*b+row[3];
      if(!Number.isFinite(value)||(old>.5&&old<254.5&&(value<=.5||value>=254.5)))return false;
    }
  }
  return true;
}

function fitCurves(samples, previous, mask, ridge) {
  const projected = samples.map(s => ({ ...s, input: predict(s.target, previous, s.index) }));
  const curves = [0, 1, 2].map(ch => {
    const rows = projected.map(s => {
      const v = s.input[ch], m = mask ? mask.data[s.index] / 255 : 1;
      const x = CURVE_BASIS.map(lut => lookup(lut, v) * m);
      const residual = s.ref[ch] - v;
      return { x, y: clamp(residual, -65, 65), w: s.weight * Math.min(1, 20 / Math.max(1, Math.abs(residual))) };
    });
    const offsets = regress(rows, KNOTS.length, ridge, KNOTS.map(() => 0));
    const values = KNOTS.map((x, i) => clamp(Math.round(x + clamp(offsets[i], -65, 65))));
    // Limit local slope and prevent tone reversals. Unsupported bins shrink to identity.
    for (let i = 1; i < values.length; i++) values[i] = clamp(values[i], values[i - 1] + 1, Math.min(255, values[i - 1] + (KNOTS[i] - KNOTS[i - 1]) * 2.5));
    for (let i = values.length - 2; i >= 0; i--) values[i] = Math.min(values[i], values[i + 1] - 1);
    return KNOTS.map((x, i) => ({ horizontal: x, vertical: clamp(values[i]) }));
  });
  const luts = curves.map(curveLut);
  if (luts.some(lut => Array.from(lut).some((v, i) => i && v < lut[i - 1] - 0.02))) return null;
  return { kind: 'curves', name: mask ? mask.name : '非线性色彩与明暗', curves, luts, mask };
}

function validatePair(ref, target) {
  if (!ref || !target || ref.width !== target.width || ref.height !== target.height) throw new Error('深度匹配：参考与回传采样尺寸不一致，请重新记录参考。');
  for (const s of [ref, target]) {
    if (!Number.isInteger(s.width) || !Number.isInteger(s.height) || s.width < 16 || s.height < 16 ||
        ![3, 4].includes(s.components) || s.data?.length !== s.width * s.height * s.components) throw new Error('深度匹配：RGB 采样数据无效或区域过小。');
    // This module accepts 8-bit document-RGB, never raw HDR or Lab samples.
    if (s.data.BYTES_PER_ELEMENT !== 1) throw new Error('深度匹配需要 8 位 RGB 分析副本。');
  }
  if (ref.colorProfile && target.colorProfile && ref.colorProfile !== target.colorProfile) throw new Error('深度匹配：参考与回传颜色配置不同，请重新记录参考。');
}

function spatialBasis(index, width, height, grid = 5) {
  const x = Math.min(grid - 1.000001, (index % width) / Math.max(1, width - 1) * (grid - 1));
  const y = Math.min(grid - 1.000001, Math.floor(index / width) / Math.max(1, height - 1) * (grid - 1));
  const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
  return [[iy * grid + ix, (1 - fx) * (1 - fy)], [iy * grid + ix + 1, fx * (1 - fy)],
    [(iy + 1) * grid + ix, (1 - fx) * fy], [(iy + 1) * grid + ix + 1, fx * fy]];
}

function localBasis(index, width, height, rgb, model) {
  const spatial = spatialBasis(index, width, height, model.grid);
  if (!model.guided) return spatial;
  const color = [1, (rgb[0] - rgb[1]) / 64, (rgb[2] - rgb[1]) / 64, (rgb[0] + rgb[1] + rgb[2]) / 384 - 1];
  const basis = [];
  for (const [i, w] of spatial) for (let j = 0; j < 4; j++) basis.push([i * 4 + j, w * color[j]]);
  return basis;
}

function fitLocalField(train, layers, width, height, model) {
  const count = model.grid ** 2 * (model.guided ? 4 : 1);
  const a = Array.from({ length: 3 }, () => Array.from({ length: count }, () => Array(count).fill(0)));
  const b = Array.from({ length: 3 }, () => Array(count).fill(0));
  // Each sample touches only 4 or 16 features. Avoid dense zero-valued rows.
  for (const s of train) {
    const p = predict(s.target, layers, s.index), basis = localBasis(s.index, width, height, s.target, model);
    for (let ch = 0; ch < 3; ch++) {
      const delta = s.ref[ch] - p[ch], y = clamp(delta, -35, 35);
      const weight = s.weight * Math.min(1, 15 / Math.max(1, Math.abs(delta)));
      for (const [i, xi] of basis) {
        b[ch][i] += xi * y * weight;
        for (const [j, xj] of basis) a[ch][i][j] += xi * xj * weight;
      }
    }
  }
  return a.map((matrix, ch) => {
    for (let i = 0; i < count; i++) matrix[i][i] += model.ridge;
    return solve(matrix, b[ch]) || Array(count).fill(0);
  });
}

function residualMaskCandidate(validation, base, targetLow, width, height, estimate, { namePrefix, accept, coverage, excursion=48 }) {
  const local = [];
  for (let ch = 0; ch < 3; ch++) for (const direction of [1, -1]) {
    const name = `${namePrefix} ${['R', 'G', 'B'][ch]}${direction > 0 ? '+' : '−'}`;
    const curves = [0, 1, 2].map(c => [{ horizontal: 0, vertical: c === ch && direction > 0 ? excursion : 0 },
      { horizontal: 255, vertical: c === ch && direction < 0 ? 255 - excursion : 255 }]);
    local.push({ kind: 'curves', name, curves, luts: curves.map(curveLut),
      mask: { width, height, name, data: new Uint8Array(width * height) } });
  }
  const fillAt = index => {
    const strength = coverage ? coverage[index] : 1;
    if (!strength) return;
    const rgb = Array.from(targetLow.subarray(index * 3, index * 3 + 3));
    const p = predict(rgb, base, index), deltaRgb = estimate(index, rgb, p, strength);
    for (let ch = 0; ch < 3; ch++) {
      const delta = deltaRgb[ch];
      const direction = delta > 0 ? 1 : -1;
      const capacity = excursion * (direction > 0 ? 1 - p[ch] / 255 : p[ch] / 255);
      local[ch * 2].mask.data[index] = 0; local[ch * 2 + 1].mask.data[index] = 0;
      local[ch * 2 + (direction > 0 ? 0 : 1)].mask.data[index] =
        Math.round(255 * strength * clamp(Math.abs(delta) / Math.max(1, capacity), 0, 1));
    }
  };
  // Score quantized masks on selection samples first. Materialize the chosen
  // model over every pixel before the independent audit or returning masks.
  for (const s of validation) fillAt(s.index);
  const layers = base.slice();
  for (const layer of local) {
    const area = validation.reduce((sum, s) => sum + layer.mask.data[s.index], 0);
    if (area >= validation.length * 0.5 && accept(validation, layers, [...layers, layer])) layers.push(layer);
  }
  return { layers, materialize() { for (let i = 0; i < width * height; i++) fillAt(i); } };
}

function localCandidate(train, validation, base, targetLow, width, height, model, accept, coverage) {
  const field = fitLocalField(train, base, width, height, model);
  const estimate = (index, rgb) => {
    const basis = localBasis(index, width, height, rgb, model);
    return field.map(coefficients => {
      const delta = basis.reduce((sum, [i, weight]) => sum + coefficients[i] * weight, 0);
      return model.guided ? clamp(delta, -35, 35) : delta;
    });
  };
  const namePrefix = coverage ? '主体二次校色' : model.guided ? '局部颜色' : '局部低频';
  return { ...residualMaskCandidate(validation, base, targetLow, width, height, estimate,
    { namePrefix, accept, coverage }), model };
}

function appendLocalResidual(train, validation, layers, targetLow, width, height, accept=improves, coverage=null) {
  const base = layers.slice(), baseline = metrics(validation, base).rmse;
  const models = [{ grid: 5, guided: false, ridge: 8 }];
  if (Math.min(width, height) >= 256 && train.length >= 1500 && baseline > 1) {
    models.push({ grid: 13, guided: false, ridge: 8 }, { grid: 7, guided: true, ridge: 4 });
  }
  if (coverage) models.push({ grid: 11, guided: true, ridge: 4 });
  let chosen = null, score = baseline;
  for (const model of models) {
    const candidate = localCandidate(train, validation, base, targetLow, width, height, model, accept, coverage);
    const next = metrics(validation, candidate.layers).rmse;
    if (next < score - Math.max(0.025, score * 0.002) &&
        accept(validation, base, candidate.layers) && accept(validation, [], candidate.layers)) {
      chosen = candidate; score = next;
    }
  }
  if (chosen) {
    chosen.materialize();
    layers.push(...chosen.layers.slice(base.length));
  }
  return chosen ? { ...chosen.model, validationBefore: baseline, validationAfter: score } : null;
}

function fitNeighborhood(train, prior, width, height, radius, colorRadius, blendPrior) {
  const columns = Math.ceil(width / radius), rows = Math.ceil(height / radius);
  const buckets = Array.from({ length: columns * rows }, () => []);
  for (const sample of train) {
    const x = sample.index % width, y = Math.floor(sample.index / width);
    const predicted = predict(sample.target, prior, sample.index);
    const delta = predicted.map((value, ch) => clamp(sample.ref[ch] - value, -45, 45));
    const bucket = Math.floor(y / radius) * columns + Math.floor(x / radius);
    buckets[bucket].push({ x, y, rgb: sample.target, delta, weight: sample.weight });
  }
  const spatialScale = 1 / (radius * radius), colorScale = 1 / (colorRadius * colorRadius);
  return (index, rgb, baseRgb, coverage) => {
    const [r, g, b] = rgb;
    const x = index % width, y = Math.floor(index / width);
    const col = Math.floor(x / radius), row = Math.floor(y / radius);
    let sum = 0, red = 0, green = 0, blue = 0;
    for (let by = Math.max(0, row - 1); by <= Math.min(rows - 1, row + 1); by++) {
      for (let bx = Math.max(0, col - 1); bx <= Math.min(columns - 1, col + 1); bx++) {
        for (const sample of buckets[by * columns + bx]) {
          const dx = x - sample.x, dy = y - sample.y;
          const spatial = 1 - (dx * dx + dy * dy) * spatialScale;
          if (spatial <= 0) continue;
          const dr = r - sample.rgb[0], dg = g - sample.rgb[1], db = b - sample.rgb[2];
          const color = 1 - (dr * dr + dg * dg + db * db) * colorScale;
          if (color <= 0) continue;
          const weight = spatial * spatial * color * color * sample.weight;
          sum += weight;
          red += weight * sample.delta[0];
          green += weight * sample.delta[1];
          blue += weight * sample.delta[2];
        }
      }
    }
    // Shrink estimates from sparse or dissimilar neighborhoods toward zero.
    const support = sum + 0.8;
    const residual = [red / support, green / support, blue / support];
    if (!blendPrior) return residual;
    const priorRgb = predict(rgb, prior, index);
    // The mask writer reapplies coverage. Undo it for the already-masked
    // prior so sparse neighborhoods keep the accepted local correction.
    return residual.map((delta, ch) => delta + (priorRgb[ch] - baseRgb[ch]) / coverage);
  };
}

function selectNeighborhoodResidual(train, validation, base, baseline, targetLow, width, height, tile, coverage) {
  let winner = null, score = metrics(validation, baseline).rmse;
  const radius = Math.max(18, Math.round(tile * 1.45));
  const models = [
    { prior: base, radius, colorRadius: 42 },
    { prior: base, radius: Math.max(24, Math.round(tile * 1.9)), colorRadius: 65 }
  ];
  if (baseline.length > base.length) models.push({ prior: baseline, radius, colorRadius: 42 });
  for (const model of models) {
    const estimate = fitNeighborhood(train, model.prior, width, height, model.radius, model.colorRadius, model.prior !== base);
    const candidate = residualMaskCandidate(validation, base, targetLow, width, height, estimate,
      { namePrefix: '邻域颜色校正', accept: improves, coverage, excursion: 64 });
    const next = metrics(validation, candidate.layers).rmse;
    if (next < score - Math.max(0.05, score * 0.01) && improves(validation, baseline, candidate.layers)) {
      winner = candidate;
      score = next;
    }
  }
  if (winner) winner.materialize();
  return winner?.layers;
}

function seamFade(distance, transition) {
  const t = clamp(distance / transition, 0, 1);
  return t * t * (3 - 2 * t);
}

function protectRaisedHighlights(target, targetLow, layers, coverage) {
  const { width, height, components, data } = target;
  const luma = ([r, g, b]) => r * 0.2126 + g * 0.7152 + b * 0.0722;
  const points = [{ horizontal: 0, vertical: 0 }, { horizontal: 255, vertical: 223 }];
  const lut = curveLut(points);
  const mask = new Uint8Array(width * height);
  let support = 0;
  for (let i = 0; i < mask.length; i++) {
    const offset = i * components;
    const strength = coverage ? coverage[i] : 1;
    if (!strength || (components === 4 && data[offset + 3] !== 255)) continue;
    const raw = data.subarray(offset, offset + 3);
    const original = luma(raw);
    const detail = original - luma(targetLow.subarray(i * 3, i * 3 + 3));
    const peak = seamFade(original - 160, 55) * seamFade(detail - 5, 16);
    if (!peak) continue;
    const corrected = predict(Array.from(raw), layers, i);
    const adjusted = luma(corrected);
    const raised = adjusted - original;
    if (raised < 1) continue;
    const available = adjusted - luma(corrected.map(value => lookup(lut, value)));
    if (available <= 0) continue;
    const weight = Math.min(strength, raised * peak * strength / available);
    // Round down so the modeled peak never falls below its original brightness.
    mask[i] = Math.floor(weight * 255);
    support += mask[i];
  }
  if (support < 8 * 255) return null;
  const name = '原有高光保护';
  return { kind: 'curves', name, curves: [points, points, points], luts: [lut, lut, lut],
    mask: { width, height, name, data: mask } };
}

function evaluateProtectedCorrection(layers, directLayerCount, width, height, seam, validation, auditStack) {
  const envelope = new Uint8Array(width * height);
  const masked = layers.map(layer => ({
    ...layer,
    mask: {
      width, height,
      name: layer.mask?.name || '主体校色 · 接缝保护',
      data: layer.mask ? new Uint8Array(envelope.length) : envelope
    }
  }));
  const scopedMasks = layers.flatMap((layer, index) => layer.mask
    ? [{ source: layer.mask.data, output: masked[index].mask.data }] : []);
  const distanceOutsideSeam = index => seam.distance(index) - seam.band;
  const setWeight = (index, distance, transition, strength) => {
    // Keep the entire audited seam unchanged even when a shorter fade wins.
    const weight = Math.round(255 * strength * seamFade(distance, transition));
    envelope[index] = weight;
    for (const { source, output } of scopedMasks) output[index] = Math.round(weight * source[index] / 255);
  };

  const positions = validation.map(({ index }) => ({ index, distance: distanceOutsideSeam(index) }));
  const setValidationWeights = (transition, strength) => {
    for (const { index, distance } of positions) setWeight(index, distance, transition, strength);
  };
  const auditPlan = ({ transition, strength, stack }) => {
    for (let i = 0; i < envelope.length; i++) setWeight(i, distanceOutsideSeam(i), transition, strength);
    const decision = auditStack(stack);
    return { transition, strength, layers: decision.accepted ? stack : [], decision };
  };
  setValidationWeights(seam.band, 1);
  const fixed = improves(validation, [], masked)
    ? auditPlan({ transition: seam.band, strength: 1, stack: masked }) : null;
  if (fixed?.decision.accepted) return fixed;

  const transitions = new Set([seam.band, Math.max(3, Math.round(seam.band * 0.5)), Math.round(seam.band * 1.5)]);
  // Spatial residual layers were fitted on top of the direct layers. The
  // direct-only prefix can stand on its own if that residual does not transfer.
  const direct = directLayerCount > 0 && directLayerCount < masked.length ? masked.slice(0, directLayerCount) : null;
  const stacks = direct ? [masked, direct] : [masked];
  let best = null, score = metrics(validation, []).rmse;
  for (const transition of transitions) for (const strength of [1, 0.75, 0.5, 0.25]) {
    if (strength === 1 && !direct) continue;
    setValidationWeights(transition, strength);
    for (const stack of stacks) {
      if (strength === 1 && stack === masked) continue;
      const nextScore = metrics(validation, stack).rmse;
      if (nextScore < score - Math.max(0.025, score * 0.002) && improves(validation, [], stack)) {
        best = { transition, strength, stack };
        score = nextScore;
      }
    }
  }
  // Retry with one validation winner. The independent audit never determines
  // which strengths, widths or layer sets to try.
  return best ? auditPlan(best) : fixed;
}

function analyzeDeepMatch(ref, target, options={}) {
  validatePair(ref, target);
  const w = target.width, h = target.height, refLow = blur(ref), targetLow = blur(target);
  const train = [], validationCore = [], auditCore = [];
  let excludedStructure = 0, excludedAlpha = 0;
  const stride = Math.max(1, Math.ceil(Math.sqrt(w * h / 14000))), tile = Math.max(12, Math.min(32, Math.floor(Math.min(w, h) / 8)));
  for (let y = 3; y < h - 3; y += stride) for (let x = 3; x < w - 3; x += stride) {
    const index = y * w + x;
    // Avoid alpha edges, padding and one image's transparent replacement content.
    let opaque = true, minimumAlpha = 255;
    for (const s of [ref, target]) if (s.components === 4) {
      let min = 255, max = 0;
      for (let yy = y - 2; yy <= y + 2; yy++) for (let xx = x - 2; xx <= x + 2; xx++) {
        const alpha = s.data[(yy * w + xx) * 4 + 3]; min = Math.min(min, alpha); max = Math.max(max, alpha);
      }
      // Stable semi-opaque interiors contain useful unpremultiplied RGB.
      // Keep transparent padding and changing-alpha boundaries out of the fit.
      if (min < 128 || max - min > 24) opaque = false;
      minimumAlpha = Math.min(minimumAlpha, min);
    }
    if (!opaque) { excludedAlpha++; continue; }
    const luma = (data, i) => data[i * 3] * 0.2126 + data[i * 3 + 1] * 0.7152 + data[i * 3 + 2] * 0.0722;
    const gradient = data => [luma(data, index + 2) - luma(data, index - 2), luma(data, index + w * 2) - luma(data, index - w * 2)];
    const rg = gradient(refLow), tg = gradient(targetLow), rn = Math.hypot(...rg), tn = Math.hypot(...tg);
    if (rn > 4 && tn > 4 && (rg[0] * tg[0] + rg[1] * tg[1]) / (rn * tn) < 0) { excludedStructure++; continue; }
    const sample = { index, weight: (minimumAlpha / 255) ** 2,
      target: Array.from(targetLow.subarray(index * 3, index * 3 + 3)), ref: Array.from(refLow.subarray(index * 3, index * 3 + 3)) };
    // Spatial block split with a gap prevents neighboring blurred pixels leaking
    // directly from training into validation. A third block set is audit-only.
    if (x % tile < 3 || y % tile < 3 || x % tile >= tile - 3 || y % tile >= tile - 3) continue;
    const split = (Math.floor(x / tile) + 2 * Math.floor(y / tile)) % 5;
    (split === 0 ? auditCore : split === 1 ? validationCore : train).push(sample);
  }
  const seam=createSeamContext(ref,target,options?.edgeSides,{predict,curveLut,solve});
  const validation=validationCore;
  const seamSelection=seam?.active?mergeSamples(validationCore,seam.validation):validationCore;
  const audit=seam?.active?mergeSamples(auditCore,seam.audit):auditCore;
  const centerValidation=seam?.active?validation.filter(s=>seam.distance(s.index)>=seam.band):[];
  const centerAudit=seam?.active?audit.filter(s=>seam.distance(s.index)>=seam.band):[];
  const centerTrain=seam?.active?train.filter(s=>seam.distance(s.index)>=seam.band):[];
  // A center already within one RGB level needs no additional global fit.
  // Preserve it exactly and let boundary-only layers address the seam.
  const preserveCenter=seam?.active&&centerValidation.length>=30&&centerTrain.length>=60&&
    metrics(centerValidation,[]).rmse<1&&metrics(centerTrain,[]).rmse<1;
  // Keep the existing interior model selection intact. The seam fit follows it
  // and has zero mask coverage in the protected center.
  const accept=improves;
  const effectiveSamples = samples => samples.reduce((sum, s) => sum + s.weight, 0);
  if (effectiveSamples(train) < 180 || effectiveSamples(validation) < 45 || effectiveSamples(audit) < 45) throw new Error('深度匹配：有效不透明或稳定半透明对应区域不足，请扩大分析区域并检查图像对齐。');
  const luminance = rgb => rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  let sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
  for (const s of train) { const x = luminance(s.target), y = luminance(s.ref), w = s.weight; sx += x * w; sy += y * w; xx += x * x * w; yy += y * y * w; xy += x * y * w; }
  const count = effectiveSamples(train);
  const vx = xx / count - (sx / count) ** 2, vy = yy / count - (sy / count) ** 2;
  const correlation = (xy / count - sx * sy / count ** 2) / Math.sqrt(Math.max(1e-12, vx * vy));
  if (vx > 16 && vy > 16 && correlation < 0.25) throw new Error('深度匹配：参考与回传的明暗结构对应不足，请检查图像内容、位置和缩放。');
  const balanced = balanceTrainingSamples(train), fitTrain = balanced.samples;
  const layers = [], baseline = metrics(audit, []);
  // Parameter/model selection uses validation only. Audit each predetermined
  // module once; audit labels never refit parameters or select seam widths.
  let best = null, bestScore = metrics(validation, []).rmse, sourceClippingRejectedMixers=0;
  for (const ridge of preserveCenter?[]:[0.2, 2, 15]) {
    const layer = fitMixer(fitTrain, ridge);
    if(!sourceMixerSafe(layer,targetLow,target)){sourceClippingRejectedMixers++;continue;}
    const score = metrics(validation, [layer]).rmse;
    if (score < bestScore && accept(validation, [], [layer])) { best = layer; bestScore = score; }
  }
  let v170Model = null;
  if (!preserveCenter) {
    try {
      v170Model = solveV170Model(target, ref);
      if (v170Model && v170Model.enabled && v170Model.matrix && v170Model.offset) {
        const v170Matrix = [0, 1, 2].map(ch => [
          Math.round(clamp(v170Model.matrix[ch][0] * 100, -150, 200)) / 100,
          Math.round(clamp(v170Model.matrix[ch][1] * 100, -150, 200)) / 100,
          Math.round(clamp(v170Model.matrix[ch][2] * 100, -150, 200)) / 100,
          Math.round(clamp(v170Model.offset[ch] * 100, -30, 30)) * 2.55
        ]);
        const v170Mixer = { kind: 'mixer', name: '通道联合校正', matrix: v170Matrix };
        if (sourceMixerSafe(v170Mixer, targetLow, target)) {
          const score = metrics(validation, [v170Mixer]).rmse;
          if (score < bestScore && accept(validation, [], [v170Mixer])) {
            best = v170Mixer;
            bestScore = score;
          }
        }
      }
    } catch (_) { /* Fallback to v1.6.1 mixer */ }
  }
  if (best) layers.push(best);
  const appendBestCurve = (mask, strengths) => {
    if(preserveCenter)return false;
    let chosen = null, score = metrics(validation, layers).rmse;
    for (const ridge of strengths) {
      const candidate = fitCurves(fitTrain, layers, mask, ridge);
      if (!candidate) continue;
      const next = [...layers, candidate], rmse = metrics(validation, next).rmse;
      if (rmse < score && accept(validation, layers, next)) { chosen = candidate; score = rmse; }
    }
    if (!mask && v170Model && v170Model.enabled) {
      try {
        const v170Curves = [0, 1, 2].map(ch => {
          const ys = KNOTS.map(x => {
            let val;
            if (layers.length && v170Model.chLuts && v170Model.chLuts[ch]) {
              val = evalLut(x / 255, v170Model.chLuts[ch]) * 255;
            } else {
              const p = evaluateV170Pixel(x / 255, x / 255, x / 255, v170Model);
              val = p[ch] * 255;
            }
            return Number.isFinite(val) ? clamp(Math.round(val)) : x;
          });
          for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1] + 1);
          for (let i = ys.length - 2; i >= 0; i--) ys[i] = Math.min(ys[i], ys[i + 1] - 1);
          return KNOTS.map((x, i) => ({ horizontal: x, vertical: clamp(ys[i]) }));
        });
        const v170Luts = v170Curves.map(curveLut);
        if (!v170Luts.some(lut => Array.from(lut).some((v, i) => i && v < lut[i - 1] - 0.02))) {
          const v170CurveLayer = { kind: 'curves', name: '非线性色彩与明暗', curves: v170Curves, luts: v170Luts, mask: null };
          const next = [...layers, v170CurveLayer], rmse = metrics(validation, next).rmse;
          if (rmse < score && accept(validation, layers, next)) { chosen = v170CurveLayer; score = rmse; }
        }
      } catch (_) { /* Fallback to v1.6.1 curves */ }
    }
    if (chosen) layers.push(chosen);
    return Boolean(chosen);
  };
  appendBestCurve(null, [2, 12, 60]);
  const ranked = (preserveCenter?[]:REGION_NAMES).map((name, region) => ({ name, region, ...metrics(train, layers, region) }))
    .filter(r => r.samples >= 100 && r.rmse > 1).sort((a, b) => b.rmse - a.rmse);
  for (const item of ranked) {
    if (layers.filter(l => l.mask).length >= 3) break;
    const mask = { width: w, height: h, name: item.name, data: new Uint8Array(w * h) };
    for (let i = 0; i < w * h; i++) mask.data[i] = Math.round(255 * colorWeight(targetLow.subarray(i * 3, i * 3 + 3), item.region));
    appendBestCurve(mask, [10, 45]);
  }
  const directLayerCount = layers.length;
  const localModel = preserveCenter?null:appendLocalResidual(fitTrain, validation, layers, targetLow, w, h,accept);
  const seamBase=layers.slice();let seamAdded=0,seamBand=0;
  const auditStack=stack=>{
    if(!stack.length)return null;
    const result=assessImprovement(audit,[],stack,true);
    if(seam?.active)result.reasons.push(
      ...stabilityIssues(centerAudit,[],stack).map(s=>({...s,name:'中心：'+s.name})),
      ...stabilityIssues(seam.audit,[],stack).map(s=>({...s,name:'接缝：'+s.name})));
    result.accepted=!result.reasons.length;
    return result;
  };
  // Freeze a complete main-plan verdict before considering the optional addon.
  // A fallback is legal only if this exact stack passes every unchanged guard.
  const mainDecision=seam?.active?auditStack(seamBase):null;
  if(seam?.active) {
    let chosen=null,score=metrics(seam.validation,seamBase).rmse;
    const widths=[Math.max(3,Math.round(seam.band*.55)),seam.band];
    for(const width of new Set(widths)) {
      const candidate=seam.candidate(seamBase,width,seamSelection),stack=seamBase.slice();
      for(const layer of candidate.local) {
        const next=[...stack,layer];
        if(improves(seam.validation,stack,next)&&noWorse(centerValidation,seamBase,next)&&noWorse(seamSelection,seamBase,next))stack.push(layer);
      }
      const nextScore=metrics(seam.validation,stack).rmse;
      if(nextScore<score-Math.max(.025,score*.002)&&improves(seam.validation,seamBase,stack)&&noWorse(seamSelection,seamBase,stack)) {
        chosen={...candidate,stack};score=nextScore;
      }
    }
    if(chosen){chosen.materialize();layers.push(...chosen.stack.slice(seamBase.length));seamAdded=layers.length-seamBase.length;seamBand=chosen.band;}
  }
  const candidateLayerCount = layers.length;
  const decision = auditStack(layers);
  const seamBefore=seam?.active?metrics(seam.audit,[]):null;
  let seamAfter=seam?.active?metrics(seam.audit,layers):null;
  const centerBefore=seam?.active?metrics(centerAudit,[]):null;
  let centerAfter=seam?.active?metrics(centerAudit,layers):null;
  if(decision&&seamAdded) {
    decision.reasons.push(...assessImprovement(seam.audit,seamBase,layers,true).reasons.map(s=>({...s,name:'接缝改善：'+s.name})));
    decision.accepted=!decision.reasons.length;
  }
  const candidate = decision?.after || baseline;
  const seamCandidateAfter=seamAfter?.rmse;
  let after = candidate, rejected = false, droppedSeamLayers=0, seamAuditIssues=[];
  let interiorProtection = null;
  if (candidateLayerCount && !decision.accepted) {
    if(seamAdded&&mainDecision?.accepted){
      droppedSeamLayers=seamAdded;seamAuditIssues=decision.reasons;
      layers.splice(0,layers.length,...seamBase);seamAdded=0;after=mainDecision.after;
      seamAfter=metrics(seam.audit,layers);centerAfter=metrics(centerAudit,layers);
    } else {
      if (seam?.active && seamBase.length) {
        const protectedPlan = evaluateProtectedCorrection(seamBase, directLayerCount, w, h, seam, seamSelection, auditStack);
        if (protectedPlan) {
          const protectedDecision = protectedPlan.decision;
          interiorProtection = {
            transition: protectedPlan.transition, strength: protectedPlan.strength,
            accepted: protectedDecision.accepted, auditIssues: protectedDecision.reasons
          };
          if (protectedDecision.accepted) {
            layers.splice(0, layers.length, ...protectedPlan.layers);
            after = protectedDecision.after;
            seamAdded = 0;
            seamBand = 0;
            seamAfter = metrics(seam.audit, layers);
            centerAfter = metrics(centerAudit, layers);
          }
        }
      }
      if (!interiorProtection?.accepted) {
        layers.length = 0;
        after = baseline;
        rejected = true;
      }
    }
  }
  let interiorResidual = null, highlightProtected = false;
  const residualTrain = seam?.active ? centerTrain : train;
  const residualValidation = seam?.active ? centerValidation : validation;
  const residualAudit = seam?.active ? centerAudit : audit;
  let residualScore = centerAfter || after;
  if (layers.length && !preserveCenter && (!seam || seam.active) &&
      residualTrain.length >= 1500 && Math.min(w, h) >= 256 && residualScore.rmse > 3) {
    // Refit against the accepted stack. Keep any existing seam and strength
    // cap while learning from fully covered interior patches.
    const strength = interiorProtection?.strength ?? 1;
    const transition = interiorProtection?.transition ?? seam?.band;
    const coverage = seam?.active ? Float32Array.from({ length: w * h }, (_, i) =>
      strength * seamFade(seam.distance(i) - seam.band, transition)) : null;
    const trainInterior = coverage ? residualTrain.filter(sample => coverage[sample.index] >= 0.9 * strength) : residualTrain;
    if (effectiveSamples(trainInterior) >= 1500) {
      const base = layers.slice(), previousResidual = residualScore.rmse;
      const adopt = (candidate, method) => {
        if (!improves(seamSelection, layers, candidate)) return;
        const reviewed = auditStack(candidate);
        const refinedScore = metrics(residualAudit, candidate);
        if (reviewed.accepted && improves(audit, layers, candidate) && refinedScore.rmse < residualScore.rmse * 0.97) {
          interiorResidual = { method, addedLayers: candidate.length - base.length, before: previousResidual, after: refinedScore.rmse };
          layers.splice(0, layers.length, ...candidate);
          after = reviewed.after;
          residualScore = refinedScore;
        }
      };
      if (interiorProtection?.accepted) {
        const refined = layers.slice();
        const model = appendLocalResidual(balanceTrainingSamples(trainInterior).samples, residualValidation,
          refined, targetLow, w, h, improves, coverage);
        if (model) adopt(refined, 'field');
      }
      if (correlation >= 0.6) {
        const guided = selectNeighborhoodResidual(trainInterior, residualValidation, base, layers, targetLow, w, h, tile, coverage);
        if (guided) adopt(guided, 'neighborhood');
      }
      if (interiorResidual) {
        const highlight = protectRaisedHighlights(target, targetLow, layers, coverage);
        if (highlight) {
          const guarded = [...layers, highlight];
          const highlightDecision = auditStack(guarded);
          if (highlightDecision.accepted && noWorse(audit, layers, guarded) && noWorse(residualAudit, layers, guarded)) {
            layers.push(highlight);
            after = highlightDecision.after;
            residualScore = metrics(residualAudit, layers);
            highlightProtected = true;
          }
        }
        if (seam?.active) centerAfter = residualScore;
      }
    }
  }
  return { layers, width: w, height: h, metrics: {
    before: baseline.rmse, after: after.rmse, clipped: after.clipped,
    trainSamples: train.length, validationSamples: validation.length, auditSamples: audit.length,
    improvementPercent: baseline.rmse > 0 ? (1 - after.rmse / baseline.rmse) * 100 : 0,
    rejected, nativeVerified: false, metric: seam?.active?'edge-augmented low-frequency document-RGB RMSE':'low-frequency document-RGB RMSE',
    candidateLayerCount, candidateAfter: candidate.rmse,
    auditIssues: rejected ? decision.reasons : [],
    neutralTrainingFraction: balanced.neutralFraction, neutralTrainingBoost: balanced.neutralBoost,
    sourceClippingRejectedMixers,
    localModel, interiorResidual, highlightProtected, sampleTile: tile,
    seam:seam?{active:seam.active,sides:seam.sides,reason:seam.reason,band:seamBand||seam.band,
      preservedCenter:Boolean(preserveCenter), protectedInterior:Boolean(interiorProtection?.accepted), interiorProtection, interiorResidual, highlightProtected,
      trainSamples:seam.train.length,validationSamples:seam.validation.length,auditSamples:seam.audit.length,
      addedLayers:rejected?0:seamAdded,before:seamBefore?.rmse,after:rejected?seamBefore?.rmse:seamAfter?.rmse,
      candidateAfter:seamCandidateAfter,dropped:droppedSeamLayers>0,droppedLayers:droppedSeamLayers,auditIssues:seamAuditIssues,
      centerBefore:centerBefore?.rmse,centerAfter:rejected?centerBefore?.rmse:centerAfter?.rmse}:{active:false},
    alignmentCorrelation: correlation, excludedStructure, excludedAlpha,
    effectiveTrainSamples: count, effectiveValidationSamples: effectiveSamples(validation), effectiveAuditSamples: effectiveSamples(audit)
  } };
}

function renderDeepPreview(snapshot, analysis, opacity = 100) {
  const { width: w, height: h, components: c, data } = snapshot;
  const output = new Uint8Array(w * h * 3);
  const n = w * h;
  const scale = opacity / 100;
  const rgb = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const base = i * c;
    rgb[0] = data[base]; rgb[1] = data[base + 1]; rgb[2] = data[base + 2];
    let p = rgb;
    for (const layer of analysis.layers) {
      const corrected = predict(p, [layer], i);
      p = [
        p[0] + (corrected[0] - p[0]) * scale,
        p[1] + (corrected[1] - p[1]) * scale,
        p[2] + (corrected[2] - p[2]) * scale
      ];
    }
    output[i * 3] = Math.round(p[0]);
    output[i * 3 + 1] = Math.round(p[1]);
    output[i * 3 + 2] = Math.round(p[2]);
  }
  return output;
}

function measureDeepError(reference, candidate) {
  validatePair(reference, candidate);
  const a = blur(reference), b = blur(candidate);
  let error = 0, count = 0;
  for (let i = 0; i < reference.width * reference.height; i++) {
    if ((reference.components === 4 && reference.data[i * 4 + 3] < 250) ||
        (candidate.components === 4 && candidate.data[i * 4 + 3] < 250)) continue;
    for (let ch = 0; ch < 3; ch++) { error += (a[i * 3 + ch] - b[i * 3 + ch]) ** 2; count++; }
  }
  return Math.sqrt(error / Math.max(1, count));
}

module.exports = { analyzeDeepMatch, renderDeepPreview, measureDeepError, curveLut };
