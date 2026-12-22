const { solveV170Model, evaluateV170Pixel, evalLut, fitMonotonicToneLut } = require("./v170-engine.js");
const { refinePrecisionCurves } = require("./precision-curve-refinement.js");
const MIN_STABLE_SAMPLES = 350;
const MIN_EDGE_SAMPLES = 120;

// Select an order statistic in-place without sorting all samples. Values and
// interpolation are identical to the sorted version; order is not an API result.
function selectNth(values, nth) {
  let left = 0, right = values.length - 1;
  while (left < right) {
    const pivot = values[(left + right) >>> 1];
    let low = left, high = right;
    while (low <= high) {
      while (values[low] < pivot) low++;
      while (values[high] > pivot) high--;
      if (low <= high) {
        const value = values[low];values[low] = values[high];values[high] = value;
        low++;high--;
      }
    }
    if (nth <= high) right = high;
    else if (nth >= low) left = low;
    else break;
  }
  return values[nth];
}

function median(values) {
  if (!values.length) return 0;
  const middle = Math.floor(values.length / 2);
  const upper = selectNth(values, middle);
  return values.length % 2
    ? upper
    : (selectNth(values, middle - 1) + upper) / 2;
}

function percentile(values, fraction) {
  if (!values.length) return 0;
  return percentileInPlace(values.slice(), fraction);
}

