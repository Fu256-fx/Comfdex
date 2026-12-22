const { curveLut } = require("./deep-match.js");

const INPUTS = [0, 32, 64, 96, 128, 160, 192, 224, 255];
const ZONE_WEIGHTS = [0.9, 1, 1.7, 4.8];
const MIN_ZONE_SAMPLES = 24;
const luma = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b;
const clamp = (value, lo = 0, hi = 255) => Math.max(lo, Math.min(hi, value));

function lookup(lut, value) {
  const x = clamp(value);
  const a = Math.floor(x), t = x - a;
  return lut[a] * (1 - t) + lut[Math.min(255, a + 1)] * t;
}

// Color preserves the base luminance, and Luminosity preserves the base
// chroma. Each step scales chroma back into gamut at its requested luminance.
function gamutScale(r, g, b, lum) {
  return Math.min(1, lum / Math.max(1e-8, -Math.min(r, g, b)),
    (255 - lum) / Math.max(1e-8, Math.max(r, g, b)));
}

function sampleLuma(image, pixel) {
  const i = pixel * image.components;
  return luma(image.data[i], image.data[i + 1], image.data[i + 2]);
}

function structureWeight(reference, target, pixel, stride, baseRef, baseTarget) {
  let disagreement = 0, structure = 0;
  for (const offset of [-stride, stride, -stride * target.width, stride * target.width]) {
    const a = sampleLuma(reference, pixel + offset) - baseRef;
    const b = sampleLuma(target, pixel + offset) - baseTarget;
    disagreement += Math.abs(a - b);
    structure += Math.max(Math.abs(a), Math.abs(b));
  }
  // Compare signed gradients so a shifted or newly drawn edge has less leverage.
  return clamp(1 - disagreement / (18 + structure), 0, 1);
}

function collectSamples(reference, target) {
  const { width, height } = target;
  const step = Math.max(2, Math.ceil(Math.sqrt(width * height / 6500)));
  const stride = 2;
  const train = [], check = [];
  const boundary = [[], [], [], []];
  for (let y = stride; y < height - stride; y += step) {
    for (let x = stride; x < width - stride; x += step) {
      const pixel = y * width + x;
      const i = pixel * target.components, j = pixel * reference.components;
      if ((target.components === 4 && target.data[i + 3] < 254) ||
          (reference.components === 4 && reference.data[j + 3] < 254)) continue;
      const r = target.data[i], g = target.data[i + 1], b = target.data[i + 2];
      const rr = reference.data[j], rg = reference.data[j + 1], rb = reference.data[j + 2];
      const lum = luma(r, g, b), refLum = luma(rr, rg, rb);
      const chroma = Math.max(r, g, b) - Math.min(r, g, b);
      const refChroma = Math.max(rr, rg, rb) - Math.min(rr, rg, rb);
      if (Math.abs(lum - refLum) > 52 || Math.abs(chroma - refChroma) > 56) continue;
      const weight = structureWeight(reference, target, pixel, stride, refLum, lum);
      if (weight < 0.32) continue;
      // Group by photometric evidence. Warm pixels can be skin, fabric or
      // wood, so both images must support the same broadly warm hue.
      let zone = 1;
      if (lum < 46 && refLum < 56) zone = 0;
      else if (lum >= 148 && refLum >= 145 && r - g >= 34 && rr - rg >= 29 &&
          chroma <= 104 && refChroma <= 92 && g - b >= 0 && r - g >= 1.5 * (g - b) &&
          rr - rg >= 1.35 * (rg - rb)) zone = 3;
      else if (lum >= 181 && refLum >= 149 && chroma <= 58 && refChroma <= 54) zone = 2;
      const tx = Math.floor(x / Math.max(6, width / 21));
      const ty = Math.floor(y / Math.max(6, height / 21));
      const bucket = (tx + 2 * ty) % 5 === 0 ? check : train;
      const sample = { r, g, b, lum, refLum, rg: rr - rg, yb: rg - rb, zone, weight: weight * weight };
      bucket.push(sample);
      if (bucket === check) {
        if (x < width * 0.1) boundary[0].push(sample);
        if (y < height * 0.1) boundary[1].push(sample);
        if (x > width * 0.9) boundary[2].push(sample);
        if (y > height * 0.9) boundary[3].push(sample);
      }
    }
  }
  return { train, check, boundary };
}

