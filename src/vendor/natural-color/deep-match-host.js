// Caller owns executeAsModal and the history transaction. Never commits here.
function adjustmentType(layer) {
  if (layer.kind === 'mixer') {
    const channels = ['red', 'grain', 'blue'];
    return { _obj: 'channelMixer', monochromatic: false,
      presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
      ...Object.fromEntries(channels.map((name, i) => [name, {
        _obj: 'channelMatrix', ...Object.fromEntries([...channels, 'constant'].map((key, j) =>
          [key, { _unit: 'percentUnit', _value: Math.round(j === 3 ? layer.matrix[i][j] / 2.55 : layer.matrix[i][j] * 100) }]))
      }])) };
  }
  return { _obj: 'curves', presetKind: { _enum: 'presetKindType', _value: 'presetKindCustom' },
    adjustment: ['red', 'green', 'blue'].map((name, i) => ({ _obj: 'curvesAdjustment',
      channel: { _ref: 'channel', _enum: 'channel', _value: name },
      curve: layer.curves[i].map(p => ({ _obj: 'paint', ...p })) })) };
}

function maskStripe(mask, width, height, top, rows) {
  const data = new Uint8Array(width * rows), mw = mask.width, mh = mask.height;
  for (let y = 0; y < rows; y++) {
    const sy = Math.max(0, Math.min(mh - 1, ((top + y + 0.5) / height) * mh - 0.5));
    const y0 = Math.floor(sy), y1 = Math.min(mh - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.max(0, Math.min(mw - 1, ((x + 0.5) / width) * mw - 0.5));
      const x0 = Math.floor(sx), x1 = Math.min(mw - 1, x0 + 1), fx = sx - x0;
      data[y * width + x] = Math.round(
        (mask.data[y0 * mw + x0] * (1 - fx) + mask.data[y0 * mw + x1] * fx) * (1 - fy) +
        (mask.data[y1 * mw + x0] * (1 - fx) + mask.data[y1 * mw + x1] * fx) * fy);
    }
  }
  return data;
}

async function applyDeepMatch({ analysis, doc, target, anchor = target, family = '深度', bounds, opacity, marker, action, imaging, constants, ensureCurrent, onStep = () => {} }) {
  const corrections = [], preserveMaskIds = new Set();
  const layerRef = id => [{ _ref: 'layer', _id: id }, { _ref: 'document', _id: doc.id }];
  const play = async (command, step) => {
    onStep(step);
    ensureCurrent();
    const result = await action.batchPlay([{ ...command, _options: { dialogOptions: 'dontDisplay' } }], {});
    if (!result?.[0] || result[0]._obj === 'error') {
      const error = new Error('深度匹配：' + (result?.[0]?.message || 'Photoshop 未完成图层命令') +
        (typeof result?.[0]?.result === 'number' ? `（错误码 ${result[0].result}）` : ''));
      if (typeof result?.[0]?.result === 'number') error.number = result[0].result;
      throw error;
    }
    ensureCurrent();
    return result[0];
  };
  const width = Math.round(bounds.width), height = Math.round(bounds.height);
  if (analysis.layers.some(l => l.mask) && (!imaging.createImageDataFromBuffer || !imaging.putLayerMask)) throw new Error('当前 Photoshop 缺少深度匹配所需的蒙版写入能力。');
  let selected = anchor.id;
  for (const [index, layer] of analysis.layers.entries()) {
    const detail = `${index + 1}｜${layer.name}`;
    await play({ _obj: 'select', _target: layerRef(selected), makeVisible: false }, `选择剪贴基底 ${detail}`);
    await play({ _obj: 'make', _target: [{ _ref: 'adjustmentLayer' }], using: {
      _obj: 'adjustmentLayer', group: true,
      name: `吻君｜${family} ${String(index + 1).padStart(2, '0')}｜${layer.name} ${Math.round(opacity)}% ${marker}`,
      type: adjustmentType(layer)
    } }, `新建调整层 ${detail}`);
    const created = doc.activeLayers[0];
    if (!created || created.id === selected || created.id === target.id) throw new Error('深度匹配：无法确认新建调整层身份。');
    onStep(`设置调整层属性 ${detail}`);
    created.opacity = opacity;
    created.blendMode = layer.blendMode ? constants.BlendMode[layer.blendMode] : constants.BlendMode.NORMAL || 'normal';
    if (!created.blendMode) throw new Error('当前 Photoshop 缺少所需混合模式。');
    const descriptor = await play({ _obj: 'get', _target: layerRef(created.id) }, `读取调整层蒙版 ${detail}`);
    if (descriptor.hasUserMask) await play({ _obj: 'delete', _target: [
      { _ref: 'channel', _enum: 'channel', _value: 'mask' }, ...layerRef(created.id)
    ], apply: false }, `清除继承蒙版 ${detail}`);
    // Explicit masks prevent an existing user selection silently restricting the fit.
    await play({ _obj: 'make', new: { _class: 'channel' },
      at: { _ref: 'channel', _enum: 'channel', _value: 'mask' },
      using: { _enum: 'userMaskEnabled', _value: layer.mask ? 'hideAll' : 'revealAll' } }, `建立调整层蒙版 ${detail}`);
    if (layer.mask) {
      preserveMaskIds.add(created.id);
      // Stream at most about 1 MiB of JS mask pixels; no full-canvas JS allocation.
      const stripeRows = Math.max(1, Math.min(128, Math.floor(1048576 / width)));
      for (let top = 0; top < height; top += stripeRows) {
        ensureCurrent();
        const rows = Math.min(stripeRows, height - top);
        onStep(`准备局部蒙版 ${detail}`);
        const imageData = await imaging.createImageDataFromBuffer(maskStripe(layer.mask, width, height, top, rows), {
          width, height: rows, components: 1, colorSpace: 'Grayscale', colorProfile: 'Gray Gamma 2.2'
        });
        try {
          ensureCurrent();
          onStep(`写入局部蒙版 ${detail}`);
          await imaging.putLayerMask({ documentID: doc.id, layerID: created.id, kind: 'user', imageData,
            replace: false, targetBounds: { left: Math.round(bounds.left), top: Math.round(bounds.top) + top } });
        } finally { imageData.dispose(); }
        ensureCurrent();
      }
    }
    corrections.push(created); selected = created.id;
  }
  ensureCurrent();
  return { corrections, preserveMaskIds };
}
module.exports = { applyDeepMatch, adjustmentType, maskStripe };
