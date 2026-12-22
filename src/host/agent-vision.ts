import type { Bounds } from "../types";
import { decodeBase64 } from "../core/base64";
import { AppError } from "../core/errors";
import { decodePng } from "../core/image-result";

interface Frame {
  documentId: number;
  canvasWidth: number;
  canvasHeight: number;
  area: Bounds;
  width: number;
  height: number;
  maxSide: number;
  dataUrl: string;
}
type Reference = Frame & {previewId: number; layerId?: number};

const prefix = "data:image/png;base64,";
function pixels(frame: Frame) {
  const bytes = decodeBase64(frame.dataUrl.slice(prefix.length), 18 * 1024 * 1024);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!frame.dataUrl.startsWith(prefix) || bytes.length < 24 ||
      view.getUint32(16) !== frame.width || view.getUint32(20) !== frame.height ||
      Math.max(frame.width, frame.height) > 2048)
    throw new AppError("PS_PREVIEW", "预览图像尺寸无效，请重新取图。");
  return decodePng(bytes).pixels;
}

// References live in this Work turn only. Never restore a PS history state to compare.
export class PreviewHistory {
  private frames: Reference[] = [];
  private serial = 0;

  remember(frame: Frame, layerId?: number) {
    const { documentId, canvasWidth, canvasHeight, area, width, height, maxSide, dataUrl } = frame;
    if (!area || !dataUrl || !documentId) return {};
    const previewId = ++this.serial;
    const metadata = { previewId, documentId, area, layerId, canvasWidth, canvasHeight };
    this.frames.push({ ...metadata, width, height, maxSide, dataUrl });
    if (this.frames.length > 4) this.frames.shift();
    return metadata;
  }

  get(previewId: number, activeId?: number) {
    const frame = this.frames.find(f => f.previewId === previewId);
    if (!frame) throw new AppError("PS_PREVIEW", "参考图已过期，请使用本轮最近四次取图的 previewId。");
    if (activeId !== undefined && frame.documentId !== activeId)
      throw new AppError("PS_PREVIEW", "参考图属于另一份文档，请切回原文档再比较。");
    return frame;
  }

  compare(before: Reference, after: Frame, allowStats = false) {
    const { area, width, height, previewId } = before;
    if (before.documentId !== after.documentId || before.canvasWidth !== after.canvasWidth ||
        before.canvasHeight !== after.canvasHeight || width !== after.width || height !== after.height ||
        !after.area || area.x !== after.area.x || area.y !== after.area.y ||
        area.width !== after.area.width || area.height !== after.area.height)
      throw new AppError("PS_PREVIEW", "文档、画布尺寸或取图范围发生变化，无法逐点比较。");
    const base = {previewId, area, width, height, order: ["先前", "当前"]};
    if (!allowStats) return base;

    const a = pixels(before), b = pixels(after);
    let count = 0, minX = width, minY = height, maxX = -1, maxY = -1;
    let lightA = 0, lightB = 0, whiteA = 0, whiteB = 0;
    const total = width * height;
    // Compare premultiplied sRGB so hidden RGB on transparent pixels is ignored.
    for (let i = 0; i < total; i++) {
      const k = i * 4, alphaA = a[k+3] / 255, alphaB = b[k+3] / 255;
      const ar = a[k]*alphaA, ag = a[k+1]*alphaA, ab = a[k+2]*alphaA;
      const br = b[k]*alphaB, bg = b[k+1]*alphaB, bb = b[k+2]*alphaB;
      const l1 = .2126*ar + .7152*ag + .0722*ab;
      const l2 = .2126*br + .7152*bg + .0722*bb;
      lightA += l1;
      lightB += l2;
      if (l1 >= 250) whiteA++;
      if (l2 >= 250) whiteB++;
      if (Math.max(Math.abs(ar-br), Math.abs(ag-bg), Math.abs(ab-bb), Math.abs(a[k+3]-b[k+3])) < 4) continue;
      const x = i % width, y = Math.floor(i / width);
      count++;
      minX = Math.min(x, minX); minY = Math.min(y, minY);
      maxX = Math.max(x, maxX); maxY = Math.max(y, maxY);
    }
    const x = Math.floor(minX * area.width / width), y = Math.floor(minY * area.height / height);
    const percent = (n: number) => Number((100*n/total).toFixed(4));
    return {
      ...base,
      basis: "预览像素，透明按黑底。任一通道差至少 4/255 算变化。亮度 0–255，近白为亮度 ≥250。",
      changedPixels: count, changedPercent: percent(count),
      meanBrightness: [lightA, lightB].map(n => Number((n / total).toFixed(2))),
      nearWhitePercent: [percent(whiteA), percent(whiteB)],
      changedBounds: count ? {
        x: x + area.x, y: y + area.y,
        width: Math.ceil((maxX+1) * area.width / width) - x,
        height: Math.ceil((maxY+1) * area.height / height) - y,
      } : null,
    };
  }
}