function huber(error, limit) {
  const abs = Math.abs(error);
  return abs <= limit ? error * error : limit * (2 * abs - limit);
}

function measure(samples, luts) {
  const totals = [0, 0, 0, 0], weights = [0, 0, 0, 0];
  const counts = [0, 0, 0, 0];
  const [red, green, blue, toneRed, toneGreen, toneBlue] = luts;
  for (const sample of samples) {
    const r = red[sample.r], g = green[sample.g], b = blue[sample.b];
    const lc = luma(r, g, b);
    const cr = r - lc, cg = g - lc, cb = b - lc;
    const colorScale = gamutScale(cr, cg, cb, sample.lum);
    const rc = sample.lum + cr * colorScale;
    const gc = sample.lum + cg * colorScale;
    const bc = sample.lum + cb * colorScale;
    const outLum = luma(lookup(toneRed, rc), lookup(toneGreen, gc), lookup(toneBlue, bc));
    const scale = gamutScale(cr, cg, cb, outLum);
    // Once Color has compressed the chroma, Luminosity can only retain it
    // or compress it again if the new luma is nearer a gamut boundary.
    const chromaScale = Math.min(colorScale, scale);
    const loss = huber(outLum - sample.refLum, 9) +
      (sample.zone === 3 ? 1.2 : 0.8) * huber((r - g) * chromaScale - sample.rg, 7) +
      0.48 * huber((g - b) * chromaScale - sample.yb, 8);
    weights[sample.zone] += sample.weight;
    totals[sample.zone] += loss * sample.weight;
    counts[sample.zone]++;
  }
  const zones = totals.map((loss, i) => counts[i] >= MIN_ZONE_SAMPLES ? loss / weights[i] : null);
  let balanced = 0, active = 0;
  for (let i = 0; i < zones.length; i++) {
    if (zones[i] === null) continue;
    balanced += zones[i] * ZONE_WEIGHTS[i];
    active += ZONE_WEIGHTS[i];
  }
  const average = totals.reduce((sum, value) => sum + value, 0) /
    Math.max(1, weights.reduce((sum, value) => sum + value, 0));
  return { score: 0.48 * average + 0.52 * (balanced / Math.max(1, active)), average, zones };
}

function points(values) {
  return INPUTS.map((horizontal, index) => ({ horizontal, vertical: values[index] }));
}

function validSpline(lut) {
  if (lut[0] < -1e-6 || lut[255] > 255 + 1e-6) return false;
  for (let x = 1; x < lut.length; x++) {
    const slope = lut[x] - lut[x - 1];
    if (slope < -1e-6 || slope > 2.6) return false;
  }
  return true;
}

function penalty(knots, initial) {
  let total = 0;
  for (let channel = 0; channel < knots.length; channel++) {
    const values = knots[channel];
    for (let i = 0; i < values.length; i++) {
      total += 0.0015 * (values[i] - initial[channel][i]) ** 2;
      if (i > 0 && i < values.length - 1) {
        total += 0.0035 * (values[i - 1] - 2 * values[i] + values[i + 1]) ** 2;
      }
    }
  }
  // Avoid large opposing channel bends that cancel on neutral patches but
  // become visible on unseen saturated colors.
  for (let i = 0; i < INPUTS.length; i++) {
    const span = Math.max(knots[3][i], knots[4][i], knots[5][i]) -
      Math.min(knots[3][i], knots[4][i], knots[5][i]);
    total += 0.002 * span * span;
  }
  return total;
}

