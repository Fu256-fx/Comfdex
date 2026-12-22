// Read without a Photoshop 16 -> 8-bit conversion. Only the analysis copy is
// quantized; document depth, profiles, pixels, alpha and smart objects stay intact.
function analysisBytes(data, imageData) {
  const tag = Object.prototype.toString.call(data);
  const depth = tag === '[object Uint8Array]' ? 8 : tag === '[object Uint16Array]' ? 16 : null;
  if (!depth || (imageData.componentSize != null && imageData.componentSize !== depth)) {
    throw new Error('读图返回了不支持或不一致的像素位深；未转换 HDR 数据。');
  }
  const length = imageData.width * imageData.height * imageData.components;
  if (!Number.isSafeInteger(length) || length <= 0 || data.length !== length) {
    throw new Error('读图返回的像素数量与图像尺寸不一致。');
  }
  if (depth === 8) return data;
  const bytes = new Uint8Array(length);
  // getData(fullRange:false) uses Photoshop's 0..32768, including alpha.
  for (let i = 0; i < length; i++) {
    if (data[i] > 32768) throw new Error('16 位像素超出 Photoshop 0..32768 范围。');
    bytes[i] = Math.round(data[i] * 255 / 32768);
  }
  return bytes;
}

async function readAnalysisPixels(imaging, request, documentDepth, resolveProfile) {
  // Keep the pre-existing Photoshop HDR conversion for legacy modes. Deep
  // matching already rejects 32-bit documents before this read is reached.
  const hdr = Number(documentDepth) === 32 || /thirtytwo|32/i.test(String(documentDepth));
  const nativeRequest = { ...request };
  delete nativeRequest.componentSize;
  if (hdr) nativeRequest.componentSize = 8;
  let result, primary, method = 'imaging.getPixels';
  try {
    result = await imaging.getPixels(nativeRequest);
    method = 'PhotoshopImageData.getData';
    const raw = await result.imageData.getData({ chunky: true, fullRange: false });
    method = '分析缓冲区归一化';
    const data = analysisBytes(raw, result.imageData);
    const profile = resolveProfile ? await resolveProfile(result.imageData) : { colorProfile: result.imageData.colorProfile };
    const scale = 2 ** (result.level || 0), bounds = result.sourceBounds;
    return {
      data, width: result.imageData.width, height: result.imageData.height,
      components: result.imageData.components, bounds, cacheLevel: result.level ?? 0,
      ...profile,
      pixelBounds: bounds ? {
        left: bounds.left * scale, top: bounds.top * scale,
        width: (bounds.width ?? bounds.right - bounds.left) * scale,
        height: (bounds.height ?? bounds.bottom - bounds.top) * scale
      } : null
    };
  } catch (error) {
    primary = new Error(error?.message || String(error));
    for (const field of ['number', 'result', 'code']) if (error?.[field] != null) primary[field] = error[field];
    primary.cause = error;
    primary.pixelRead = { method, documentDepth, requestedDepth: hdr ? 8 : 'native',
      returnedDepth: result?.imageData?.componentSize,
      documentId: request.documentID, layerId: request.layerID ?? null };
    throw primary;
  } finally {
    // Never let cleanup replace the original read failure.
    try { result?.imageData?.dispose(); }
    catch (error) { if (!primary) throw error; }
  }
}

module.exports = { readAnalysisPixels };
