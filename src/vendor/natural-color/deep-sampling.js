"use strict";

const { resampleSnapshotRegion } = require("./algorithm.js");

// getPixels reports the actual rectangle in coordinates of the cache level.
// pixel-read has already converted it to document coordinates exactly once.
function describeBounds(b) {
  if (!b) return "未返回范围";
  return "(" + b.left + ", " + b.top + ") " + b.width + " × " + b.height;
}

function describeDeepReads(request, target, reference, frozen) {
  const describe = s => describeBounds(s.pixelBounds) + " · L" + (s.cacheLevel ?? 0);
  return "请求区域 " + describeBounds(request) + "\n回图实读 " + describe(target) +
    "\n" + (frozen ? "冻结底图" : "参考图层") + "实读 " + describe(reference);
}

function readRect(sample, requested, name) {
  const b = sample.pixelBounds;
  const level = sample.cacheLevel ?? 0;
  if (!b || ![b.left, b.top, b.width, b.height].every(Number.isFinite) ||
      b.width <= 0 || b.height <= 0 || !Number.isInteger(level) || level < 0 ||
      ![sample.width, sample.height].every(n => Number.isSafeInteger(n) && n > 0) ||
      ![3,4].includes(sample.components) || sample.data?.length !== sample.width * sample.height * sample.components) {
    throw new Error("深度匹配：" + name + "的像素范围或采样数据无效，请重新准备。");
  }
  const right = b.left + b.width, bottom = b.top + b.height;
  // At most one quantization cell per edge. Never allow a shifted image to
  // masquerade as a crop, or a cache cell to stand in for an entire dimension.
  const cell = 2 ** level;
  if (cell > Math.min(requested.width, requested.height) ||
      requested.left - b.left >= cell || requested.top - b.top >= cell ||
      right - (requested.left + requested.width) >= cell ||
      bottom - (requested.top + requested.height) >= cell) {
    throw new Error("深度匹配：" + name + "实读范围超出请求区域，请等回图定位完成后重新准备。");
  }
  return { ...b, right, bottom, cell };
}

function alignDeepReads(request, target, reference, frozen) {
  const expected = frozen ? { left:0, top:0, width:reference.documentWidth, height:reference.documentHeight } : request;
  const t = readRect(target, request, "回图");
  const r = readRect(reference, expected, frozen ? "冻结底图" : "参考图层");
  const left = Math.max(request.left, t.left), top = Math.max(request.top, t.top);
  const right = Math.min(request.left + request.width, t.right);
  const bottom = Math.min(request.top + request.height, t.bottom);
  if (right <= left || bottom <= top) throw new Error("深度匹配：回图实读范围与请求区域没有交集。");
  // A global clipping adjustment would affect uncovered target pixels too.
  // Do not infer their color from a small patch or extrapolate a missing border.
  if (r.left-left >= r.cell || r.top-top >= r.cell || right-r.right >= r.cell || bottom-r.bottom >= r.cell) {
    throw new Error("深度匹配：" + (frozen ? "冻结底图" : "参考图层") +
      "未覆盖回图的有效分析区域。请显示覆盖该区域的底图，选中回图后重新准备。");
  }
  const bounds = { left:Math.ceil(Math.max(left,r.left)), top:Math.ceil(Math.max(top,r.top)),
    right:Math.floor(Math.min(right,r.right)), bottom:Math.floor(Math.min(bottom,r.bottom)) };
  bounds.width = bounds.right - bounds.left;
  bounds.height = bounds.bottom - bounds.top;
  if (bounds.width < 32 || bounds.height < 32) {
    throw new Error("深度匹配：实际重叠区域小于 32 × 32 像素，请检查回图位置和选区。");
  }
  const width = Math.min(bounds.width, Math.round(target.width * bounds.width / t.width));
  const height = Math.min(bounds.height, Math.round(target.height * bounds.height / t.height));
  if (width < 16 || height < 16) throw new Error("深度匹配：裁边后有效采样尺寸不足。");
  function map(sample, source) {
    if (source.left === bounds.left && source.top === bounds.top && source.width === bounds.width &&
        source.height === bounds.height && sample.width === width && sample.height === height) return sample;
    const pixels = resampleSnapshotRegion(sample, bounds, width, height, source);
    return { ...pixels, colorProfile:sample.colorProfile, pixelBounds:bounds };
  }
  return { bounds, target:map(target,t), reference:map(reference,r) };
}
module.exports = { describeBounds, describeDeepReads, alignDeepReads };