function refinePrecisionCurves(reference, target, curves, tone) {
  const { train, check, boundary } = collectSamples(reference, target);
  if (train.length < 240 || check.length < 96) return null;

  const baseline = [...curves, tone.curve, tone.curve, tone.curve].map(curve => curveLut(curve));
  const trainingBaseline = measure(train, baseline);
  if (trainingBaseline.score < 0.9) return null;
  const checkBaseline = measure(check, baseline);
  const initial = baseline.map(lut => INPUTS.map(x => Math.round(lut[x])));
  const knots = initial.map(values => values.slice());
  const luts = knots.map(values => curveLut(points(values)));
  let cost = measure(train, luts).score + penalty(knots, initial);
  // First tune the neutral brightness response, then give the brightness
  // layer limited channel freedom to separate warm skin from pale highlights.
  for (const step of [6, 4, 3, 2, 1, 1]) {
    const channels = step >= 4 ? [[3, 4, 5], [0], [1], [2]] : [[4], [3], [5], [0], [1], [2]];
    for (const indices of channels) {
      const channel = indices[0];
      for (let i = 0; i < INPUTS.length; i++) {
        const values = knots[channel];
        const current = values[i], currentLut = luts[channel];
        let bestValue = current, bestLut = currentLut;
        for (const direction of [-1, 1]) {
          const candidate = current + direction * step;
          const lower = i === 0 ? 0 : values[i - 1] + 1;
          const upper = i === INPUTS.length - 1 ? 255 : values[i + 1] - 1;
          const limit = i === 0 || i === INPUTS.length - 1 ? 18 : 25;
          if (candidate < lower || candidate > upper || Math.abs(candidate - INPUTS[i]) > limit) continue;
          for (const index of indices) knots[index][i] = candidate;
          const lut = curveLut(points(values), { unclamped: true });
          if (!validSpline(lut)) continue;
          for (const index of indices) luts[index] = lut;
          const value = measure(train, luts).score + penalty(knots, initial);
          if (value < cost - 0.001) {
            cost = value;
            bestValue = candidate;
            bestLut = lut;
          }
        }
        for (const index of indices) {
          knots[index][i] = bestValue;
          luts[index] = bestLut;
        }
      }
    }
  }

  // A disjoint spatial holdout has veto power over the refit. Keep the original
  // stack on redraws and when an improvement trades away another color region.
  if (knots.some(values => !validSpline(curveLut(points(values), { unclamped: true })))) return null;
  const result = measure(check, luts);
  if (result.score > checkBaseline.score - Math.max(0.18, 0.022 * checkBaseline.score) ||
      result.average > checkBaseline.average + Math.min(0.2, checkBaseline.average * 0.015) ||
      result.zones.some((loss, i) => loss !== null &&
        loss > checkBaseline.zones[i] + Math.max(0.9, checkBaseline.zones[i] * 0.07))) return null;
  for (const side of boundary) {
    if (side.length < 36) continue;
    const before = measure(side, baseline).average;
    if (measure(side, luts).average > before + Math.max(0.8, before * 0.065)) return null;
  }

  const toneValues = INPUTS.map((_, i) => Math.round(luma(knots[3][i], knots[4][i], knots[5][i])));
  const toneCurve = points(toneValues);
  const mid = luma(luts[3][128], luts[4][128], luts[5][128]);
  const span = luma(luts[3][192] - luts[3][64], luts[4][192] - luts[4][64], luts[5][192] - luts[5][64]);
  return {
    curves: knots.slice(0, 3).map(points),
    tone: {
      ...tone,
      curve: toneCurve,
      channels: knots.slice(3).map(points),
      brightness: clamp(Math.round(mid - 128), -35, 35),
      contrast: clamp(Math.round((span - 128) / 1.28), -35, 35)
    }
  };
}

module.exports = { refinePrecisionCurves };
