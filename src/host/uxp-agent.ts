import { encodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import { captureBounds, defaultImageInput, encodePng } from "../core/image-input";
import { normalizeNaturalColorSettings, referenceFromPixels } from "../core/natural-color";
import { planNaturalColor } from "../desktop/natural-color";
import type { Bounds } from "../types";
import type { CurvePoint } from "../vendor/natural-color/algorithm.js";
import { documentCommand, posterActions, shapeCommand, validateImagePath, validateTool } from "./agent-tools";
import { planTurnGroup, type TurnLayer } from "./turn-layers";
import { inspectDocument } from "./images";
import { curveDescriptor, readScaledPixels } from "./natural-color";

// AgentRunner validates tool arguments against agent-tools before dispatch.
type Args = Record<string, any>;
const historyName = "Comfdex · AI Agent";
const changed = () => new AppError("PS_DOCUMENT_CHANGED", "本轮文档已关闭或切换，请回到原文档后重试。");

async function playCommands(ps: any, commands: Args[]) {
  const results: Args[] = await ps.action.batchPlay(
    commands.map(command => ({ ...command, _options: { dialogOptions: "silent" } })),
    { modalBehavior: "execute", continueOnError: false },
  );
  for (let i = 0; i < commands.length; i++) {
    const result = results[i];
    if (!result || result._obj === "error")
      throw new AppError("PS_AGENT", result?.message || "Photoshop 操作未完成 · " + commands[i]._obj);
  }
  return results;
}

async function play(ps: any, command: Args) {
  return (await playCommands(ps, [command]))[0];
}

// Converting Background can change its ID. Always reacquire the active layer.
async function ensureUnlockedLayer(ps: any, doc: any, layer: any) {
  if (!layer) throw new AppError("PS_LAYER", "请先选择目标图层。");
  if (!layer.isBackgroundLayer) return layer;
  await select(ps, layer.id);
  await play(ps, {
    _obj: "set", _target: [{ _ref: "layer", _property: "background" }],
    to: { _obj: "layer", name: layer.name },
  });
  return doc.activeLayers[0];
}

function rgbColor(hex: string) {
  const rgb = parseInt(hex.replace(/^#/, ""), 16);
  // Photoshop's RGBColor ActionJSON spells the green component "grain".
  return { _obj: "RGBColor", red: rgb >> 16, grain: (rgb >> 8) & 255, blue: rgb & 255 };
}

async function restoreSnapshot(ps: any, { documentId, snapshotName }: Args) {
  const app = ps.app;
  const doc = Array.from(app.documents as any[]).find((d) => d.id === documentId);
  if (!doc) throw new AppError("PS_DOCUMENT_CHANGED", "此轮对应的 Photoshop 文档已关闭，无法回退。");
  const previous = app.activeDocument;
  if (previous?.id !== documentId) {
    try {
      app.activeDocument = doc;
    } catch {
      throw changed();
    }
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
  const x = Math.floor(value.left),
    y = Math.floor(value.top);
  return { x, y, width: Math.ceil(value.right) - x, height: Math.ceil(value.bottom) - y };
}

// Some Photoshop properties are unavailable for mixed styles and empty layers.
function read<T>(get: () => T): T | null {
  try {
    return get() ?? null;
  } catch {
    return null;
  }
}

function enumKey(values: Args | undefined, value: unknown) {
  const key = Object.keys(values ?? {}).find((k) => values![k] === value);
  return (key ?? String(value)).split(".").pop()!.replace(/[\s_-]/g, "").toLowerCase();
}

function layerKind(ps: any, layer: any, descriptor?: Args) {
  switch (descriptor?.layerKind) {
    case 1:
      return "pixel";
    case 2:
      return "adjustment";
    case 3:
      return "text";
    case 4:
    case 9:
    case 10:
    case 11:
      return "shape";
    case 5:
      return "smartObject";
    case 7:
      return "group";
  }
  const kind = enumKey(ps.constants?.LayerKind, layer.kind);
  if (kind === "text" || kind === "textlayer") return "text";
  if (kind === "group" || kind === "layerset" || layer.layers?.length) return "group";
  if (kind === "normal" || kind === "pixel") return "pixel";
  if (kind === "smartobject") return "smartObject";
  if (["shape", "solidfill", "patternfill", "gradientfill"].includes(kind)) return "shape";
  if (
    descriptor?.adjustment ||
    [
      "adjustment",
      "curves",
      "levels",
      "brightnesscontrast",
      "colorbalance",
      "huesaturation",
      "vibrance",
      "photofilter",
    ].includes(kind)
  )
    return "adjustment";
  return "other";
}

function textInfo(ps: any, doc: any, layer: any) {
  const item = layer.textItem;
  const style = read(() => item.characterStyle);
  const justification = read(() => item.paragraphStyle.justification);
  const points = (px: number) => (Number.isFinite(px) ? (px * 72) / (doc.resolution || 72) : null);
  return {
    contents: read(() => item.contents.slice(0, 20000)) ?? "",
    font: read(() => style.font),
    size: read(() => points(style.size)),
    colorHex: read(() => "#" + style.color.rgb.hexValue.replace(/^#/, "")),
    leading: read(() => ((style.useAutoLeading ?? style.autoLeading) ? null : points(style.leading))),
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
      if (nodes.length >= 200) {
        truncated = true;
        break;
      }
      const info: Args = { id: layer.id, name: layer.name };
      nodes.push({ layer, info });
      list.push(info);
      if (layer.layers?.length) info.children = walk(layer.layers);
    }
    return list;
  }
  const layers = walk(doc.layers);
  // Read mask flags and Action Manager layer kinds in a single host round trip.
  const descriptors = nodes.length
    ? await ps.action.batchPlay(
        nodes.map(({ info }) => ({
          _obj: "get",
          _target: [{ _ref: "layer", _id: info.id }],
          _options: { dialogOptions: "silent" },
        })),
        { continueOnError: true },
      )
    : [];
  nodes.forEach(({ layer, info }, i) => {
    const d = descriptors[i] ?? {};
    const kind = layerKind(ps, layer, d);
    Object.assign(info, {
      kind,
      visible: layer.visible,
      opacity: layer.opacity,
      blendMode: enumKey(ps.constants?.BlendMode, layer.blendMode),
      bounds: read(() => bounds(layer.bounds)),
      grouped: !!(d.group ?? layer.isClippingMask ?? layer.grouped),
      hasMask: !!(d.hasUserMask || d.hasVectorMask || d.hasFilterMask),
    });
    if (kind === "group") info.children ??= [];
    if (kind === "text") info.text = textInfo(ps, doc, layer);
  });
  return {
    ...scene,
    name: doc.title ?? doc.name,
    layers,
    activeLayerBounds: read(() => bounds(doc.activeLayers[0].bounds)),
    depth: Number(String(doc.bitsPerChannel).replace(/^bitDepth/, "")) || 8,
    rgb: enumKey(ps.constants?.DocumentMode, doc.mode) === "rgb",
    ...(truncated ? { truncated: true } : {}),
  };
}

async function preview(ps: any, doc: any, a: Args) {
  const snapshot = inspectDocument(doc, "");
  if (a.selection && !snapshot.selection) throw new AppError("PS_SELECTION", "请先框选预览区域。");
  if (a.layerId) getLayer(doc, a.layerId);
  const area = captureBounds(snapshot, {
    ...defaultImageInput(),
    range: a.selection ? "selection" : "document",
  });
  const { width, height, pixels } = await readScaledPixels(ps, doc.id, area, 1024, a.layerId);
  const dataUrl = "data:image/png;base64," + encodeBase64(encodePng(pixels, width, height, 4));
  return { documentId: doc.id, width, height, dataUrl };
}

const channels: Record<string, string> = {
  Cmps: "composite",
  "Rd  ": "red",
  "Grn ": "green",
  "Bl  ": "blue",
};
const custom = { _enum: "presetKindType", _value: "presetKindCustom" };

function adjustmentType(a: Args) {
  const preserveLuminosity = a.preserveLuminosity !== false;
  switch (a.kind) {
    case "curves":
      return {
        _obj: "curves",
        presetKind: custom,
        adjustment: a.curves.map(({ channel, points }: { channel: string; points: CurvePoint[] }) =>
          curveDescriptor(channels[channel], points),
        ),
      };
    case "colorBalance":
      return {
        _obj: "colorBalance",
        shadowLevels: a.shadows ?? [0, 0, 0],
        midtoneLevels: a.midtones ?? [0, 0, 0],
        highlightLevels: a.highlights ?? [0, 0, 0],
        preserveLuminosity,
      };
    case "hueSaturation":
      return {
        _obj: "hueSaturation",
        presetKind: custom,
        colorize: !!a.colorize,
        adjustment: [
          {
            _obj: "hueSatAdjustmentV2",
            hue: a.hue ?? 0,
            saturation: a.saturation ?? 0,
            lightness: a.lightness ?? 0,
          },
        ],
      };
    case "brightnessContrast":
      return {
        _obj: "brightnessEvent",
        brightness: a.brightness ?? 0,
        contrast: a.contrast ?? 0,
        useLegacy: false,
      };
    case "levels": {
      const black = a.inputBlack ?? 0,
        white = a.inputWhite ?? 255;
      if (black >= white) throw new AppError("PS_LEVELS", "输入黑场必须小于白场。");
      return {
        _obj: "levels",
        presetKind: custom,
        adjustment: [
          {
            _obj: "levelsAdjustment",
            channel: { _ref: "channel", _enum: "channel", _value: "composite" },
            input: [black, white],
            gamma: a.gamma ?? 1,
            output: [a.outputBlack ?? 0, a.outputWhite ?? 255],
          },
        ],
      };
    }
    case "vibrance":
      return { _obj: "vibrance", vibrance: a.vibrance ?? 0, saturation: a.saturation ?? 0 };
    case "photoFilter":
    case "solidColor": {
      const color = rgbColor(a.colorHex);
      return a.kind === "solidColor"
        ? { _obj: "solidColorLayer", color }
        : { _obj: "photoFilter", color, density: a.density ?? 25, preserveLuminosity };
    }
    default:
      throw new AppError("PS_ADJUST", "未知的调整层类型。");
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
  let target = a.targetLayerId ? getLayer(doc, a.targetLayerId) : doc.activeLayers[0];
  if (!target) throw new AppError("PS_LAYER", "请先选择目标图层。");
  const cls = a.kind === "solidColor" ? "contentLayer" : "adjustmentLayer";
  const type = adjustmentType(a);
  const background = target.isBackgroundLayer;
  if (a.clipToLayer) target = await ensureUnlockedLayer(ps, doc, target);
  await select(ps, target.id);
  await play(ps, {
    _obj: "make",
    _target: [{ _ref: cls }],
    using: {
      _obj: cls,
      name: a.name || "Comfdex · " + a.kind,
      type,
      ...(!background && a.clipToLayer !== undefined && { group: a.clipToLayer }),
    },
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

async function editAdjustment(ps: any, doc: any, a: Args) {
  const layer = getLayer(doc, a.layerId, a.layerName);
  const cls = a.kind === "solidColor" ? "contentLayer" : "adjustmentLayer";
  const type = adjustmentType(a);
  await select(ps, layer.id);
  await play(ps, { _obj: "set", _target: [{ _ref: cls, _id: layer.id }], to: type });
  if (a.name !== undefined) layer.name = a.name;
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name, kind: a.kind, edited: true };
}

async function stampVisibleLayer(ps: any, doc: any, name: string) {
  function hasVisible(layers: any[]): boolean {
    return Array.from(layers).some(layer => layer.visible !== false &&
      (layer.layers?.length ? hasVisible(layer.layers) : layer.visible === true));
  }
  if (!hasVisible(doc.layers)) throw new AppError("PS_LAYER", "没有可盖印的可见图层。");
  const top = doc.layers[0];
  if (top) await select(ps, top.id);
  await play(ps, { _obj: "make", _target: [{ _ref: "layer" }], using: { _obj: "layer", name } });
  await play(ps, { _obj: "mergeVisible", duplicate: true });
  const stamped = doc.activeLayers[0];
  if (!stamped) throw new AppError("PS_LAYER", "未能盖印可见图层。");
  if (name) stamped.name = name;
  return stamped;
}

async function prepareFilterTarget(ps: any, doc: any, a: Args, defaultName: string) {
  let layer = a.stampVisible
    ? await stampVisibleLayer(ps, doc, a.name || defaultName)
    : a.layerId !== undefined || a.layerName !== undefined
      ? getLayer(doc, a.layerId, a.layerName)
      : doc.activeLayers[0];
  if (!layer) throw new AppError("PS_LAYER", "请先选择目标图层。");
  if (a.clipToLayer) layer = await ensureUnlockedLayer(ps, doc, layer);
  await select(ps, layer.id);
  const smart = a.asSmartFilter !== false;
  if (smart && layerKind(ps, layer) !== "smartObject") {
    await play(ps, {
      _obj: "newPlacedLayer",
      _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
    });
    layer = doc.activeLayers[0] ?? layer;
  }
  if (!a.stampVisible && a.name !== undefined) layer.name = a.name;
  return { layer, smart };
}

const ACR_INT_MAP: Array<[string, string]> = [
  ["temperature", "$Temp"],
  ["tint", "$Tint"],
  ["contrast", "$Cr12"],
  ["highlights", "$Hi12"],
  ["shadows", "$Sh12"],
  ["whites", "$Wh12"],
  ["blacks", "$Bk12"],
  ["texture", "$CrTx"],
  ["clarity", "$Cl12"],
  ["dehaze", "$Dhze"],
  ["vibrance", "$Vibr"],
  ["saturation", "$Strt"],
  ["shadowHue", "$STSH"],
  ["shadowSaturation", "$STSS"],
  ["highlightHue", "$STHH"],
  ["highlightSaturation", "$STHS"],
  ["colorBalance", "$STBA"],
  ["sharpening", "$Shrp"],
  ["luminanceNoiseReduction", "$LNR "],
  ["colorNoiseReduction", "$CNR "],
  ["grainAmount", "$Grna"],
  ["grainSize", "$Grns"],
  ["grainRoughness", "$Grnf"],
  ["vignetteAmount", "$PCVA"],
];

const HSL_CHANNELS: Array<[string, string]> = [
  ["red", "R"],
  ["orange", "O"],
  ["yellow", "Y"],
  ["green", "G"],
  ["aqua", "A"],
  ["blue", "B"],
  ["purple", "P"],
  ["magenta", "M"],
];

async function cameraRaw(ps: any, doc: any, a: Args) {
  const { layer, smart } = await prepareFilterTarget(ps, doc, a, "Comfdex · Camera Raw");
  const desc: Args = {
    _obj: "Adobe Camera Raw Filter",
    $CMod: "Filter",
    $Sett: { _enum: "$Sett", _value: "$Cst " },
  };
  const applied: string[] = [];
  if (a.temperature !== undefined || a.tint !== undefined) {
    desc.$WBal = { _enum: "$WBal", _value: "$Cst " };
  }
  if (a.exposure !== undefined) {
    desc.$Ex12 = Number(a.exposure);
    applied.push("exposure");
  }
  for (const [key, charKey] of ACR_INT_MAP) {
    if (a[key] !== undefined) {
      desc[charKey] = Math.round(Number(a[key]));
      applied.push(key);
    }
  }
  for (const [group, prefix] of [
    ["hslHue", "$HA_"],
    ["hslSaturation", "$SA_"],
    ["hslLuminance", "$LA_"],
  ] as const) {
    const obj = a[group];
    if (!obj || typeof obj !== "object") continue;
    for (const [color, suffix] of HSL_CHANNELS) {
      if (obj[color] !== undefined) {
        desc[prefix + suffix] = Math.round(Number(obj[color]));
        applied.push(`${group}.${color}`);
      }
    }
  }
  if (!applied.length) throw new AppError("PS_ACR", "请至少指定一项 Camera Raw 调整参数。");
  await play(ps, desc);
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name, smartFilter: smart, applied };
}

async function applyFilter(ps: any, doc: any, a: Args) {
  const { layer, smart } = await prepareFilterTarget(ps, doc, a, "Comfdex · " + a.kind);
  let cmd: Args;
  switch (a.kind) {
    case "gaussianBlur":
      cmd = { _obj: "gaussianBlur", radius: { _unit: "pixelsUnit", _value: a.radius ?? 5 } };
      break;
    case "motionBlur":
      cmd = {
        _obj: "motionBlur",
        angle: a.angle ?? 0,
        distance: { _unit: "pixelsUnit", _value: a.distance ?? 20 },
      };
      break;
    case "surfaceBlur":
      cmd = {
        _obj: "surfaceBlur",
        radius: { _unit: "pixelsUnit", _value: a.radius ?? 8 },
        threshold: a.threshold ?? 15,
      };
      break;
    case "highPass":
      cmd = { _obj: "highPass", radius: { _unit: "pixelsUnit", _value: a.radius ?? 2.5 } };
      break;
    case "unsharpMask":
      cmd = {
        _obj: "unsharpMask",
        amount: { _unit: "percentUnit", _value: a.amount ?? 80 },
        radius: { _unit: "pixelsUnit", _value: a.radius ?? 1.5 },
        threshold: a.threshold ?? 0,
      };
      break;
    case "addNoise":
      cmd = {
        _obj: "addNoise",
        distribution: {
          _enum: "distribution",
          _value: a.distribution === "uniform" ? "uniformDistribution" : "gaussianDistribution",
        },
        noise: { _unit: "percentUnit", _value: a.amount ?? 3 },
        monochromatic: a.monochromatic !== false,
      };
      break;
    default:
      throw new AppError("PS_FILTER", "不支持该滤镜类型。");
  }
  await play(ps, cmd);
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name, kind: a.kind, smartFilter: smart };
}

function listActions(ps: any) {
  const tree = Array.from((ps.app.actionTree ?? []) as any[]);
  return {
    sets: tree.slice(0, 100).map((set) => ({
      name: String(set.name ?? ""),
      actions: Array.from((set.actions ?? []) as any[])
        .slice(0, 200)
        .map((act) => String(act.name ?? "")),
    })),
  };
}

async function playAction(ps: any, doc: any, a: Args) {
  if (a.layerId !== undefined || a.layerName !== undefined) {
    const layer = getLayer(doc, a.layerId, a.layerName);
    await select(ps, layer.id);
  }
  const tree = Array.from((ps.app.actionTree ?? []) as any[]);
  const matchedSet = tree.find((set) => set.name === a.actionSet);
  const matchedAction = matchedSet
    ? Array.from((matchedSet.actions ?? []) as any[]).find((act) => act.name === a.actionName)
    : undefined;
  if (matchedAction && typeof matchedAction.play === "function") {
    await matchedAction.play();
  } else {
    await play(ps, {
      _obj: "play",
      _target: [
        { _ref: "action", _name: a.actionName },
        { _ref: "actionSet", _name: a.actionSet },
      ],
    });
  }
  return {
    actionSet: a.actionSet,
    actionName: a.actionName,
    played: true,
    layerId: doc.activeLayers?.[0]?.id,
  };
}

async function selectionMask(ps: any, doc: any, a: Args) {
  if (a.layerId !== undefined || a.layerName !== undefined) {
    const layer = getLayer(doc, a.layerId, a.layerName);
    await select(ps, layer.id);
  }
  switch (a.action) {
    case "selectSubject":
      await play(ps, { _obj: "autoCutout", sampleAllLayers: false });
      break;
    case "selectSky":
      await play(ps, { _obj: "selectSky" });
      break;
    case "selectAll":
      await play(ps, {
        _obj: "set",
        _target: [{ _ref: "channel", _property: "selection" }],
        to: { _enum: "ordinal", _value: "allEnum" },
      });
      break;
    case "deselect":
      await play(ps, {
        _obj: "set",
        _target: [{ _ref: "channel", _property: "selection" }],
        to: { _enum: "ordinal", _value: "none" },
      });
      break;
    case "invertSelection":
      await play(ps, { _obj: "inverse" });
      break;
    case "feather":
      await play(ps, {
        _obj: "feather",
        radius: { _unit: "pixelsUnit", _value: a.radius },
        selectionModifyEffectAtCanvasBounds: false,
      });
      break;
    case "expand":
      await play(ps, {
        _obj: "expand",
        by: { _unit: "pixelsUnit", _value: a.pixels },
        selectionModifyEffectAtCanvasBounds: false,
      });
      break;
    case "contract":
      await play(ps, {
        _obj: "contract",
        by: { _unit: "pixelsUnit", _value: a.pixels },
        selectionModifyEffectAtCanvasBounds: false,
      });
      break;
    case "rectSelection":
      await play(ps, {
        _obj: "set",
        _target: [{ _ref: "channel", _property: "selection" }],
        to: {
          _obj: "rectangle",
          top: { _unit: "pixelsUnit", _value: a.y },
          left: { _unit: "pixelsUnit", _value: a.x },
          bottom: { _unit: "pixelsUnit", _value: a.y + a.height },
          right: { _unit: "pixelsUnit", _value: a.x + a.width },
        },
      });
      break;
    case "addMask": {
      const layer = await ensureUnlockedLayer(ps, doc, doc.activeLayers[0]);
      const info = await play(ps, { _obj: "get", _target: [{ _ref: "layer", _id: layer.id }] });
      if (info.hasUserMask ?? layer.hasUserMask)
        await play(ps, {
          _obj: "delete", _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }],
          apply: false,
        });
      let mode = a.mode ?? "revealSelection";
      const selection = read(() => doc.selection.bounds);
      if (!selection || selection.right <= selection.left || selection.bottom <= selection.top) {
        if (mode === "revealSelection") mode = "revealAll";
        if (mode === "hideSelection") mode = "hideAll";
      }
      await play(ps, {
        _obj: "make",
        new: { _class: "channel" },
        at: { _ref: "channel", _enum: "channel", _value: "mask" },
        using: { _enum: "userMaskEnabled", _value: mode },
      });
      return { action: a.action, layerId: layer.id, mode };
    }
    case "invertMask":
      await play(ps, {
        _obj: "select",
        _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }],
        makeVisible: false,
      });
      await play(ps, { _obj: "invert" });
      break;
    case "deleteMask":
      await play(ps, {
        _obj: "delete",
        _target: [{ _ref: "channel", _enum: "channel", _value: "mask" }],
      });
      break;
    default:
      throw new AppError("PS_MASK", "未知的选区或蒙版操作。");
  }
  return { action: a.action, layerId: doc.activeLayers?.[0]?.id };
}

async function layerStyle(ps: any, doc: any, a: Args) {
  const layer = await ensureUnlockedLayer(ps, doc, getLayer(doc, a.layerId, a.layerName));
  await select(ps, layer.id);
  if (a.clearAll) {
    await play(ps, {
      _obj: "clearAllLayerEffects",
      _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
    });
    return { layerId: layer.id, name: layer.name, cleared: true };
  }
  const effects: Args = {
    _obj: "layerEffects",
    scale: { _unit: "percentUnit", _value: 100 },
  };
  if (a.dropShadow) {
    const s = a.dropShadow;
    effects.dropShadow = {
      _obj: "dropShadow",
      enabled: true,
      present: true,
      showInDialog: true,
      mode: { _enum: "blendMode", _value: "multiply" },
      color: rgbColor(s.colorHex ?? "#000000"),
      opacity: { _unit: "percentUnit", _value: s.opacity ?? 45 },
      useGlobalAngle: false,
      localLightingAngle: { _unit: "angleUnit", _value: s.angle ?? 120 },
      distance: { _unit: "pixelsUnit", _value: s.distance ?? 12 },
      chokeMatte: { _unit: "pixelsUnit", _value: s.spread ?? 0 },
      blur: { _unit: "pixelsUnit", _value: s.size ?? 18 },
      noise: { _unit: "percentUnit", _value: 0 },
      antiAlias: false,
    };
  }
  if (a.outerGlow) {
    const g = a.outerGlow;
    effects.outerGlow = {
      _obj: "outerGlow",
      enabled: true,
      present: true,
      showInDialog: true,
      mode: { _enum: "blendMode", _value: "screen" },
      color: rgbColor(g.colorHex ?? "#FFFFFF"),
      opacity: { _unit: "percentUnit", _value: g.opacity ?? 60 },
      glowTechnique: { _enum: "matteTechnique", _value: "softMatte" },
      chokeMatte: { _unit: "pixelsUnit", _value: g.spread ?? 0 },
      blur: { _unit: "pixelsUnit", _value: g.size ?? 16 },
      noise: { _unit: "percentUnit", _value: 0 },
    };
  }
  if (a.stroke) {
    const st = a.stroke;
    const styleMap: Record<string, string> = {
      outside: "outsetFrame",
      inside: "insetFrame",
      center: "centeredFrame",
    };
    effects.frameFX = {
      _obj: "frameFX",
      enabled: true,
      present: true,
      showInDialog: true,
      style: { _enum: "frameStyle", _value: styleMap[st.position ?? "outside"] ?? "outsetFrame" },
      paintType: { _enum: "frameFill", _value: "solidColor" },
      mode: { _enum: "blendMode", _value: "normal" },
      opacity: { _unit: "percentUnit", _value: st.opacity ?? 100 },
      size: { _unit: "pixelsUnit", _value: st.size ?? 3 },
      color: rgbColor(st.colorHex ?? "#FFFFFF"),
    };
  }
  if (a.gradientOverlay) {
    const gr = a.gradientOverlay;
    effects.gradientFill = {
      _obj: "gradientFill",
      enabled: true,
      present: true,
      showInDialog: true,
      mode: { _enum: "blendMode", _value: gr.blendMode ?? "normal" },
      opacity: { _unit: "percentUnit", _value: gr.opacity ?? 100 },
      angle: { _unit: "angleUnit", _value: gr.angle ?? 90 },
      type: { _enum: "gradientType", _value: "linear" },
      align: true,
      scale: { _unit: "percentUnit", _value: 100 },
      gradient: {
        _obj: "gradientClassEvent",
        name: "Comfdex Gradient",
        gradientForm: { _enum: "gradientForm", _value: "customStops" },
        interfaceIconFrameDimmed: 4096,
        colors: [
          {
            _obj: "colorStop",
            color: rgbColor(gr.startHex ?? "#000000"),
            type: { _enum: "colorStopType", _value: "userStop" },
            location: 0,
            midpoint: 50,
          },
          {
            _obj: "colorStop",
            color: rgbColor(gr.endHex ?? "#FFFFFF"),
            type: { _enum: "colorStopType", _value: "userStop" },
            location: 4096,
            midpoint: 50,
          },
        ],
        transparency: [
          {
            _obj: "transferSpec",
            opacity: { _unit: "percentUnit", _value: 100 },
            location: 0,
            midpoint: 50,
          },
          {
            _obj: "transferSpec",
            opacity: { _unit: "percentUnit", _value: 100 },
            location: 4096,
            midpoint: 50,
          },
        ],
      },
    };
  }
  await play(ps, {
    _obj: "set",
    _target: [
      { _property: "layerEffects" },
      { _ref: "layer", _enum: "ordinal", _value: "targetEnum" },
    ],
    to: effects,
  });
  return { layerId: layer.id, name: layer.name, styled: true };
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
  const { adjustments, reason } = planNaturalColor(
    {
      naturalColor: true,
      naturalColorSettings: normalizeNaturalColorSettings(a),
    },
    target,
    referenceFromPixels(reference),
    area,
    source,
  );
  if (!adjustments.length) return { layerIds: [], reason };
  const layerIds: number[] = [];
  for (const plan of adjustments) {
    const params =
      plan.kind === "balance"
        ? { kind: "colorBalance", midtones: plan.levels }
        : plan.kind === "brightness"
          ? { kind: "brightnessContrast", brightness: plan.brightness, contrast: plan.contrast }
          : { kind: "curves", curves: plan.adjustments };
    const { layerId } = await addAdjustment(ps, doc, {
      ...params,
      name: "Comfdex · 追色 · " + plan.name,
      targetLayerId: layerIds[layerIds.length - 1] ?? targetLayerId,
      clipToLayer: true,
      opacity: plan.opacity,
      blendMode: plan.blend === "color" ? "color" : "luminosity",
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
  const result = await play(ps, {
    _obj: "get",
    _target: [{ _property: "textKey" }, { _ref: "layer", _id: layer.id }],
  });
  const point = result.textKey?.textClickPoint;
  const x = (point?.horizontal?._value * doc.width) / 100;
  const y = (point?.vertical?._value * doc.height) / 100;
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
  if (a.justification)
    item.paragraphStyle.justification = ps.constants.Justification[a.justification.toUpperCase()];
  if (a.x !== undefined || a.y !== undefined) await moveText(ps, doc, layer, a);
  if (a.create && a.layerName) layer.name = a.layerName;
  return { layerId: layer.id, name: layer.name, text: textInfo(ps, doc, layer) };
}

function alignment(doc: any, b: Bounds, a: Args) {
  const r = a.referenceLayerId
    ? bounds(getLayer(doc, a.referenceLayerId).bounds)
    : { x: 0, y: 0, width: Number(doc.width), height: Number(doc.height) };
  switch (a.align) {
    case "left":
      return { x: r.x, y: b.y };
    case "right":
      return { x: r.x + r.width - b.width, y: b.y };
    case "centerX":
      return { x: r.x + (r.width - b.width) / 2, y: b.y };
    case "top":
      return { x: b.x, y: r.y };
    case "bottom":
      return { x: b.x, y: r.y + r.height - b.height };
    case "centerY":
      return { x: b.x, y: r.y + (r.height - b.height) / 2 };
    default:
      throw new AppError("PS_LAYER", "请选择有效的对齐方式。");
  }
}

async function manageLayer(ps: any, doc: any, a: Args) {
  const { action } = a;
  if (action === "stampVisible") {
    const stamped = await stampVisibleLayer(ps, doc, a.name || "Comfdex · 盖印");
    await appearance(ps, stamped, a);
    return { layerId: stamped.id, name: stamped.name, action };
  }
  let layer =
    action === "createGroup"
      ? await doc.createLayerGroup()
      : getLayer(doc, a.layerId, a.layerName);
  if (a.clipToLayer || ["translate", "moveTo", "scale", "align", "reorder"].includes(action))
    layer = await ensureUnlockedLayer(ps, doc, layer);
  const id = layer.id;
  await select(ps, id);
  if (action === "delete") {
    await layer.delete();
    return { deleted: true, layerId: id };
  }
  if (action === "convertToSmartObject") {
    if (layerKind(ps, layer) !== "smartObject") {
      await play(ps, {
        _obj: "newPlacedLayer",
        _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
      });
      layer = doc.activeLayers[0] ?? layer;
    }
    if (a.name !== undefined) layer.name = a.name;
    await appearance(ps, layer, a);
    return { layerId: layer.id, name: layer.name, action };
  }
  if (action === "rasterize") {
    await play(ps, {
      _obj: "rasterizeLayer",
      _target: [{ _ref: "layer", _enum: "ordinal", _value: "targetEnum" }],
    });
    layer = doc.activeLayers[0] ?? layer;
    if (a.name !== undefined) layer.name = a.name;
    await appearance(ps, layer, a);
    return { layerId: layer.id, name: layer.name, action };
  }
  if (action === "duplicate") {
    layer = await layer.duplicate();
    await select(ps, layer.id);
  }
  if (a.name !== undefined) layer.name = a.name;
  if (action === "translate") await layer.translate(a.dx, a.dy);
  if (action === "scale")
    await layer.scale(a.percentX, a.percentY, ps.constants.AnchorPosition.MIDDLECENTER);
  if (action === "moveTo" || action === "align") {
    const b = bounds(layer.bounds);
    const { x, y } = action === "align" ? alignment(doc, b, a) : a;
    await layer.translate(x - b.x, y - b.y);
  }
  if (action === "reorder") {
    const siblings = layer.parent?.layers ?? doc.layers;
    let target =
      a.reorder === "front"
        ? siblings[0]
        : a.reorder === "back"
          ? siblings[siblings.length - 1]
          : getLayer(doc, a.targetLayerId);
    if (a.reorder === "below" && target.isBackgroundLayer) {
      target = await ensureUnlockedLayer(ps, doc, target);
      await select(ps, id);
    }
    const before =
      a.reorder === "front" ||
      a.reorder === "above" ||
      (a.reorder === "back" && target.isBackgroundLayer);
    const placement = ps.constants.ElementPlacement;
    if (target.id !== id)
      await layer.move(target, before ? placement.PLACEBEFORE : placement.PLACEAFTER);
  }
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name, action };
}

async function batchLayers(ps: any, doc: any, a: Args) {
  const results = [];
  for (const op of a.operations as Args[]) {
    results.push(await manageLayer(ps, doc, op));
  }
  return { results };
}

function listFonts(ps: any, a: Args) {
  const all = ps.app.fonts;
  if (!all) throw new AppError("PS_FONTS", "此版本 Photoshop 未提供字体列表，请更新 Photoshop。");
  const query = (a.query ?? "").toLowerCase();
  const fonts = [];
  let matched = 0;
  for (let i = 0; i < all.length; i++) {
    const f = all[i];
    const font = { name: f.name, postScriptName: f.postScriptName, family: f.family, style: f.style };
    if (![font.name, font.family, font.postScriptName].some(v => (v ?? "").toLowerCase().includes(query))) continue;
    matched++;
    if (fonts.length < (a.limit ?? 80)) fonts.push(font);
  }
  return { total: all.length, matched, fonts };
}

function documentInfo(doc: any) {
  return { id: doc.id, name: doc.title ?? doc.name, width: doc.width, height: doc.height };
}

async function documentAction(ps: any, doc: any, a: Args) {
  const app = ps.app;
  if (a.action === "listDocuments")
    return { activeDocumentId: doc?.id ?? null, documents: Array.from(app.documents, documentInfo) };
  if (a.action === "switchDocument") {
    const matches = Array.from(app.documents as any[]).filter(d =>
      a.documentId ? d.id === a.documentId : documentInfo(d).name === a.name);
    if (matches.length !== 1) throw new AppError("PS_DOCUMENT", "找不到唯一的目标文档，请核对文档 ID。");
    app.activeDocument = matches[0];
    if (app.activeDocument?.id !== matches[0].id) throw changed();
  } else {
    await play(ps, documentCommand(a));
    if (a.action === "create" && (!app.activeDocument || app.activeDocument.id === doc?.id))
      throw new AppError("PS_DOCUMENT", "未能确认新建文档。");
  }
  const current = app.activeDocument;
  const { id, ...info } = documentInfo(current);
  if (a.action === "resizeCanvas")
    return { documentId: id, width: info.width, height: info.height };
  return { documentId: id, ...info, resolution: current.resolution };
}

async function createShape(ps: any, doc: any, a: Args) {
  let base = doc.activeLayers[0];
  if (a.clipToLayer) base = await ensureUnlockedLayer(ps, doc, base);
  await play(ps, shapeCommand(a));
  const layer = doc.activeLayers[0];
  if (!layer || layer.id === base?.id) throw new AppError("PS_LAYER", "未能创建形状图层。");
  if (a.clipToLayer && (base.layers?.length || layer.parent?.id !== base.parent?.id))
    await layer.move(base, ps.constants.ElementPlacement.PLACEBEFORE);
  if (a.name) layer.name = a.name;
  await appearance(ps, layer, a);
  return { layerId: layer.id, name: layer.name, kind: a.kind };
}

// Lazy resolution keeps the UXP dependency out of the desktop bundle.
function localFiles(injected?: any) {
  if (injected) return injected;
  const load = require;
  return load("uxp").storage.localFileSystem;
}

async function fileEntry(a: Args, fs?: any) {
  const exporting = !!a.outputPath;
  const path = (a.outputPath ?? a.filePath).replace(/\\/g, "/");
  const url = "file:" + (path.startsWith("/") ? "" : "/") + path;
  try {
    const files = localFiles(fs);
    if (!exporting) {
      const entry = await files.getEntryWithUrl(url);
      if (!entry || entry.isFolder) throw new Error();
      if (entry.nativePath) validateImagePath(entry.nativePath);
      return { files, entry };
    }
    const name = path.slice(path.lastIndexOf("/") + 1);
    const folder = await files.getEntryWithUrl(url.slice(0, url.lastIndexOf("/") + 1));
    if (folder.nativePath) validateImagePath(folder.nativePath.replace(/[\\/]$/, "") + "/" + name, a.format);
    const existing = (await folder.getEntries()).find((f: any) => f.name.toLowerCase() === name.toLowerCase());
    if (existing && !a.overwrite)
      throw new AppError("PS_FILE_EXISTS", "目标文件已存在，请改用其他路径或确认后设置 overwrite: true。");
    if (existing?.isFolder) throw new AppError("PS_FILE", "目标路径是文件夹。");
    const entry = existing ?? await folder.createFile(name, { overwrite: false });
    if (entry.nativePath) validateImagePath(entry.nativePath, a.format);
    return { files, entry };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("PS_FILE", "UXP 无法访问此路径，请确认文件或父目录存在并在 Photoshop 授权该目录，或改用桌面版。");
  }
}

async function fileToken(files: any, entry: any) {
  try {
    const token = await files.createSessionToken(entry);
    if (token) return token;
  } catch { /* report the permission issue below */ }
  throw new AppError("PS_FILE", "无法取得 UXP 文件令牌，请授权访问该文件或改用桌面版。");
}

async function placeImage(ps: any, doc: any, a: Args, fs?: any) {
  const { files, entry } = await fileEntry(a, fs);
  const token = await fileToken(files, entry);
  let base;
  if (a.clipToLayerId) {
    base = await ensureUnlockedLayer(ps, doc, getLayer(doc, a.clipToLayerId));
    await select(ps, base.id);
  }
  const box = base && bounds(base.boundsNoEffects ?? base.bounds);
  const previous = doc.activeLayers[0]?.id;
  await play(ps, {
    _obj: "placeEvent", null: { _path: token, _kind: "local" },
    freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
  });
  const layer = doc.activeLayers[0];
  if (!layer || layer.id === previous) throw new AppError("PS_LAYER", "未能置入图片。");
  if (base) {
    const siblings = Array.from((base.parent?.layers ?? doc.layers) as any[]);
    const index = siblings.findIndex(l => l.id === base.id);
    if (siblings[index - 1]?.id !== layer.id)
      await layer.move(base, ps.constants.ElementPlacement.PLACEBEFORE);
  }
  const b = bounds(layer.bounds);
  const width = a.width ?? box?.width, height = a.height ?? box?.height;
  if (!b.width || !b.height || width === 0 || height === 0)
    throw new AppError("PS_LAYER", "置入图片或占位图层的边界为空。");
  if (width || height) {
    let sx = width ? width / b.width : height / b.height;
    let sy = height ? height / b.height : sx;
    if (a.fitMode !== "stretch") sx = sy = a.fitMode === "cover" ? Math.max(sx, sy) : Math.min(sx, sy);
    await layer.scale(100 * sx, 100 * sy, ps.constants.AnchorPosition.MIDDLECENTER);
  }
  const after = bounds(layer.bounds);
  const x = a.x ?? box?.x, y = a.y ?? box?.y;
  const dx = x === undefined ? 0 : x - after.x + ((width ?? after.width) - after.width) / 2;
  const dy = y === undefined ? 0 : y - after.y + ((height ?? after.height) - after.height) / 2;
  if (dx || dy) await layer.translate(dx, dy);
  if (a.name) layer.name = a.name;
  await appearance(ps, layer, { ...a, clipToLayer: base ? true : undefined });
  return { layerId: layer.id, name: layer.name };
}

async function exportDocument(ps: any, doc: any, a: Args, fs?: any) {
  const { files, entry } = await fileEntry(a, fs);
  const quality = a.quality ?? 92;
  // WebP and JPEG require 8-bit pixels. Convert only a disposable copy.
  const depth = doc.bitsPerChannel;
  const is16 = depth != null && (depth === ps.constants?.BitsPerChannelType?.SIXTEEN ||
    /^(?:bitDepth)?16$/i.test(String(depth)));
  const needs8 = is16 && (a.format === "jpg" || a.format === "webp");
  const copy = needs8 ? await doc.duplicate() : undefined;
  try {
    if (copy) {
      if (ps.app.activeDocument.id !== copy.id || copy.id === doc.id) throw changed();
      await play(ps, { _obj: "convertMode", depth: 8, merge: false });
    }
    await saveCopy(ps, copy ?? doc, a.format, quality, files, entry);
  } finally {
    if (copy && copy.id !== doc.id) await copy.closeWithoutSaving();
  }
  return { outputPath: a.outputPath, format: a.format, documentId: doc.id };
}

async function saveCopy(ps: any, doc: any, format: string, quality: number, files: any, entry: any) {
  if (format === "webp") {
    await play(ps, {
      _obj: "save", as: {
        _obj: "WebPFormat", compression: { _enum: "WebPCompression", _value: "compressionLossy" },
        quality, includeXMPData: false, includeEXIFData: false, includePsExtras: false,
      },
      in: { _path: await fileToken(files, entry), _kind: "local" }, copy: true, lowerCase: true,
    });
  } else if (format === "jpg") {
    await doc.saveAs.jpg(entry, { quality: Math.round(quality * 12 / 100) }, true);
  } else if (format === "png") {
    await doc.saveAs.png(entry, {}, true);
  } else {
    await doc.saveAs.psd(entry, { layers: true }, true);
  }
}

async function batchPlay(ps: any, _doc: any, a: Args) {
  // Action Manager names the multiple-property query "multiGet".
  const commands = a.commands.map((c: Args) => c._obj === "batchMultiGet" ? { ...c, _obj: "multiGet" } : c);
  return { results: await playCommands(ps, commands) };
}

// Snapshot descendants too: promoting an existing child to the root is not creation.
function layerIds(layers: any[], ids: number[] = []) {
  for (const layer of layers) {
    ids.push(layer.id);
    if (layer.layers?.length) layerIds(layer.layers, ids);
  }
  return ids;
}

async function turnLayers(ps: any, layers: any[]) {
  const items = Array.from(layers);
  const descriptors = await playCommands(ps, items.map(layer => ({
    _obj: "get", _target: [{ _ref: "layer", _id: layer.id }],
  })));
  return items.map((layer, i) => ({
    id: layer.id,
    group: layerKind(ps, layer, descriptors[i]) === "group",
    clipped: !!(descriptors[i].group ?? layer.isClippingMask ?? layer.grouped),
  }));
}

function checkTurnLayers(actual: TurnLayer[], expected: TurnLayer[]) {
  if (actual.length !== expected.length ||
      actual.some((layer, i) => layer.id !== expected[i].id || layer.clipped !== expected[i].clipped))
    throw new AppError("PS_LAYER", "编组将改变图层顺序或剪贴关系。");
}

async function groupTurn(ps: any, doc: any, a: Args) {
  const plan = planTurnGroup(await turnLayers(ps, doc.layers), a.before);
  if (!plan) return { grouped: false };
  await playCommands(ps, plan.commands);
  const group = doc.activeLayers[0];
  if (!group?.layers) throw new AppError("PS_LAYER", "未能创建图层组。");
  group.name = a.name;
  await appearance(ps, group, { clipToLayer: plan.clipGroup });
  if (plan.clipGroup) {
    // Photoshop may release only the bottom child when grouping a clipped stack.
    const children = Array.from(group.layers as any[]);
    for (const [i, child] of children.entries()) {
      const expected = plan.children[i];
      if (expected?.id === child.id && !expected.clipped)
        await appearance(ps, child, { clipToLayer: false });
    }
  }
  group.blendMode = ps.constants.BlendMode.PASSTHROUGH;
  plan.outer[plan.first].id = group.id;
  checkTurnLayers(await turnLayers(ps, group.layers), plan.children);
  checkTurnLayers(await turnLayers(ps, doc.layers), plan.outer);
  return { grouped: true, layerId: group.id };
}

export async function uxpAgentAction(
  photoshop: any,
  action: string,
  args: Record<string, unknown> = {},
  expectedDocId?: number,
  localFileSystem?: any,
) {
  if (posterActions.has(action)) validateTool("ps_" + action, args);
  return photoshop.core.executeAsModal(async (context: any) => {
    const run = async () => {
      // History commands operate on the current history state itself. Suspending
      // history around snapshot selection would invalidate the state being restored.
      if (action === "snapshot_restore") {
        if (expectedDocId !== undefined && args.documentId !== expectedDocId) throw changed();
        return restoreSnapshot(photoshop, args);
      }
      if (action === "list_actions") return listActions(photoshop);
      const app = photoshop.app;
      if (action === "list_fonts") return listFonts(photoshop, args);
      const doc = app.documents.length ? app.activeDocument : null;
      if (action === "document" && ["create", "listDocuments", "switchDocument"].includes(String(args.action)))
        return documentAction(photoshop, doc, args);
      if (expectedDocId !== undefined && doc?.id !== expectedDocId) throw changed();
      if (action === "batch_play" && args.readOnly) return batchPlay(photoshop, doc, args);
      if (!doc) {
        if (action === "snapshot_create") return null;
        throw new AppError("PS_DOCUMENT", "请先打开 Photoshop 文档。");
      }
      if (action === "snapshot_create") {
        const { snapshotName } = args;
        await play(photoshop, {
          _obj: "make",
          _target: [{ _ref: "snapshotClass" }],
          from: { _ref: "historyState", _property: "currentHistoryState" },
          name: snapshotName,
        });
        return { documentId: doc.id, documentName: doc.title ?? doc.name, snapshotName, layerIds: layerIds(doc.layers) };
      }
      if (action === "scene_inspect") return inspectScene(photoshop, doc);
      if (action === "capture_preview") return preview(photoshop, doc, args);
      if (action === "export_document") return exportDocument(photoshop, doc, args, localFileSystem);
      const operations: Record<string, (ps: any, doc: any, a: Args) => Promise<any>> = {
        group_turn: groupTurn,
        add_adjustment_layer: addAdjustment, edit_adjustment_layer: editAdjustment,
        camera_raw: cameraRaw, apply_filter: applyFilter, play_action: playAction,
        selection_mask: selectionMask, layer_style: layerStyle, match_color: matchColor,
        edit_text_layer: editText, manage_layer: manageLayer, batch_layers: batchLayers,
        document: documentAction, create_shape: createShape, batch_play: batchPlay,
        place_image: (ps, doc, a) => placeImage(ps, doc, a, localFileSystem),
      };
      const mutate = Object.prototype.hasOwnProperty.call(operations, action) && operations[action];
      if (!mutate) throw new AppError("PS_BRIDGE", "未知的 Agent 操作。");
      const { hostControl } = context;
      const history = await hostControl.suspendHistory({ documentID: doc.id, name: historyName });
      try {
        const result = await mutate(photoshop, doc, args);
        if (action === "batch_play" && app.activeDocument?.id !== doc.id) throw changed();
        if (context.isCancelled) throw new AppError("PS_CANCELLED", "Photoshop 操作已取消。");
        await hostControl.resumeHistory(history, true);
        return result;
      } catch (error) {
        try {
          await hostControl.resumeHistory(history, false);
        } catch {
          throw new AppError("PS_ROLLBACK", "本次操作未能撤销，请检查图层或回退到本轮基线。");
        }
        throw error;
      }
    };
    const app = photoshop.app;
    if (action !== "group_turn" || app.activeDocument?.id === expectedDocId) return run();
    const previous = app.activeDocument;
    const target = Array.from(app.documents as any[]).find(doc => doc.id === expectedDocId);
    if (!target) throw changed();
    try {
      app.activeDocument = target;
      return await run();
    } finally {
      if (previous) app.activeDocument = previous;
    }
  }, { commandName: historyName });
}
