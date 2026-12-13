import { encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import { captureBounds, defaultImageInput, encodePng } from "../core/image-input";
import { normalizeNaturalColorSettings, referenceFromPixels } from "../core/natural-color";
import { planNaturalColor } from "../desktop/natural-color";
import type { Bounds } from "../types";
import type { CurvePoint } from "../vendor/natural-color/algorithm.js";
import { inspectDocument } from "./images";
import { curveDescriptor, readScaledPixels } from "./natural-color";

// AgentRunner validates tool arguments against agent-tools before dispatch.
type Args = Record<string, any>;
const historyName = "Comfdex · AI Agent";
const changed = () => new AppError("PS_DOCUMENT_CHANGED", "本轮文档已关闭或切换，请回到原文档后重试。");

async function play(ps: any, command: Args) {
  const [result] = await ps.action.batchPlay(
    [{ ...command, _options: { dialogOptions: "dontDisplay" } }], {},
  );
  if (!result || result._obj === "error")
    throw new AppError("PS_AGENT", result?.message || "Photoshop 操作未完成。");
  return result;
}

async function restoreSnapshot(ps: any, { documentId, snapshotName }: Args) {
  const app = ps.app;
  const doc = Array.from(app.documents as any[]).find(d => d.id === documentId);
  if (!doc) throw new AppError("PS_DOCUMENT_CHANGED", "此轮对应的 Photoshop 文档已关闭，无法回退。");
  const previous = app.activeDocument;
  if (previous?.id !== documentId) {
    try { app.activeDocument = doc; } catch { throw changed(); }
    if (app.activeDocument?.id !== documentId) throw changed();
  }
  try {
    await play(ps, { _obj: "select", _target: [{ _ref: "snapshotClass", _name: snapshotName }] });
    return { restored: true, documentId, snapshotName };
  } catch {
    if (previous && previous.id !== documentId) app.activeDocument = previous;
    throw new AppError("PS_SNAPSHOT", "找不到此轮的历史快照，可能已清除历史或重新打开文档。");
  }
}

function getLayer(doc: any, id?: number, name?: string) {
  let found: any;
  function visit(layers: any[]) {
    for (const layer of layers) {
      if (id !== undefined ? layer.id === id : layer.name === name) {
        if (found) throw new AppError("PS_LAYER", "有多个同名图层，请使用图层 ID。");
        found = layer;
      }
      if (id !== undefined && found) return;
      if (layer.layers?.length) visit(layer.layers);
      if (id !== undefined && found) return;
    }
  }
  visit(doc.layers);
  if (!found) throw new AppError("PS_LAYER", "找不到指定图层，请重新检查文档。");
  return found;
}

function select(ps: any, id: number) {
  return play(ps, { _obj: "select", _target: [{ _ref: "layer", _id: id }], makeVisible: false });
}

function bounds(value: any): Bounds {
  const x = Math.floor(value.left), y = Math.floor(value.top);
  return { x, y, width: Math.ceil(value.right) - x, height: Math.ceil(value.bottom) - y };
}

// Some Photoshop properties are unavailable for mixed styles and empty layers.
function read<T>(get: () => T): T | null {
  try { return get() ?? null; } catch { return null; }
}

function enumKey(values: Args | undefined, value: unknown) {
  const key = Object.keys(values ?? {}).find(k => values![k] === value);
  return (key ?? String(value)).split(".").pop()!.replace(/[\s_-]/g, "").toLowerCase();
}

function layerKind(ps: any, layer: any, descriptor?: Args) {
  switch (descriptor?.layerKind) {
    case 1: return "pixel";
    case 2: return "adjustment";
    case 3: return "text";
    case 4: case 9: case 10: case 11: return "shape";
    case 5: return "smartObject";
    case 7: return "group";
  }
  const kind = enumKey(ps.constants?.LayerKind, layer.kind);
  if (kind === "text" || kind === "textlayer") return "text";
  if (kind === "group" || layer.layers?.length) return "group";
  if (kind === "normal" || kind === "pixel") return "pixel";
  if (kind === "smartobject") return "smartObject";
  if (["shape", "solidfill", "patternfill", "gradientfill"].includes(kind)) return "shape";
  if (descriptor?.adjustment || ["adjustment", "curves", "levels", "brightnesscontrast",
    "colorbalance", "huesaturation", "vibrance", "photofilter"].includes(kind)) return "adjustment";
  return "other";
}

function textInfo(ps: any, doc: any, layer: any) {
  const item = layer.textItem;
  const style = read(() => item.characterStyle);
  const justification = read(() => item.paragraphStyle.justification);
  const points = (px: number) => Number.isFinite(px) ? px * 72 / (doc.resolution || 72) : null;
  return {
    contents: read(() => item.contents.slice(0, 20000)) ?? "",
    font: read(() => style.font),
    size: read(() => points(style.size)),
    colorHex: read(() => "#" + style.color.rgb.hexValue.replace(/^#/, "")),
    leading: read(() => (style.useAutoLeading ?? style.autoLeading) ? null : points(style.leading)),
    tracking: read(() => style.tracking),
    justification: justification == null ? null : enumKey(ps.constants?.Justification, justification),
  };
}

async function inspectScene(ps: any, doc: any) {
  const { sessionId, ...scene } = inspectDocument(doc, "");
  const nodes: { layer: any; info: Args }[] = [];
  let truncated = false;
  function walk(layers: any[]): Args[] {
    const list: Args[] = [];
    for (const layer of layers) {
      if (nodes.length >= 200) { truncated = true; break; }
      const info: Args = { id: layer.id, name: layer.name };
      nodes.push({ layer, info });
      list.push(info);
      if (layer.layers?.length) info.children = walk(layer.layers);
    }
    return list;
  }
  const layers = walk(doc.layers);
  // Read mask flags and Action Manager layer kinds in a single host round trip.
  const descriptors = nodes.length ? await ps.action.batchPlay(nodes.map(({info}) => ({
    _obj: "get", _target: [{ _ref: "layer", _id: info.id }],
  })), { continueOnError: true }) : [];
  nodes.forEach(({layer, info}, i) => {
    const d = descriptors[i] ?? {};
    const kind = layerKind(ps, layer, d);
    Object.assign(info, {
      kind, visible: layer.visible, opacity: layer.opacity,
      blendMode: enumKey(ps.constants?.BlendMode, layer.blendMode),
      bounds: read(() => bounds(layer.bounds)),
      grouped: !!(d.group ?? layer.isClippingMask ?? layer.grouped),
      hasMask: !!(d.hasUserMask || d.hasVectorMask || d.hasFilterMask),
    });
    if (kind === "group") info.children ??= [];
    if (kind === "text") info.text = textInfo(ps, doc, layer);
  });
  return {
    ...scene, name: doc.title ?? doc.name, layers,
    activeLayerBounds: read(() => bounds(doc.activeLayers[0].bounds)),
    depth: Number(String(doc.bitsPerChannel).replace(/^bitDepth/, "")) || 8,
    rgb: enumKey(ps.constants?.DocumentMode, doc.mode) === "rgb",
    ...(truncated ? { truncated: true } : {}),
  };
}

async function preview(ps: any, doc: any, a: Args) {
  const snapshot = inspectDocument(doc, "");
  if (a.selection && !snapshot.selection)
    throw new AppError("PS_SELECTION", "请先框选预览区域。");
  if (a.layerId) getLayer(doc, a.layerId);
  const area = captureBounds(snapshot, {
    ...defaultImageInput(), range: a.selection ? "selection" : "document",
  });
  const { width, height, pixels } = await readScaledPixels(ps, doc.id, area, 1024, a.layerId);
  const dataUrl = "data:image/png;base64," + encodeBase64(encodePng(pixels, width, height, 4));
  return { documentId: doc.id, width, height, dataUrl };
}

const channels: Record<string, string> = { Cmps: "composite", "Rd  ": "red", "Grn ": "green", "Bl  ": "blue" };
const custom = { _enum: "presetKindType", _value: "presetKindCustom" };

function adjustmentType(a: Args) {
  const preserveLuminosity = a.preserveLuminosity !== false;
  switch (a.kind) {
    case "curves":
      return {
        _obj: "curves", presetKind: custom,
        adjustment: a.curves.map(({channel, points}: {channel: string; points: CurvePoint[]}) =>
          curveDescriptor(channels[channel], points)),
      };
    case "colorBalance":
      return {
        _obj: "colorBalance", shadowLevels: a.shadows ?? [0,0,0],
        midtoneLevels: a.midtones ?? [0,0,0], highlightLevels: a.highlights ?? [0,0,0],
        preserveLuminosity,
      };
    case "hueSaturation":
      return {
        _obj: "hueSaturation", presetKind: custom, colorize: !!a.colorize,
        adjustment: [{ _obj: "hueSatAdjustmentV2", hue: a.hue ?? 0,
          saturation: a.saturation ?? 0, lightness: a.lightness ?? 0 }],
      };
    case "brightnessContrast":
      return { _obj: "brightnessEvent", brightness: a.brightness ?? 0,
        contrast: a.contrast ?? 0, useLegacy: false };
    case "levels": {
      const black = a.inputBlack ?? 0, white = a.inputWhite ?? 255;
      if (black >= white) throw new AppError("PS_LEVELS", "输入黑场必须小于白场。");
      return {
        _obj: "levels", presetKind: custom,
        adjustment: [{ _obj: "levelsAdjustment",
          channel: { _ref: "channel", _enum: "channel", _value: "composite" },
          input: [black, white], gamma: a.gamma ?? 1, output: [a.outputBlack ?? 0, a.outputWhite ?? 255] }],
      };
    }
    case "vibrance":
      return { _obj: "vibrance", vibrance: a.vibrance ?? 0, saturation: a.saturation ?? 0 };
    case "photoFilter":
    case "solidColor": {
      const rgb = parseInt(a.colorHex.replace(/^#/, ""), 16);
      // Photoshop's RGBColor ActionJSON spells the green component "grain".
      const color = { _obj: "RGBColor", red: rgb >> 16, grain: (rgb >> 8) & 255, blue: rgb & 255 };
      return a.kind === "solidColor" ? { _obj: "solidColorLayer", color }
        : { _obj: "photoFilter", color, density: a.density ?? 25, preserveLuminosity };
    }
    default: throw new AppError("PS_ADJUST", "未知的调整层类型。");
  }
}

async function appearance(ps: any, layer: any, a: Args) {
  if (a.visible !== undefined) layer.visible = a.visible;
  if (a.opacity !== undefined) layer.opacity = a.opacity;
  if (a.blendMode) {
    const key = a.blendMode.toUpperCase().replace(/[\s_-]/g, "");
    const modes = ps.constants.BlendMode;
    const mode = modes[key === "COLORBLEND" ? "COLOR" : key];
    if (mode === undefined) throw new AppError("PS_BLEND", "不支持该混合模式。");
    layer.blendMode = mode;
  }
  if (a.clipToLayer !== undefined) {
    const _target = [{ _ref: "layer", _id: layer.id }];
    const current = await play(ps, { _obj: "get", _target });
    const grouped = current.group ?? layer.isClippingMask ?? layer.grouped;
    if (!!grouped !== a.clipToLayer)
      await play(ps, { _obj: a.clipToLayer ? "groupEvent" : "ungroup", _target });
  }
}

async function addAdjustment(ps: any, doc: any, a: Args) {
  const target = a.targetLayerId ? getLayer(doc, a.targetLayerId) : doc.activeLayers[0];
  if (!target) throw new AppError("PS_LAYER", "请先选择目标图层。");
  const cls = a.kind === "solidColor" ? "contentLayer" : "adjustmentLayer";
  const type = adjustmentType(a);
  await select(ps, target.id);
  await play(ps, {
    _obj: "make", _target: [{ _ref: cls }],
    using: { _obj: cls, name: a.name || "Comfdex · " + a.kind, type,
      ...(a.clipToLayer !== undefined && { group: a.clipToLayer }) },
  });
  const layer = doc.activeLayers[0];
  if (!layer || layer.id === target.id) throw new AppError("PS_ADJUST", "未能创建调整图层。");
  // Some Photoshop versions create the layer but ignore custom values on make.
  if (cls === "adjustmentLayer")
    await play(ps, { _obj: "set", _target: [{ _ref: cls, _id: layer.id }], to: type });
  if (layer.parent?.id !== target.parent?.id || layerKind(ps, target) === "group")
    await layer.move(target, ps.constants.ElementPlacement.PLACEBEFORE);
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name };
}

async function matchColor(ps: any, doc: any, a: Args) {
  const source = inspectDocument(doc, "");
  const targetLayerId = a.targetLayerId ?? source.layerIds[0];
  if (!targetLayerId) throw new AppError("PS_LAYER", "请先选择追色目标图层。");
  if (targetLayerId === a.referenceLayerId)
    throw new AppError("PS_LAYER", "目标层和参考层不能相同。");
  const layer = getLayer(doc, targetLayerId);
  if (a.referenceLayerId) getLayer(doc, a.referenceLayerId);
  const area = { x: 0, y: 0, width: source.width, height: source.height };
  const target = await readScaledPixels(ps, doc.id, area, 1024, targetLayerId);
  const hide = !a.referenceLayerId && layer.visible;
  let reference;
  try {
    if (hide) layer.visible = false;
    reference = await readScaledPixels(ps, doc.id, area, 1024, a.referenceLayerId);
  } finally {
    if (hide) layer.visible = true;
  }
  const { adjustments, reason } = planNaturalColor({
    naturalColor: true, naturalColorSettings: normalizeNaturalColorSettings(a),
  }, target, referenceFromPixels(reference), area, source);
  if (!adjustments.length) return { layerIds: [], reason };
  const layerIds: number[] = [];
  for (const plan of adjustments) {
    const params = plan.kind === "balance" ? { kind: "colorBalance", midtones: plan.levels }
      : plan.kind === "brightness" ? { kind: "brightnessContrast", brightness: plan.brightness, contrast: plan.contrast }
      : { kind: "curves", curves: plan.adjustments };
    const { layerId } = await addAdjustment(ps, doc, {
      ...params, name: "Comfdex · 追色 · " + plan.name,
      targetLayerId: layerIds[layerIds.length - 1] ?? targetLayerId,
      clipToLayer: true, opacity: plan.opacity, blendMode: plan.blend === "color" ? "color" : "luminosity",
    });
    layerIds.push(layerId);
  }
  return { targetLayerId, layerIds };
}

async function moveText(ps: any, doc: any, layer: any, a: Args) {
  // Use the type baseline, not the bounding box of the visible glyphs.
  const item = layer.textItem;
  const position = read(() => item.position);
  if (Number.isFinite(position?.x) && Number.isFinite(position?.y)) {
    item.position = { x: a.x ?? position.x, y: a.y ?? position.y };
    return;
  }
  const result = await play(ps, { _obj: "get",
    _target: [{ _property: "textKey" }, { _ref: "layer", _id: layer.id }] });
  const point = result.textKey?.textClickPoint;
  const x = point?.horizontal?._value * doc.width / 100;
  const y = point?.vertical?._value * doc.height / 100;
  if (!Number.isFinite(x) || !Number.isFinite(y))
    throw new AppError("PS_TEXT", "无法读取文字基线位置。");
  await layer.translate((a.x ?? x) - x, (a.y ?? y) - y);
}

async function editText(ps: any, doc: any, a: Args) {
  const contents = a.contents?.replace(/\r?\n/g, "\r");
  const layer = a.create
    ? await doc.createTextLayer(contents === undefined ? {} : { contents })
    : getLayer(doc, a.layerId, a.layerName);
  if (layerKind(ps, layer) !== "text")
    throw new AppError("PS_TEXT", "目标不是可编辑的文字图层。");
  await select(ps, layer.id);
  const item = layer.textItem;
  if (!a.create && contents !== undefined) item.contents = contents;
  const style = item.characterStyle;
  const pixelsPerPoint = (doc.resolution || 72) / 72;
  if (a.font) style.font = a.font;
  if (a.size !== undefined) style.size = a.size * pixelsPerPoint;
  if (a.colorHex) {
    const color = new ps.app.SolidColor();
    color.rgb.hexValue = a.colorHex.replace(/^#/, "");
    style.color = color;
  }
  if (a.leading !== undefined) {
    if ("autoLeading" in style) style.autoLeading = false;
    else if ("useAutoLeading" in style) style.useAutoLeading = false;
    style.leading = a.leading * pixelsPerPoint;
  }
  if (a.tracking !== undefined) style.tracking = a.tracking;
  if (a.justification) item.paragraphStyle.justification = ps.constants.Justification[a.justification.toUpperCase()];
  if (a.x !== undefined || a.y !== undefined) await moveText(ps, doc, layer, a);
  if (a.create && a.layerName) layer.name = a.layerName;
  return { layerId: layer.id, name: layer.name, text: textInfo(ps, doc, layer) };
}

function alignment(doc: any, b: Bounds, a: Args) {
  const r = a.referenceLayerId ? bounds(getLayer(doc, a.referenceLayerId).bounds)
    : { x: 0, y: 0, width: Number(doc.width), height: Number(doc.height) };
  switch (a.align) {
    case "left": return { x: r.x, y: b.y };
    case "right": return { x: r.x + r.width - b.width, y: b.y };
    case "centerX": return { x: r.x + (r.width - b.width) / 2, y: b.y };
    case "top": return { x: b.x, y: r.y };
    case "bottom": return { x: b.x, y: r.y + r.height - b.height };
    case "centerY": return { x: b.x, y: r.y + (r.height - b.height) / 2 };
    default: throw new AppError("PS_LAYER", "请选择有效的对齐方式。");
  }
}

async function manageLayer(ps: any, doc: any, a: Args) {
  const { action } = a;
  let layer = action === "createGroup" ? await doc.createLayerGroup() : getLayer(doc, a.layerId, a.layerName);
  const id = layer.id;
  await select(ps, id);
  if (action === "delete") {
    await layer.delete();
    return { deleted: true, layerId: id };
  }
  if (action === "duplicate") {
    layer = await layer.duplicate();
    await select(ps, layer.id);
  }
  if (a.name !== undefined) layer.name = a.name;
  if (action === "translate") await layer.translate(a.dx, a.dy);
  if (action === "scale") await layer.scale(a.percentX, a.percentY, ps.constants.AnchorPosition.MIDDLECENTER);
  if (action === "moveTo" || action === "align") {
    const b = bounds(layer.bounds);
    const { x, y } = action === "align" ? alignment(doc, b, a) : a;
    await layer.translate(x - b.x, y - b.y);
  }
  if (action === "reorder") {
    const siblings = layer.parent?.layers ?? doc.layers;
    const target = a.reorder === "front" ? siblings[0] :
      a.reorder === "back" ? siblings[siblings.length - 1] : getLayer(doc, a.targetLayerId);
    const before = a.reorder === "front" || a.reorder === "above" ||
      (a.reorder === "back" && target.isBackgroundLayer);
    const placement = ps.constants.ElementPlacement;
    if (target.id !== id) await layer.move(target, before ? placement.PLACEBEFORE : placement.PLACEAFTER);
  }
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name, action };
}

export async function uxpAgentAction(
  photoshop: any, action: string, args: Record<string, unknown> = {}, expectedDocId?: number,
) {
  return photoshop.core.executeAsModal(async (context: any) => {
    // History commands operate on the current history state itself. Suspending
    // history around snapshot selection would invalidate the state being restored.
    if (action === "snapshot_restore") {
      if (expectedDocId !== undefined && args.documentId !== expectedDocId) throw changed();
      return restoreSnapshot(photoshop, args);
    }
    const app = photoshop.app;
    const doc = app.documents.length ? app.activeDocument : null;
    if (expectedDocId !== undefined && doc?.id !== expectedDocId) throw changed();
    if (!doc) {
      if (action === "snapshot_create") return null;
      throw new AppError("PS_DOCUMENT", "请先打开 Photoshop 文档。");
    }
    if (action === "snapshot_create") {
      const { snapshotName } = args;
      await play(photoshop, {
        _obj: "make", _target: [{ _ref: "snapshotClass" }],
        from: { _ref: "historyState", _property: "currentHistoryState" }, name: snapshotName,
      });
      return { documentId: doc.id, documentName: doc.title ?? doc.name, snapshotName };
    }
    if (action === "scene_inspect") return inspectScene(photoshop, doc);
    if (action === "capture_preview") return preview(photoshop, doc, args);
    const mutate = action === "add_adjustment_layer" ? addAdjustment :
      action === "match_color" ? matchColor :
      action === "edit_text_layer" ? editText :
      action === "manage_layer" ? manageLayer : null;
    if (!mutate) throw new AppError("PS_BRIDGE", "未知的 Agent 操作。");
    const { hostControl } = context;
    const history = await hostControl.suspendHistory({ documentID: doc.id, name: historyName });
    try {
      const result = await mutate(photoshop, doc, args);
      if (context.isCancelled) throw new AppError("PS_CANCELLED", "Photoshop 操作已取消。");
      await hostControl.resumeHistory(history, true);
      return result;
    } catch (error) {
      try { await hostControl.resumeHistory(history, false); }
      catch { throw new AppError("PS_ROLLBACK", "本次操作未能撤销，请检查图层或回退到本轮基线。"); }
      throw error;
    }
  }, { commandName: historyName });
}