// Caller owns this scratch buffer; order is not an output.
function percentileInPlace(sorted, fraction) {
  if (!sorted.length) return 0;
  const position = clamp(fraction, 0, 1) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const lowerValue = selectNth(sorted, lower);
  if (lower === upper) return lowerValue;
  const upperValue = selectNth(sorted, upper);
  const weight = position - lower;
  return lowerValue * (1 - weight) + upperValue * weight;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function luminance(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function rgbLuminance(rgb) {
  return luminance(rgb[0], rgb[1], rgb[2]);
}

// Short-lived action-mode planes; never stored in plugin state or results.
function createTextureCache(pixels) {
  const {data, width, height, components} = pixels;
  const values = new Float64Array(width * height);
  for (let pixel = 0; pixel < values.length; pixel++) {
    const i = pixel * components, r = data[i], g = data[i + 1], b = data[i + 2];
    const alpha = components > 3 ? data[i + 3] : 255;
    values[pixel] = alpha >= 220 && Math.min(r, g, b) >= 10 && Math.max(r, g, b) <= 245
      ? luminance(r, g, b) : NaN;
  }
  return {values, width, height};
}

function cachedTextureContrast(cache, x, y, radius = 1) {
  const {values, width, height} = cache;
  if (x < radius || y < radius || x >= width - radius || y >= height - radius) return null;
  const i = y * width + x, stride = radius * width;
  const center = values[i], left = values[i - radius], right = values[i + radius];
  const top = values[i - stride], bottom = values[i + stride];
  // Match the source sum order; do not use Float32 or reassociate these adds.
  const surroundings = (left + right + top + bottom) / 4;
  const value = Math.abs(center - surroundings);
  return Number.isNaN(value) ? null : value;
}

function texturePixelIsUsable(data, components, width, height, x, y) {
  if (x < 0 || y < 0 || x >= width || y >= height) return false;
  const index = (y * width + x) * components;
  const red = data[index];
  const green = data[index + 1];
  const blue = data[index + 2];
  const alpha = components > 3 ? data[index + 3] : 255;
  const minimum = Math.min(red, green, blue);
  const maximum = Math.max(red, green, blue);

  // Reject transparent/cropped neighbours before measuring texture. Otherwise
  // a transparent layer boundary is mistaken for a very strong target edge.
  return alpha >= 220 && minimum >= 10 && maximum <= 245;
}

function localTextureContrast(
  data,
  components,
  width,
  height,
  x,
  y,
  radius = 1
) {
  if (
    x < radius ||
    y < radius ||
    x >= width - radius ||
    y >= height - radius
  ) {
    return null;
  }
  if (!texturePixelIsUsable(data, components, width, height, x, y) ||
    !texturePixelIsUsable(data, components, width, height, x - radius, y) ||
    !texturePixelIsUsable(data, components, width, height, x + radius, y) ||
    !texturePixelIsUsable(data, components, width, height, x, y - radius) ||
    !texturePixelIsUsable(data, components, width, height, x, y + radius)) {
    return null;
  }
  const index = (y * width + x) * components;
  const left = index - radius * components, right = index + radius * components;
  const top = index - radius * width * components, bottom = index + radius * width * components;
  const center = luminance(data[index], data[index + 1], data[index + 2]);
  const surroundings =
    (luminance(data[left], data[left + 1], data[left + 2]) +
      luminance(data[right], data[right + 1], data[right + 2]) +
      luminance(data[top], data[top + 1], data[top + 2]) +
      luminance(data[bottom], data[bottom + 1], data[bottom + 2])) /
    4;
  return Math.abs(center - surroundings);
}

function fitLine(pairs) {
  let sumX = 0;
  let sumY = 0;
  let sumXX = 0;
  let sumXY = 0;
  for (const pair of pairs) {
    sumX += pair.x;
    sumY += pair.y;
    sumXX += pair.x * pair.x;
    sumXY += pair.x * pair.y;
  }
  const n = pairs.length;
  const denominator = n * sumXX - sumX * sumX;
  if (Math.abs(denominator) < 1e-6) {
    return { slope: 1, intercept: median(pairs.map((p) => p.y - p.x)) };
  }
  const slope = (n * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / n;
  return {
    slope: clamp(slope, 0.82, 1.18),
    intercept: clamp(intercept, -28, 28)
  };
}

function fitSampleLine(samples, channel = null) {
  let sumX = 0, sumY = 0, sumXX = 0, sumXY = 0;
  for (const sample of samples) {
    const x = channel === null ? luminance(...sample.target) : sample.target[channel];
    const y = channel === null ? luminance(...sample.ref) : sample.ref[channel];
    sumX += x;sumY += y;sumXX += x * x;sumXY += x * y;
  }
  const n = samples.length, denominator = n * sumXX - sumX * sumX;
  if (Math.abs(denominator) < 1e-6) {
    return { slope: 1, intercept: median(samples.map(sample => channel === null
      ? luminance(...sample.ref) - luminance(...sample.target)
      : sample.ref[channel] - sample.target[channel])) };
  }
  const slope = (n * sumXY - sumX * sumY) / denominator;
  const intercept = (sumY - slope * sumX) / n;
  return { slope: clamp(slope, 0.82, 1.18), intercept: clamp(intercept, -28, 28) };
}

function buildCurve(model) {
  const inputs = [0, 64, 128, 192, 255];
  const outputs = inputs.map((x) =>
    clamp(Math.round(model.slope * x + model.intercept), 0, 255)
  );
  for (let i = 1; i < outputs.length; i += 1) {
    outputs[i] = Math.max(outputs[i], outputs[i - 1]);
  }
  return inputs.map((horizontal, index) => ({
    horizontal,
    vertical: outputs[index]
  }));
}

function blendModels(globalModel, edgeModel, edgeWeight) {
  if (!edgeModel) return globalModel;
  return {
    slope:
      globalModel.slope * (1 - edgeWeight) +
      edgeModel.slope * edgeWeight,
    intercept:
      globalModel.intercept * (1 - edgeWeight) +
      edgeModel.intercept * edgeWeight
  };
}

function rgbCorrectionToColorBalance(corrections) {
  const [red, green, blue] = corrections;
  return [
    red - (green + blue) / 2,
    green - (red + blue) / 2,
    blue - (red + green) / 2
  ];
}

function summarizeZone(samples, predicate) {
  const selected = samples.filter((sample) =>
    predicate(luminance(...sample.target)) &&
    !sample.isEdge &&
    isSafeColorReferenceSample(sample)
  );
  if (selected.length < 64) return null;
  const cells = new Map();
  selected.forEach((sample) => {
    const hasPosition =
      Number.isFinite(sample.x) &&
      Number.isFinite(sample.y) &&
      Number.isFinite(sample.width) &&
      Number.isFinite(sample.height);
    const key = hasPosition
      ? `${Math.min(3, Math.floor((sample.x / sample.width) * 4))}:${Math.min(
          3,
          Math.floor((sample.y / sample.height) * 4)
        )}`
      : "all";
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(rgbCorrectionToColorBalance(sample.delta));
  });
  let perCell = [...cells.values()]
    .filter((values) => values.length >= 16)
    .map((values) =>
      [0, 1, 2].map((axis) => median(values.map((value) => value[axis])))
    );
  const minimumCells = selected.some((sample) => Number.isFinite(sample.x))
    ? 2
    : 1;
  if (perCell.length < minimumCells) {
    const allAxes = selected.map((sample) =>
      rgbCorrectionToColorBalance(sample.delta)
    );
    perCell = [
      [0, 1, 2].map((axis) =>
        median(allAxes.map((values) => values[axis]))
      )
    ];
  }
  const levels = [0, 1, 2].map((axis) =>
    median(perCell.map((values) => values[axis]))
  );
  const dispersion = median(
    perCell.map((values) =>
      Math.max(...values.map((value, axis) => Math.abs(value - levels[axis])))
    )
  );
  const agreement = clamp(1 - dispersion / 22, 0, 1);
  if (agreement < 0.3) return null;
  const safeGain = clamp(0.4 + agreement * 0.6, 0.4, 1);
  return levels.map((value) => value * safeGain);
}

function isSafeColorReferenceSample(sample) {
  const chroma = (rgb) => Math.max(...rgb) - Math.min(...rgb);
  const referenceLuma = luminance(...sample.ref);
  const targetLuma = luminance(...sample.target);
  const textures = [sample.referenceTexture, sample.targetTexture];
  const hasMeasuredTexture = textures.every(Number.isFinite);
  const textureIsSafe =
    !hasMeasuredTexture ||
    (Math.max(...textures) <= 32 &&
      Math.abs(sample.referenceTexture - sample.targetTexture) <= 18);
  return (
    referenceLuma >= 42 &&
    referenceLuma <= 210 &&
    targetLuma >= 42 &&
    targetLuma <= 210 &&
    Math.abs(referenceLuma - targetLuma) <= 30 &&
    chroma(sample.ref) <= 62 &&
    chroma(sample.target) <= 62 &&
    textureIsSafe
  );
}

function blendLevels(globalLevels, edgeLevels, edgeWeight) {
  if (!edgeLevels) return globalLevels;
  return globalLevels.map(
    (value, axis) =>
      value * (1 - edgeWeight) + edgeLevels[axis] * edgeWeight
  );
}

function finalizeColorBalanceLevels(levels) {
  const gain = 0.65;
  return levels.map((value) =>
    clamp(Math.round(value * gain), -8, 8)
  );
}

function toPhotoshopBalanceLevels(levels) {
  return levels.slice(0, 3);
}

function projectSamplesThroughPrecisionColor(samples, models) {
  return samples.map((sample) => {
    const target = sample.target;
    // Avoid a new capturing callback for every projected sample (RGB is fixed).
    const ref = [
      clamp(models[0].slope * target[0] + models[0].intercept, 0, 255),
      clamp(models[1].slope * target[1] + models[1].intercept, 0, 255),
      clamp(models[2].slope * target[2] + models[2].intercept, 0, 255)
    ];
    return {
      ref,
      target: sample.target,
      referenceTexture: sample.referenceTexture,
      targetTexture: sample.targetTexture,
      referenceTextureWide: sample.referenceTextureWide,
      targetTextureWide: sample.targetTextureWide
    };
  });
}

function buildActionColorBalanceFromPrecisionModels(models, stableSamples = []) {
  const midtoneSamples = stableSamples.filter((sample) => {
    const luma = rgbLuminance(sample.target);
    return !sample.isEdge && luma >= 70 && luma <= 190;
  });
  const usable = midtoneSamples.length >= 64 ? midtoneSamples : stableSamples;
  if (!usable.length) {
    return {
      shadows: [0, 0, 0],
      midtones: [0, 0, 0],
      highlights: [0, 0, 0],
      source: "no-samples"
    };
  }
  const targetMidtone = [0, 1, 2].map((channel) =>
    median(usable.map((sample) => sample.target[channel]))
  );
  const precisionMidtone = targetMidtone.map((value, channel) =>
    clamp(
      models[channel].slope * value + models[channel].intercept,
      0,
      255
    )
  );
  const levels = finalizeColorBalanceLevels(
    rgbCorrectionToColorBalance(
      precisionMidtone.map((value, channel) => value - targetMidtone[channel])
    )
  );
  const outerZone = predicate => {
    const correction = summarizeZone(stableSamples, predicate);
    if (!correction) return [0, 0, 0];
    const proposed = correction.map(value => clamp(Math.round(value * 0.5), -5, 5));
    return Math.max(...proposed.map(Math.abs)) >= 2 ? proposed : [0, 0, 0];
  };
  return {
    shadows: outerZone(luma => luma <= 84),
    midtones: levels,
    highlights: outerZone(luma => luma >= 168),
    source: "precision-midtone-with-zones"
  };
}

function buildColorBalance(
  models,
  stableSamples = [],
  edgeSamples = [],
  edgeWeight = 0
) {
  function zone(predicate) {
    const globalLevels = summarizeZone(stableSamples, predicate);
    if (!globalLevels) return [0, 0, 0];
    const edgeLevels = summarizeZone(edgeSamples, predicate);
    return finalizeColorBalanceLevels(
      blendLevels(globalLevels, edgeLevels, edgeWeight)
    );
  }
  return {
    shadows: zone((luma) => luma <= 100),
    midtones: zone((luma) => luma >= 70 && luma <= 190),
    highlights: zone((luma) => luma >= 160)
  };
}

function resampleSnapshotRegion(snapshot, bounds, outputWidth, outputHeight, sourceBounds = null) {
  if (
    !snapshot ||
    !snapshot.data ||
    snapshot.components < 3 ||
    snapshot.width < 1 ||
    snapshot.height < 1 ||
    snapshot.documentWidth < 1 ||
    snapshot.documentHeight < 1
  ) {
    throw new Error("当前显示画面的参考快照无效，请重新记录。");
  }
  const output = new Uint8Array(
    outputWidth * outputHeight * snapshot.components
  );
  const sourceWidth = snapshot.width;
  const sourceHeight = snapshot.height;
  const components = snapshot.components;
  const sourceLeft = sourceBounds?.left ?? 0;
  const sourceTop = sourceBounds?.top ?? 0;
  const sourceDocumentWidth = sourceBounds?.width ?? snapshot.documentWidth;
  const sourceDocumentHeight = sourceBounds?.height ?? snapshot.documentHeight;

  const xOffsets = new Int32Array(outputWidth * 2);
  const xWeights = new Float64Array(outputWidth);
  for (let x = 0; x < outputWidth; x++) {
    const documentX = bounds.left + ((x + 0.5) / outputWidth) * bounds.width;
    const sourceX = clamp(((documentX - sourceLeft) / sourceDocumentWidth) * sourceWidth - 0.5, 0, sourceWidth - 1);
    const x0 = Math.floor(sourceX);
    xOffsets[x * 2] = x0 * components;
    xOffsets[x * 2 + 1] = Math.min(sourceWidth - 1, x0 + 1) * components;
    xWeights[x] = sourceX - x0;
  }
  for (let y = 0; y < outputHeight; y += 1) {
    const documentY =
      bounds.top + ((y + 0.5) / outputHeight) * bounds.height;
    const sourceY = clamp(
      ((documentY - sourceTop) / sourceDocumentHeight) * sourceHeight - 0.5,
      0,
      sourceHeight - 1
    );
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = sourceY - y0;
    const row0 = y0 * sourceWidth * components, row1 = y1 * sourceWidth * components;

    for (let x = 0; x < outputWidth; x += 1) {
      const x0 = xOffsets[x * 2], x1 = xOffsets[x * 2 + 1], fx = xWeights[x];
      const outputIndex = (y * outputWidth + x) * components;

      for (let channel = 0; channel < components; channel += 1) {
        const topLeft =
          snapshot.data[row0 + x0 + channel];
        const topRight =
          snapshot.data[row0 + x1 + channel];
        const bottomLeft =
          snapshot.data[row1 + x0 + channel];
        const bottomRight =
          snapshot.data[row1 + x1 + channel];
        const top = topLeft * (1 - fx) + topRight * fx;
        const bottom = bottomLeft * (1 - fx) + bottomRight * fx;
        output[outputIndex + channel] = Math.round(
          top * (1 - fy) + bottom * fy
        );
      }
    }
  }

  return {
    data: output,
    width: outputWidth,
    height: outputHeight,
    components
  };
}

function buildToneCurve(stableSamples, model) {
  const inputs = [0, 48, 96, 144, 192, 255];
  const targetLuma = new Float64Array(stableSamples.length);
  const deltas = new Float64Array(stableSamples.length);
  for (let index = 0; index < stableSamples.length; index++) {
    const sample = stableSamples[index];
    const target = luminance(...sample.target);
    const reference = luminance(...sample.ref);
    targetLuma[index] = target;
    deltas[index] = reference - target;
  }
  const outputs = inputs.map((input) => {
    const local = [];
    for (let index = 0; index < targetLuma.length; index++) {
      if (Math.abs(targetLuma[index] - input) <= 28) local.push(deltas[index]);
    }
    const predicted =
      local.length >= 40
        ? input + median(local)
        : model.slope * input + model.intercept;
    return clamp(
      Math.round(clamp(predicted - input, -38, 38) + input),
      0,
      255
    );
  });
  for (let index = 1; index < outputs.length; index += 1) {
    outputs[index] = Math.max(outputs[index], outputs[index - 1]);
  }
  return inputs.map((horizontal, index) => ({
    horizontal,
    vertical: outputs[index]
  }));
}

function buildToneAdjustment(stableSamples, edgeSamples = [], edgeWeight = 0) {
  const globalModel = fitSampleLine(stableSamples);
  const edgeModel = edgeSamples.length
    ? fitSampleLine(edgeSamples)
    : null;
  const model = blendModels(globalModel, edgeModel, edgeWeight);
  const globalCurve = buildToneCurve(stableSamples, globalModel);
  const edgeCurve = edgeModel
    ? buildToneCurve(edgeSamples, edgeModel)
    : null;
  const curve = edgeCurve
    ? globalCurve.map((point, index) => ({
        horizontal: point.horizontal,
        vertical: Math.round(
          point.vertical * (1 - edgeWeight) +
            edgeCurve[index].vertical * edgeWeight
        )
      }))
    : globalCurve;
  const targetMidtone = 128;
  const correctedMidtone =
    model.slope * targetMidtone + model.intercept;
  const brightness = clamp(
    Math.round(correctedMidtone - targetMidtone),
    -35,
    35
  );
  const contrast = clamp(
    Math.round((model.slope - 1) * 100),
    -25,
    25
  );
  const residualSamples = edgeSamples.length ? edgeSamples : stableSamples;
  const residual = median(
    residualSamples.map((sample) =>
      Math.abs(
        luminance(...sample.ref) -
          (model.slope * luminance(...sample.target) + model.intercept)
      )
    )
  );
  return {
    brightness,
    contrast,
    curve,
    model,
    residual
  };
}

function estimateBrightnessContrast(samples) {
  const targetLuma = samples.map((sample) => rgbLuminance(sample.target));
  const referenceLuma = samples.map((sample) => rgbLuminance(sample.ref));
  const targetP10 = percentileInPlace(targetLuma, 0.1);
  const targetP50 = percentileInPlace(targetLuma, 0.5);
  const targetP90 = percentileInPlace(targetLuma, 0.9);
  const referenceP10 = percentileInPlace(referenceLuma, 0.1);
  const referenceP50 = percentileInPlace(referenceLuma, 0.5);
  const referenceP90 = percentileInPlace(referenceLuma, 0.9);
  const targetRange = Math.max(12, targetP90 - targetP10);
  const referenceRange = Math.max(12, referenceP90 - referenceP10);
  const rangeRatio = clamp(referenceRange / targetRange, 0.72, 1.32);

  return {
    brightness: clamp((referenceP50 - targetP50) * 1.35, -55, 55),
    contrast: clamp((rangeRatio - 1) * 125, -35, 35),
    targetP10,
    targetP50,
    targetP90,
    referenceP10,
    referenceP50,
    referenceP90,
    rangeRatio
  };
}

function estimateTextureContrast(
  samples,
  referenceKey = "referenceTexture",
  targetKey = "targetTexture"
) {
  const logRatios = [];
  for (const sample of samples) {
    const targetTexture = sample[targetKey] || 0;
    const referenceTexture = sample[referenceKey] || 0;
    if (
      targetTexture < 1.5 ||
      referenceTexture < 1.5 ||
      targetTexture > 42 ||
      referenceTexture > 42
    ) {
      continue;
    }
    const ratio = referenceTexture / targetTexture;
    if (ratio >= 0.65 && ratio <= 1.6) {
      logRatios.push(Math.log(ratio));
    }
  }
  if (logRatios.length < 260) return null;
  const center = median(logRatios);
  for (let i = 0; i < logRatios.length; i++) logRatios[i] = Math.abs(logRatios[i] - center);
  const dispersion = median(logRatios);
  const ratio = clamp(Math.exp(center), 0.72, 1.35);
  return {
    count: logRatios.length,
    ratio,
    contrast: clamp((ratio - 1) * 170, -45, 45),
    confidence: clamp(
      Math.min(1, logRatios.length / 1400) * (1 - dispersion / 0.3),
      0,
      1
    )
  };
}

function blendTextureContrast(globalTexture, edgeTexture, edgeWeight) {
  if (!globalTexture) return edgeTexture;
  if (!edgeTexture) return globalTexture;
  const ratio = Math.exp(
    Math.log(globalTexture.ratio) * (1 - edgeWeight) +
      Math.log(edgeTexture.ratio) * edgeWeight
  );
  return {
    count: Math.round(
      globalTexture.count * (1 - edgeWeight) + edgeTexture.count * edgeWeight
    ),
    ratio,
    contrast: clamp((ratio - 1) * 170, -45, 45),
    confidence:
      globalTexture.confidence * (1 - edgeWeight) +
      edgeTexture.confidence * edgeWeight
  };
}

function combineTextureScales(fine, wide) {
  if (!fine) return wide;
  if (!wide) return fine;
  const ratio = Math.exp(
    Math.log(fine.ratio) * 0.6 + Math.log(wide.ratio) * 0.4
  );
  return {
    count: Math.round(fine.count * 0.6 + wide.count * 0.4),
    ratio,
    contrast: clamp((ratio - 1) * 170, -45, 45),
    confidence: fine.confidence * 0.6 + wide.confidence * 0.4
  };
}

function evaluateToneCurve(curve, input) {
  const x = clamp(input, 0, 255);
  for (let index = 1; index < curve.length; index += 1) {
    const right = curve[index];
    const left = curve[index - 1];
    if (x <= right.horizontal) {
      const span = Math.max(1, right.horizontal - left.horizontal);
      const amount = (x - left.horizontal) / span;
      return left.vertical + (right.vertical - left.vertical) * amount;
    }
  }
  return curve[curve.length - 1].vertical;
}

function simulateModernBrightnessContrast(input, brightness, contrast) {
  const contrastOutput =
    128 + (clamp(input, 0, 255) - 128) * (1 + contrast / 150);
  // Modern Photoshop Brightness protects highlights when lifting and shadows
  // when darkening. This response is calibrated at middle gray to the 2.15
  // slider factor already used by the panel.
  const protection =
    brightness >= 0
      ? 1 - clamp(contrastOutput, 0, 255) / 255
      : clamp(contrastOutput, 0, 255) / 255;
  return clamp(contrastOutput + (brightness * protection) / 1.075, 0, 255);
}

function fitBrightnessContrastToToneCurve(
  samples,
  toneCurve,
  baselineBrightness,
  baselineContrast
) {
  const candidateSamples = samples.filter((sample) => {
    const target = rgbLuminance(sample.target);
    const chroma = Math.max(...sample.target) - Math.min(...sample.target);
    return target >= 20 && target <= 225 && chroma <= 72;
  });
  const usable = candidateSamples.length >= 240 ? candidateSamples : samples;
  const stride = Math.max(1, Math.floor(usable.length / 1800));
  const fitSamples = [];
  for (let index = 0; index < usable.length; index += stride) {
    const input = rgbLuminance(usable[index].target);
    fitSamples.push({ input, target: evaluateToneCurve(toneCurve, input) });
  }
  if (!fitSamples.length) {
    return { brightness: baselineBrightness, contrast: baselineContrast, residual: 0 };
  }
  let best = {
    brightness: baselineBrightness,
    contrast: baselineContrast,
    error: Number.POSITIVE_INFINITY
  };
  const brightnessMin = clamp(baselineBrightness - 24, -70, 70);
  const brightnessMax = clamp(baselineBrightness + 24, -70, 70);
  const contrastMin = clamp(baselineContrast - 24, -45, 45);
  const contrastMax = clamp(baselineContrast + 24, -45, 45);
  const contrastOutputs = new Float64Array(fitSamples.length);
  const shadowProtection = new Float64Array(fitSamples.length);
  // The contrast part is independent of brightness. Compute it once per column,
  // keeping the same arithmetic and tie order as the original exhaustive search.
  for (let contrast = contrastMin; contrast <= contrastMax; contrast += 1) {
    for (let index = 0; index < fitSamples.length; index += 1) {
      const output = 128 + (clamp(fitSamples[index].input, 0, 255) - 128) * (1 + contrast / 150);
      contrastOutputs[index] = output;
      shadowProtection[index] = clamp(output, 0, 255) / 255;
    }
    for (let brightness = brightnessMin; brightness <= brightnessMax; brightness += 1) {
      let error = 0;
      for (let index = 0; index < fitSamples.length; index += 1) {
        const protection = brightness >= 0 ? 1 - shadowProtection[index] : shadowProtection[index];
        const delta =
          clamp(contrastOutputs[index] + (brightness * protection) / 1.075, 0, 255) -
          fitSamples[index].target;
        error += delta * delta;
        // Remaining squared errors cannot lower this partial sum. Strict >
        // preserves every tie and the exact residual of the eventual winner.
        if (error > best.error) break;
      }
      if (error < best.error || (error === best.error &&
        (brightness < best.brightness || (brightness === best.brightness && contrast < best.contrast)))) {
        best = { brightness, contrast, error };
      }
    }
  }
  return {
    brightness: best.brightness,
    contrast: best.contrast,
    residual: Math.sqrt(best.error / fitSamples.length)
  };
}

function buildBrightnessContrast(
  stableSamples,
  edgeSamples = [],
  edgeWeight = 0,
  precisionTone = null
) {
  const globalEstimate = estimateBrightnessContrast(stableSamples);
  const edgeEstimate = edgeSamples.length
    ? estimateBrightnessContrast(edgeSamples)
    : null;
  const globalTexture = estimateTextureContrast(stableSamples);
  const edgeTexture = edgeSamples.length
    ? estimateTextureContrast(edgeSamples)
    : null;
  const globalWideTexture = estimateTextureContrast(
    stableSamples,
    "referenceTextureWide",
    "targetTextureWide"
  );
  const edgeWideTexture = edgeSamples.length
    ? estimateTextureContrast(
        edgeSamples,
        "referenceTextureWide",
        "targetTextureWide"
      )
    : null;
  const texture = combineTextureScales(
    blendTextureContrast(globalTexture, edgeTexture, edgeWeight),
    blendTextureContrast(globalWideTexture, edgeWideTexture, edgeWeight)
  );
  const globalModel = fitSampleLine(stableSamples);
  const edgeModel = edgeSamples.length
    ? fitSampleLine(edgeSamples)
    : null;
  const pairedModel = blendModels(globalModel, edgeModel, edgeWeight);
  const model = precisionTone ? precisionTone.model : pairedModel;
  const middleInput = 128;
  const middleOutput = model.slope * middleInput + model.intercept;
  const middleDelta = middleOutput - middleInput;

  // Action layers have only two tone controls. When precision mode has a
  // reliable edge-aware tone model, that model is the source of truth; local
  // texture may describe content detail but must not pull the seam away from
  // the already validated edge fit.
  const baselineBrightness = clamp(Math.round(middleDelta * 2.15), -70, 70);
  const tonalContrast = clamp((model.slope - 1) * 150, -45, 45);
  const baselineContrast = Math.round(tonalContrast);
  const textureWeight =
    texture && !precisionTone
      ? clamp(texture.confidence * 0.65, 0, 0.65)
      : 0;
  const textureContrast = clamp(
    Math.round(
      tonalContrast * (1 - textureWeight) +
        (texture ? texture.contrast : 0) * textureWeight
    ),
    -45,
    45
  );
  const toneFit = precisionTone
    ? fitBrightnessContrastToToneCurve(
        edgeSamples.length ? edgeSamples : stableSamples,
        precisionTone.curve,
        baselineBrightness,
        baselineContrast
      )
    : null;
  const brightness = toneFit ? toneFit.brightness : baselineBrightness;
  const contrast = toneFit ? toneFit.contrast : textureContrast;
  const residualSamples = edgeSamples.length ? edgeSamples : stableSamples;
  const residual = median(
    residualSamples.map((sample) => {
      const target = rgbLuminance(sample.target);
      const reference = rgbLuminance(sample.ref);
      const predicted = model.slope * target + model.intercept;
      return Math.abs(reference - predicted);
    })
  );

  return {
    brightness,
    contrast,
    residual,
    directFit: {
      middleInput,
      middleOutput,
      middleDelta,
      slope: model.slope,
      intercept: model.intercept,
      tonalContrast,
      textureRatio: texture ? texture.ratio : null,
      textureContrast: texture ? texture.contrast : null,
      textureWeight,
      textureConfidence: texture ? texture.confidence : 0,
      estimatedContrast: textureContrast,
      toneFitResidual: toneFit ? toneFit.residual : null
    },
    model,
    global: globalEstimate,
    edge: edgeEstimate,
    texture
  };
}

// Raw image deltas are integers in [-255,255]. Exact histograms avoid sorting
// large per-channel arrays. Keep the generic path for fractional/out-of-range input.
function histogramMedian(histogram, count) {
  const lower = Math.floor((count - 1) / 2), upper = Math.floor(count / 2);
  let cumulative = 0, low = -1;
  for (let value = 0; value < histogram.length; value++) {
    cumulative += histogram[value];
    if (low < 0 && cumulative > lower) low = value;
    if (cumulative > upper) return (low + value) / 2;
  }
  return 0;
}

function integerDeltaStatistics(samples) {
  if (samples.length < 2048) return null;
  const channels = [new Uint32Array(511), new Uint32Array(511), new Uint32Array(511)];
  for (const sample of samples) {
    const d = sample.delta;
    for (let c = 0; c < 3; c++) {
      const value = d[c];
      if (!Number.isInteger(value) || value < -255 || value > 255) return null;
      channels[c][value + 255]++;
    }
  }
  const centers = [], thresholds = [], deviations = new Uint32Array(1021);
  for (let c = 0; c < 3; c++) {
    const histogram = channels[c];
    const center = histogramMedian(histogram, samples.length) - 255;
    centers[c] = center;
    deviations.fill(0);
    for (let value = 0; value < histogram.length; value++) {
      // Doubled half-integer distances are integer bins; no quantization.
      deviations[Math.abs(value - 255 - center) * 2] += histogram[value];
    }
    thresholds[c] = clamp((histogramMedian(deviations, samples.length) / 2) * 3.2, 8, 24);
  }
  return { centers, thresholds };
}

function robustFilterSamples(samples) {
  if (!samples.length) return [];
  const integerStats = integerDeltaStatistics(samples);
  const deltaMedian = integerStats ? integerStats.centers : [];
  const thresholds = integerStats ? integerStats.thresholds : [];
  if (!integerStats) {
    // One numeric scratch buffer instead of six boxed arrays and callback closures.
    const scratch = new Array(samples.length);
    for (let channel = 0; channel < 3; channel++) {
      for (let i = 0; i < samples.length; i++) scratch[i] = samples[i].delta[channel];
      const center = median(scratch);
      deltaMedian[channel] = center;
      for (let i = 0; i < scratch.length; i++) scratch[i] = Math.abs(scratch[i] - center);
      thresholds[channel] = clamp(median(scratch) * 3.2, 8, 24);
    }
  }
  return samples.filter((sample) =>
    Math.abs(sample.delta[0] - deltaMedian[0]) <= thresholds[0] &&
    Math.abs(sample.delta[1] - deltaMedian[1]) <= thresholds[1] &&
    Math.abs(sample.delta[2] - deltaMedian[2]) <= thresholds[2]
  );
}

function sampleDeltaDispersion(samples, center) {
  const values = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const delta = samples[i].delta;
    values[i] = Math.max(Math.abs(delta[0] - center[0]), Math.abs(delta[1] - center[1]), Math.abs(delta[2] - center[2]));
  }
  return median(values);
}

function selectFullFrameAnchors(candidates, width, height) {
  const columns = 12;
  const rows = 8;
  const cells = new Map();
  for (const sample of candidates) {
    const column = Math.min(columns - 1, Math.floor((sample.x / width) * columns));
    const row = Math.min(rows - 1, Math.floor((sample.y / height) * rows));
    const key = `${column}:${row}`;
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(sample);
  }

  const accepted = [];
  const diagnostics = [];
  for (const [key, samples] of cells) {
    if (samples.length < 56) continue;
    const center = [0, 1, 2].map((channel) =>
      median(samples.map((sample) => sample.delta[channel]))
    );
    const deltaDispersion = sampleDeltaDispersion(samples, center);
    const texturePairs = samples.filter(
      (sample) =>
        Number.isFinite(sample.referenceTexture) &&
        Number.isFinite(sample.targetTexture) &&
        sample.referenceTexture <= 42 &&
        sample.targetTexture <= 42
    );
    const textureAgreement = texturePairs.length
      ? median(
          texturePairs.map((sample) =>
            Math.abs(sample.referenceTexture - sample.targetTexture)
          )
        )
      : 99;
    const textureMatchRatio = texturePairs.length / samples.length;

    // A full-frame return may redraw people and props, so pixel count alone is
    // not enough. An anchor tile needs a coherent RGB correction and broadly
    // matching local structure; this retains truss/floor/wall tiles and drops
    // redraws such as a softbox, costume, or moved crowd.
    const coherent = deltaDispersion <= 9.5;
    const structured =
      textureMatchRatio >= 0.22 && textureAgreement <= 10.5;
    if (!coherent || !structured) continue;

    const stride = Math.max(1, Math.ceil(samples.length / 220));
    for (let index = 0; index < samples.length; index += stride) {
      accepted.push(samples[index]);
    }
    diagnostics.push({
      key,
      count: samples.length,
      deltaDispersion,
      textureAgreement
    });
  }
  return {
    samples: accepted,
    cellCount: diagnostics.length,
    diagnostics
  };
}

function meanModelError(sample, models) {
  const r = sample.ref, t = sample.target;
  return (Math.abs(r[0] - (models[0].slope * t[0] + models[0].intercept)) +
    Math.abs(r[1] - (models[1].slope * t[1] + models[1].intercept)) +
    Math.abs(r[2] - (models[2].slope * t[2] + models[2].intercept))) / 3;
}

function sourceColorError(sample) {
  return (Math.abs(sample.delta[0]) + Math.abs(sample.delta[1]) + Math.abs(sample.delta[2])) / 3;
}

function adaptEdgeWeight(stable, edges, globalModels, edgeModels, edgeWeight, edgeBefore) {
  if (edgeBefore > 2.5) return edgeWeight;
  const candidate = weight => globalModels.map((model, ch) => blendModels(model, edgeModels[ch], weight));
  const original = candidate(edgeWeight);
  let score = median(edges.map(sample => meanModelError(sample, original)));
  if (score <= Math.max(0, edgeBefore - 0.15)) return edgeWeight;
  const overallLimit = median(stable.map(sample => meanModelError(sample, original))) + 0.65;
  for (const weight of [0.88, 1]) {
    const models = candidate(weight);
    const error = median(edges.map(sample => meanModelError(sample, models)));
    if (error < score - 0.15 && median(stable.map(sample => meanModelError(sample, models))) <= overallLimit) {
      edgeWeight = weight;
      score = error;
    }
  }
  return edgeWeight;
}

function analyzePair(referencePixels, targetPixels, options = {}) {
  const includeActionAnalysis = options.includeActionAnalysis !== false;
  const needsTexture = includeActionAnalysis || Boolean(options.fullFrame);
  if (
    referencePixels.width !== targetPixels.width ||
    referencePixels.height !== targetPixels.height ||
    referencePixels.components < 3 ||
    targetPixels.components < 3
  ) {
    throw new Error("两个图层的采样尺寸不同。请确认它们位置对齐且存在有效重叠区域。");
  }

  const refData = referencePixels.data;
  const targetData = targetPixels.data;
  const refComponents = referencePixels.components;
  const targetComponents = targetPixels.components;
  const pixelCount = referencePixels.width * referencePixels.height;
  const edgeSides = options.edgeSides || {};
  const hasActiveEdge = Boolean(
    edgeSides.left || edgeSides.top || edgeSides.right || edgeSides.bottom
  );
  const edgeBand = Math.max(
    6,
    Math.round(
      Math.min(referencePixels.width, referencePixels.height) * 0.16
    )
  );
  const candidates = [];
  let referenceTextureCache = null, targetTextureCache = null;
  // Sparse images do not amortize a full-image luminance plane.
  const textureCacheThreshold = Math.max(512, Math.ceil(pixelCount / 16));

  for (let pixel = 0; pixel < pixelCount; pixel += 1) {
    const ri = pixel * refComponents;
    const ti = pixel * targetComponents;
    const x = pixel % referencePixels.width;
    const y = Math.floor(pixel / referencePixels.width);
    const r0 = refData[ri], r1 = refData[ri + 1], r2 = refData[ri + 2];
    const t0 = targetData[ti], t1 = targetData[ti + 1], t2 = targetData[ti + 2];
    const refMin = Math.min(r0, r1, r2), refMax = Math.max(r0, r1, r2);
    const targetMin = Math.min(t0, t1, t2), targetMax = Math.max(t0, t1, t2);
    if (refMin < 10 || targetMin < 10 || refMax > 245 || targetMax > 245) continue;
    if (refMax - refMin > 82 || targetMax - targetMin > 105) continue;
    const refLuma = luminance(r0, r1, r2), targetLuma = luminance(t0, t1, t2);
    if (Math.abs(refLuma - targetLuma) > 48) continue;
    // Rejected pixels never allocate RGB arrays.
    const ref = [r0, r1, r2], target = [t0, t1, t2];

    const delta = [ref[0] - target[0], ref[1] - target[1], ref[2] - target[2]];
    let edgeDistance = Infinity;
    if (edgeSides.left) edgeDistance = Math.min(edgeDistance, x);
    if (edgeSides.top) edgeDistance = Math.min(edgeDistance, y);
    if (edgeSides.right) edgeDistance = Math.min(edgeDistance, referencePixels.width - 1 - x);
    if (edgeSides.bottom) edgeDistance = Math.min(edgeDistance, referencePixels.height - 1 - y);
    const isEdge =
      hasActiveEdge &&
      edgeDistance <= edgeBand;
    if (includeActionAnalysis && !referenceTextureCache && candidates.length >= textureCacheThreshold) {
      referenceTextureCache = createTextureCache(referencePixels);
      targetTextureCache = createTextureCache(targetPixels);
    }
    candidates.push({
      ref,
      target,
      delta,
      x,
      y,
      width: referencePixels.width,
      height: referencePixels.height,
      isEdge,
      referenceTexture: referenceTextureCache ? cachedTextureContrast(referenceTextureCache, x, y) : needsTexture ? localTextureContrast(
        refData,
        refComponents,
        referencePixels.width,
        referencePixels.height,
        x,
        y
      ) : null,
      targetTexture: targetTextureCache ? cachedTextureContrast(targetTextureCache, x, y) : needsTexture ? localTextureContrast(
        targetData,
        targetComponents,
        targetPixels.width,
        targetPixels.height,
        x,
        y
      ) : null,
      referenceTextureWide: referenceTextureCache ? cachedTextureContrast(referenceTextureCache, x, y, 2) : includeActionAnalysis ? localTextureContrast(
        refData,
        refComponents,
        referencePixels.width,
        referencePixels.height,
        x,
        y,
        2
      ) : null,
      targetTextureWide: targetTextureCache ? cachedTextureContrast(targetTextureCache, x, y, 2) : includeActionAnalysis ? localTextureContrast(
        targetData,
        targetComponents,
        targetPixels.width,
        targetPixels.height,
        x,
        y,
        2
      ) : null
    });
  }

  referenceTextureCache = null;
  targetTextureCache = null;

  if (candidates.length < MIN_STABLE_SAMPLES) {
    const error = new Error(
      `只找到 ${candidates.length} 个可靠像素，无法安全自动匹配。请确保原图与回传图完全对齐。`
    );
    if (candidates.length === 0) error.code = "EMPTY_SAMPLE";
    throw error;
  }

  const fullFrameAnchors = options.fullFrame
    ? selectFullFrameAnchors(
        candidates,
        referencePixels.width,
        referencePixels.height
      )
    : null;
  const anchorCandidates =
    fullFrameAnchors && fullFrameAnchors.samples.length >= MIN_STABLE_SAMPLES
      ? fullFrameAnchors.samples
      : candidates;
  const stable = robustFilterSamples(anchorCandidates);

  if (stable.length < MIN_STABLE_SAMPLES) {
    throw new Error(
      `稳健筛选后仅剩 ${stable.length} 个像素，原图与回传图的内容差异可能过大。`
    );
  }

  const globalModels = [0, 1, 2].map((channel) =>
    fitSampleLine(stable, channel)
  );
  const edgeStable = robustFilterSamples(
    candidates.filter((sample) => sample.isEdge)
  );
  const hasReliableEdge =
    !options.fullFrame && edgeStable.length >= MIN_EDGE_SAMPLES;
  const edgeModels = hasReliableEdge
    ? [0, 1, 2].map((channel) =>
        fitSampleLine(edgeStable, channel)
      )
    : null;
  const initialEdgeWeight = hasReliableEdge
    ? clamp(
        0.58 +
          0.18 *
            Math.min(
              1,
              edgeStable.length / Math.max(600, pixelCount * 0.05)
            ),
        0.58,
        0.76
      )
    : 0;
  const edgeBefore = hasReliableEdge ? median(edgeStable.map(sourceColorError)) : 0;
  const edgeWeight = hasReliableEdge
    ? adaptEdgeWeight(stable, edgeStable, globalModels, edgeModels, initialEdgeWeight, edgeBefore)
    : 0;
  const models = globalModels.map((model, channel) =>
    blendModels(model, edgeModels ? edgeModels[channel] : null, edgeWeight)
  );
  const curves = models.map(buildCurve);
  const actionStable = includeActionAnalysis ? projectSamplesThroughPrecisionColor(stable, models) : null;
  const actionEdge = includeActionAnalysis ? projectSamplesThroughPrecisionColor(
    hasReliableEdge ? edgeStable : [],
    models
  ) : null;
  const colorBalance = includeActionAnalysis ? buildActionColorBalanceFromPrecisionModels(
    models,
    stable
  ) : null;
  const tone = buildToneAdjustment(
    stable,
    hasReliableEdge ? edgeStable : [],
    edgeWeight
  );
  const brightnessContrast = includeActionAnalysis ? buildBrightnessContrast(
    actionStable,
    actionEdge,
    edgeWeight,
    tone
  ) : null;
  const residual = median(
    stable.map((sample) => meanModelError(sample, models))
  );
  const confidence = clamp(
    Math.round(
      100 *
        Math.min(1, stable.length / Math.max(1200, pixelCount * 0.12)) *
        Math.max(0.35, 1 - residual / 45)
    ),
    1,
    100
  );
  const edgeResidual = hasReliableEdge
    ? median(
        edgeStable.map((sample) => meanModelError(sample, models))
      )
    : 0;
  const edgeConfidence = hasReliableEdge
    ? clamp(
        Math.round(
          100 *
            Math.min(1, edgeStable.length / Math.max(500, pixelCount * 0.025)) *
            Math.max(0.25, 1 - edgeResidual / 28)
        ),
        1,
        100
      )
    : 0;
  const combinedConfidence = hasReliableEdge
    ? clamp(Math.round(confidence * 0.45 + edgeConfidence * 0.55), 1, 100)
    : confidence;
  const recommendedOpacity = hasReliableEdge && edgeBefore > 2.5 && edgeResidual < edgeBefore - 0.35
    ? clamp(Math.round(58 + edgeBefore * 1.8), 58, 92)
    : 0;

  // v1.7.0 perceptual Oklab + IRLS + smooth monotonic LUT integration
  let v170Model = null;
  let finalCurves = curves;
  let finalTone = tone;
  let finalColorBalance = colorBalance;
  let finalBrightnessContrast = brightnessContrast;
  try {
    v170Model = solveV170Model(targetPixels, referencePixels);
    if (v170Model && v170Model.enabled) {
      const v170Knots = [0, 32, 64, 96, 128, 160, 192, 224, 255];
      const evalPtsLut = (pts) => {
        const sorted = (pts || []).slice().sort((a, b) => a.horizontal - b.horizontal);
        const lut = new Float64Array(256);
        for (let x = 0; x < 256; x++) {
          if (!sorted.length) { lut[x] = x; continue; }
          if (x <= sorted[0].horizontal) { lut[x] = clamp(sorted[0].vertical, 0, 255); continue; }
          if (x >= sorted[sorted.length - 1].horizontal) { lut[x] = clamp(sorted[sorted.length - 1].vertical, 0, 255); continue; }
          let idx = 0;
          while (idx < sorted.length - 2 && sorted[idx + 1].horizontal < x) idx++;
          const p0 = sorted[idx], p1 = sorted[idx + 1];
          const t = (x - p0.horizontal) / Math.max(1, p1.horizontal - p0.horizontal);
          lut[x] = clamp(p0.vertical + t * (p1.vertical - p0.vertical), 0, 255);
        }
        return lut;
      };
      const scoreCurvesOnSamples = (cCurves, cTone) => {
        const cLuts = cCurves.map(evalPtsLut);
        const tLut = evalPtsLut(cTone.curve);
        const evalCurveSet = (list) => {
          let err = 0;
          for (let i = 0; i < list.length; i++) {
            const s = list[i];
            const r0 = s.target[0], g0 = s.target[1], b0 = s.target[2];
            const rc = cLuts[0][r0], gc = cLuts[1][g0], bc = cLuts[2][b0];
            const luma0 = 0.3 * r0 + 0.59 * g0 + 0.11 * b0;
            const lumac = 0.3 * rc + 0.59 * gc + 0.11 * bc;
            const r1 = rc + (luma0 - lumac), g1 = gc + (luma0 - lumac), b1 = bc + (luma0 - lumac);
            const luma1 = clamp(0.3 * r1 + 0.59 * g1 + 0.11 * b1, 0, 255);
            const li = Math.floor(luma1), lf = luma1 - li;
            const desiredLuma = tLut[li] * (1 - lf) + tLut[Math.min(255, li + 1)] * lf;
            const dl = desiredLuma - luma1;
            const pr = clamp(r1 + dl, 0, 255) - s.ref[0];
            const pg = clamp(g1 + dl, 0, 255) - s.ref[1];
            const pb = clamp(b1 + dl, 0, 255) - s.ref[2];
            err += 0.299 * pr * pr + 0.587 * pg * pg + 0.114 * pb * pb;
          }
          return err / Math.max(1, list.length);
        };
        const gErr = evalCurveSet(stable);
        if (hasReliableEdge && edgeWeight > 0) {
          return gErr * (1 - edgeWeight) + evalCurveSet(edgeStable) * edgeWeight;
        }
        return gErr;
      };
      const scoreActionOnSamples = (bc, cb, sampleLimit = 0) => {
        const bVal = bc?.brightness || 0, cVal = bc?.contrast || 0;
        const m = cb?.midtones || [0, 0, 0];
        const applyBC = (v) => {
          const cOut = 128 + (v - 128) * (1 + cVal / 150);
          const prot = bVal >= 0 ? 1 - clamp(cOut, 0, 255) / 255 : clamp(cOut, 0, 255) / 255;
          return clamp(cOut + (bVal * prot) / 1.075, 0, 255);
        };
        const evalSet = (list) => {
          const step = sampleLimit > 0 && list.length > sampleLimit ? Math.floor(list.length / sampleLimit) : 1;
          let err = 0, cnt = 0;
          for (let i = 0; i < list.length; i += step) {
            const s = list[i];
            let r = s.target[0], g = s.target[1], b = s.target[2];
            const luma0 = 0.3 * r + 0.59 * g + 0.11 * b;
            const lumaBC = 0.3 * applyBC(r) + 0.59 * applyBC(g) + 0.11 * applyBC(b);
            const dl = lumaBC - luma0;
            r = clamp(r + dl, 0, 255); g = clamp(g + dl, 0, 255); b = clamp(b + dl, 0, 255);
            const lum = (0.3 * r + 0.59 * g + 0.11 * b) / 255;
            const midW = 4 * lum * (1 - lum);
            const rm = r + m[0] * midW * 1.2;
            const gm = g + m[1] * midW * 1.2;
            const bm = b + m[2] * midW * 1.2;
            const lumAfter = 0.3 * rm + 0.59 * gm + 0.11 * bm;
            const dl2 = 0.3 * r + 0.59 * g + 0.11 * b - lumAfter;
            const pr = clamp(rm + dl2, 0, 255) - s.ref[0];
            const pg = clamp(gm + dl2, 0, 255) - s.ref[1];
            const pb = clamp(bm + dl2, 0, 255) - s.ref[2];
            err += 0.299 * pr * pr + 0.587 * pg * pg + 0.114 * pb * pb;
            cnt++;
          }
          return err / Math.max(1, cnt);
        };
        const globalErr = evalSet(stable);
        if (hasReliableEdge && edgeWeight > 0) {
          return globalErr * (1 - edgeWeight) + evalSet(edgeStable) * edgeWeight;
        }
        return globalErr;
      };

      const v170Curves = [0, 1, 2].map((ch) => {
        const ys = v170Knots.map((x) => {
          const p = evaluateV170Pixel(x / 255, x / 255, x / 255, v170Model);
          const val = p[ch] * 255;
          return Number.isFinite(val) ? clamp(Math.round(val), 0, 255) : x;
        });
        for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1]);
        return v170Knots.map((horizontal, idx) => ({ horizontal, vertical: ys[idx] }));
      });
      let v170Tone = null;
      let v170Bc = null;
      if (v170Model.masterLut) {
        const okL = v170Model.cfg?.use_oklab ? (v170Model.okShift?.[0] || 0) : 0;
        const ys = v170Knots.map((x) => {
          const lt = evalLut(x / 255, v170Model.masterLut);
          const hlw = clamp((0.96 - lt) / 0.12, 0.15, 1.0);
          const val = clamp((lt + okL * hlw) * 255, 0, 255);
          return Number.isFinite(val) ? Math.round(val) : x;
        });
        for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1]);
        const v170ToneCurve = v170Knots.map((horizontal, idx) => ({ horizontal, vertical: ys[idx] }));
        const v170Mid = evaluateToneCurve(v170ToneCurve, 128);
        v170Tone = {
          ...tone,
          curve: v170ToneCurve,
          brightness: clamp(Math.round(v170Mid - 128), -35, 35),
        };
        if (includeActionAnalysis && brightnessContrast) {
          const v170BcFit = fitBrightnessContrastToToneCurve(
            actionEdge && actionEdge.length ? actionEdge : actionStable,
            v170ToneCurve,
            brightnessContrast.brightness,
            brightnessContrast.contrast
          );
          v170Bc = {
            ...brightnessContrast,
            brightness: v170BcFit.brightness,
            contrast: v170BcFit.contrast,
            directFit: {
              ...brightnessContrast.directFit,
              toneFitResidual: v170BcFit.residual,
            },
          };
        }
      }

      // Build IRLS Huber + highlight-protected monotonic curves & tone LUT directly for renderCurvesStack
      const buildIrlsCurvesAndTone = () => {
        const useEdge = hasReliableEdge && edgeWeight > 0;
        const gStep = stable.length > 1500 ? Math.floor(stable.length / 1500) : 1;
        const eStep = useEdge && edgeStable.length > 800 ? Math.floor(edgeStable.length / 800) : 1;
        const combined = [];
        const gW = useEdge ? (1 - edgeWeight) : 1;
        for (let i = 0; i < stable.length; i += gStep) combined.push({ s: stable[i], baseW: gW });
        if (useEdge) {
          for (let i = 0; i < edgeStable.length; i += eStep) combined.push({ s: edgeStable[i], baseW: edgeWeight });
        }
        const m = combined.length;
        const tL = new Float64Array(m), rL = new Float64Array(m), wL = new Float64Array(m);
        const tCh = [new Float64Array(m), new Float64Array(m), new Float64Array(m)];
        const rCh = [new Float64Array(m), new Float64Array(m), new Float64Array(m)];
        for (let i = 0; i < m; i++) {
          const { s, baseW } = combined[i];
          const l0 = (0.3 * s.target[0] + 0.59 * s.target[1] + 0.11 * s.target[2]) / 255;
          const lr = (0.3 * s.ref[0] + 0.59 * s.ref[1] + 0.11 * s.ref[2]) / 255;
          tL[i] = l0;
          rL[i] = lr;
          const dl = lr - l0;
          const hlProt = l0 > 0.78 ? 0.65 : 1.0;
          const res = Math.abs(dl);
          const huber = res <= 0.045 ? 1.0 : 0.045 / Math.max(res, 1e-6);
          wL[i] = baseW * hlProt * huber;
          for (let ch = 0; ch < 3; ch++) {
            tCh[ch][i] = s.target[ch] / 255;
            rCh[ch][i] = clamp((s.ref[ch] - dl * 255) / 255, 0, 1);
          }
        }
        const lutTone = fitMonotonicToneLut(tL, rL, wL, 9, 0.06, 0.012);
        const toneYs = v170Knots.map((x) => clamp(Math.round(evalLut(x / 255, lutTone) * 255), 0, 255));
        for (let i = 1; i < toneYs.length; i++) toneYs[i] = Math.max(toneYs[i], toneYs[i - 1]);
        const irlsToneCurve = v170Knots.map((horizontal, idx) => ({ horizontal, vertical: toneYs[idx] }));
        const irlsMid = evaluateToneCurve(irlsToneCurve, 128);
        const irlsTone = {
          ...tone,
          curve: irlsToneCurve,
          brightness: clamp(Math.round(irlsMid - 128), -35, 35),
        };
        const irlsCurves = [0, 1, 2].map((ch) => {
          const lutC = fitMonotonicToneLut(tCh[ch], rCh[ch], wL, 9, 0.06, 0.015);
          const ys = v170Knots.map((x) => clamp(Math.round(evalLut(x / 255, lutC) * 255), 0, 255));
          for (let i = 1; i < ys.length; i++) ys[i] = Math.max(ys[i], ys[i - 1]);
          return v170Knots.map((horizontal, idx) => ({ horizontal, vertical: ys[idx] }));
        });
        return { irlsCurves, irlsTone };
      };

      const { irlsCurves, irlsTone } = buildIrlsCurvesAndTone();
      let bestCurveErr = scoreCurvesOnSamples(curves, tone);
      const curveCandidates = [
        [irlsCurves, irlsTone],
        [irlsCurves, tone],
        [curves, irlsTone],
        [v170Curves, tone],
      ];
      if (v170Tone) {
        curveCandidates.push([curves, v170Tone], [v170Curves, v170Tone], [irlsCurves, v170Tone]);
      }
      for (const [candCurves, candTone] of curveCandidates) {
        const err = scoreCurvesOnSamples(candCurves, candTone);
        if (err < bestCurveErr) {
          bestCurveErr = err;
          finalCurves = candCurves;
          finalTone = candTone;
        }
      }

      if (includeActionAnalysis && finalColorBalance && finalBrightnessContrast) {
        let bestActionErr = scoreActionOnSamples(finalBrightnessContrast, finalColorBalance, 500);
        const bcCands = [finalBrightnessContrast];
        if (v170Bc) bcCands.push(v170Bc);
        const cbCands = [finalColorBalance];
        if (v170Model.nativeLayerPlan?.colorBalance?.midtones) {
          const v170Mid = v170Model.nativeLayerPlan.colorBalance.midtones;
          const blendedMid = finalColorBalance.midtones.map((v, ch) =>
            clamp(Math.round(v * 0.4 + clamp(v170Mid[ch], -12, 12) * 0.6), -12, 12)
          );
          cbCands.push({
            ...finalColorBalance,
            midtones: blendedMid,
            source: "v170-oklab-precision-zones",
          });
        }
        for (const bc of bcCands) {
          for (const cb of cbCands) {
            const err = scoreActionOnSamples(bc, cb, 500);
            if (err < bestActionErr) {
              bestActionErr = err;
              finalBrightnessContrast = bc;
              finalColorBalance = cb;
            }
          }
        }
        // Fast coordinate descent refinement on (brightness, contrast, midtones) for actionLayers
        let curB = finalBrightnessContrast.brightness;
        let curC = finalBrightnessContrast.contrast;
        let curM = finalColorBalance.midtones.slice();
        const mkBc = (b, c) => ({ ...finalBrightnessContrast, brightness: b, contrast: c });
        const mkCb = (m) => ({ ...finalColorBalance, midtones: m });
        for (const step of [4, 2, 1]) {
          let improved = true;
          let passes = 0;
          while (improved && passes < 3) {
            improved = false;
            passes++;
            for (const dir of [-step, step]) {
              const nb = clamp(curB + dir, -45, 45);
              if (nb !== curB) {
                const e = scoreActionOnSamples(mkBc(nb, curC), mkCb(curM), 450);
                if (e < bestActionErr) { bestActionErr = e; curB = nb; improved = true; }
              }
              const nc = clamp(curC + dir, -35, 35);
              if (nc !== curC) {
                const e = scoreActionOnSamples(mkBc(curB, nc), mkCb(curM), 450);
                if (e < bestActionErr) { bestActionErr = e; curC = nc; improved = true; }
              }
              for (let ch = 0; ch < 3; ch++) {
                const nmVal = clamp(curM[ch] + dir, -14, 14);
                if (nmVal !== curM[ch]) {
                  const nm = curM.slice(); nm[ch] = nmVal;
                  const e = scoreActionOnSamples(mkBc(curB, curC), mkCb(nm), 450);
                  if (e < bestActionErr) { bestActionErr = e; curM = nm; improved = true; }
                }
              }
            }
          }
        }
        finalBrightnessContrast = mkBc(curB, curC);
        finalColorBalance = { ...mkCb(curM), source: "v170-irls-action-refined" };
      }
    } else if (v170Model && !v170Model.enabled && v170Model.reason !== "insufficient-pairs" &&
               v170Model.summary && v170Model.summary.srcRmse < (v170Model.cfg?.gate_noop_rmse ?? 0.015)) {
      const identityKnots = [0, 64, 128, 192, 255];
      const idCurve = identityKnots.map((x) => ({ horizontal: x, vertical: x }));
      finalCurves = [idCurve, idCurve.map((p) => ({ ...p })), idCurve.map((p) => ({ ...p }))];
      finalTone = { ...tone, brightness: 0, contrast: 0, curve: idCurve };
      if (includeActionAnalysis) {
        finalColorBalance = { shadows: [0, 0, 0], midtones: [0, 0, 0], highlights: [0, 0, 0], source: "v170-noop" };
        if (finalBrightnessContrast) finalBrightnessContrast = { ...finalBrightnessContrast, brightness: 0, contrast: 0 };
      }
    }
  } catch (_) {
    // Fallback to v1.6.1 curves/tone/action safely.
  }

  if (options.fullFrame && !includeActionAnalysis) {
    const refined = refinePrecisionCurves(referencePixels, targetPixels, finalCurves, finalTone);
    if (refined) {
      finalCurves = refined.curves;
      finalTone = refined.tone;
    }
  }

  return {
    curves: finalCurves,
    colorBalance: finalColorBalance,
    models,
    tone: finalTone,
    brightnessContrast: finalBrightnessContrast,
    v170: v170Model,
    stableCount: stable.length,
    candidateCount: candidates.length,
    pixelCount,
    residual,
    confidence: combinedConfidence,
    globalConfidence: confidence,
    seam: {
      active: hasReliableEdge,
      edgeBand,
      stableCount: edgeStable.length,
      before: edgeBefore,
      residual: edgeResidual,
      weight: edgeWeight,
      confidence: edgeConfidence,
      recommendedOpacity
    },
    fullFrame: {
      active: Boolean(options.fullFrame),
      anchorCount: fullFrameAnchors ? fullFrameAnchors.samples.length : 0,
      anchorCells: fullFrameAnchors ? fullFrameAnchors.cellCount : 0,
      usedAnchors: Boolean(
        fullFrameAnchors && fullFrameAnchors.samples.length >= MIN_STABLE_SAMPLES
      )
    }
  };
}

module.exports = {
  analyzePair,
  blendModels,
  blendLevels,
  buildColorBalance,
  buildBrightnessContrast,
  buildCurve,
  buildToneCurve,
  buildToneAdjustment,
  clamp,
  fitLine,
  luminance,
  median,
  percentile,
  resampleSnapshotRegion,
  rgbCorrectionToColorBalance,
  selectFullFrameAnchors,
  summarizeZone,
  toPhotoshopBalanceLevels,
  robustFilterSamples
};
