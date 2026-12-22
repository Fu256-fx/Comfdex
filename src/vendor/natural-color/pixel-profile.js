// Resolve omitted pixel metadata from Photoshop state, never from a default RGB guess.
async function resolvePixelProfile(imageData, request, doc, action, constants) {
  const tagged = typeof imageData.colorProfile === 'string' ? imageData.colorProfile.trim() : '';
  if (tagged) return { colorProfile: tagged, colorProfileSource: 'pixels' };
  const unresolved = { colorProfile: '', colorProfileSource: 'unresolved' };
  const hdr = Number(doc?.bitsPerChannel) === 32 || /thirtytwo|32/i.test(String(doc?.bitsPerChannel));
  if (!doc || hdr || !/rgb/i.test(String(doc.mode)) || request.colorSpace !== 'RGB' ||
      (imageData.colorSpace && imageData.colorSpace !== 'RGB')) return unresolved;
  // An explicit requested output profile takes precedence over the document.
  if (request.colorProfile) return { colorProfile: request.colorProfile, colorProfileSource: 'request' };
  try {
    const type = doc.colorProfileType;
    const none = (constants?.ColorProfileType?.NONE != null && type === constants.ColorProfileType.NONE) ||
      /^(none|colorprofile(?:type)?\.none)$/i.test(String(type));
    if (!none) {
      const name = doc.colorProfileName;
      if (typeof name === 'string' && name.trim() && name.trim().toLowerCase() !== 'none')
        return { colorProfile: name.trim(), colorProfileSource: 'document' };
      return unresolved;
    }
    // Photoshop displays untagged RGB using its current RGB working space.
    // Query it at sampling time so captured references retain that interpretation.
    const result = await action.batchPlay([{
      _obj: 'get', _target: [{ _property: 'colorSettings' },
        { _ref: 'application', _enum: 'ordinal', _value: 'targetEnum' }],
      _options: { dialogOptions: 'dontDisplay' }
    }], {});
    const name = result?.[0]?.colorSettings?.workingRGB;
    if (typeof name !== 'string' || !name.trim()) throw Error('工作 RGB 配置为空');
    return { colorProfile: name.trim(), colorProfileSource: 'workingRGB' };
  } catch (error) {
    return { ...unresolved, colorProfileError: `无法读取 Photoshop 的有效 RGB 配置：${error.message || error}。请检查颜色设置后重试。` };
  }
}
module.exports = { resolvePixelProfile };
