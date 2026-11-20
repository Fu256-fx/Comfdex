import { test } from "node:test";
import assert from "node:assert/strict";
import { captureInput, readInput } from "../../src/host/images";
import { defaultImageInput, encodePng } from "../../src/core/image-input";
import { encodeBase64 } from "../../src/core/base64";
import { decodePng } from "../../src/core/image-result";
import { ChatCache } from "../../src/host/chat-cache";
import { readColorSample } from "../../src/host/natural-color";
import { SdpppPhotoshop } from "../../src/host/sdppp";

const region = { x: 2, y: 1, width: 2, height: 1 };
const sourceBounds = { left: 2, top: 1, right: 4, bottom: 2 };
const rgba = [0, 128, 255, 255, 64, 191, 32, 128];

test("chat imports dropped PNGs to the current cache and rejects stale or oversized images", async () => {
  const writes = new Map<string, Uint8Array>();
  const chat = new ChatCache({
    async folder() { return { getEntries: async () => [] }; },
    async write(bytes: Uint8Array, name: string) { writes.set(name, bytes); },
  } as any, {});
  const { cacheId } = await chat.load();
  const toUrl = (bytes: Uint8Array) => `data:image/png;base64,${encodeBase64(bytes)}`;
  const image = await chat.importImage({
    cacheId, label: "测试图片.jpg", dataUrl: toUrl(encodePng(Uint8Array.from(rgba), 2, 1, 4)),
  });
  assert.equal(image.label, "测试图片.jpg");
  assert.equal(image.width, 2);
  assert.equal(image.height, 1);
  assert.deepEqual([...decodePng(writes.get(image.name)!).pixels], rgba);
  const oversized = toUrl(encodePng(new Uint8Array(1537 * 4), 1537, 1, 4));
  await assert.rejects(chat.importImage({ cacheId, label: "大.png", dataUrl: oversized }), /尺寸不正确/);
  chat.invalidate();
  await assert.rejects(chat.importImage({ cacheId, label: "测试.png", dataUrl: oversized }), /缓存已更改/);
  assert.equal(writes.size, 1);
});

function nativeHost(depth: 8 | 16 | 32, selected = true) {
  let disposed = 0;
  const requests: any[] = [];
  const layer = Object.freeze({ id: 9, name: "RAW" });
  const document = Object.freeze({
    id: 7,
    title: "ACR RAW",
    width: 6,
    height: 3,
    bitsPerChannel: depth,
    layers: [layer],
    activeLayers: [layer],
    selection: selected ? { bounds: sourceBounds } : undefined,
  });
  function bitmap(mask: boolean) {
    return {
      sourceBounds,
      imageData: {
        width: 2,
        height: 1,
        components: mask ? 1 : 4,
        componentSize: depth,
        async getData(options: any) {
          assert.equal(options.chunky, true);
          assert.equal(options.fullRange, true);
          const bytes = mask ? [255, 128] : rgba;
          return depth === 16
            ? Uint16Array.from(bytes, (value) => value * 257)
            : depth === 32
              ? Float32Array.from(bytes, (value) => value / 255)
              : Uint8Array.from(bytes);
        },
        dispose() {
          disposed++;
        },
      },
    };
  }
  const photoshop = {
    app: { documents: [document], activeDocument: document },
    core: { executeAsModal: async (run: any) => run({}) },
    imaging: {
      async getPixels(options: any) {
        requests.push(options);
        // Reproduce the PS 26.x high-depth -> 8-bit API failure.
        if (depth !== 8 && options.componentSize === 8)
          throw Error(
            "Photoshop Error. Code: -1. Message: 不能输入剪贴板，^0。",
          );
        assert.equal(options.documentID, 7);
        assert.equal(options.colorSpace, "RGB");
        if (options.colorProfile !== undefined)
          assert.equal(options.colorProfile, "sRGB IEC61966-2.1");
        return bitmap(false);
      },
      async getSelection() {
        return bitmap(true);
      },
    },
  };
  return { photoshop, document, requests, disposed: () => disposed };
}

for (const depth of [8, 16, 32] as const) {
  test(`${depth}-bit capture uploads aligned RGBA and feathered mask without changing the source`, async () => {
    const h = nativeHost(depth);
    const uploads: ReturnType<typeof decodePng>[] = [];
    const result = await captureInput(
      h.photoshop,
      "test",
      defaultImageInput(),
      {
        async uploadImage(bytes: Uint8Array, name: string) {
          uploads.push(decodePng(bytes));
          return name;
        },
      } as any,
    );
    assert.deepEqual(result.bounds, region);
    assert.deepEqual([...uploads[0].pixels], rgba);
    assert.deepEqual(
      [...uploads[1].pixels],
      [255, 255, 255, 255, 128, 128, 128, 255],
    );
    assert.equal(h.requests[0].targetSize, undefined);
    assert.deepEqual(h.requests[0].sourceBounds, sourceBounds);
    assert.equal(h.requests[0].layerID, undefined);
    assert.equal(h.document.bitsPerChannel, depth);
    assert.equal(h.disposed(), 2);

    const alpha = await readInput(h.photoshop, "test", {
      ...defaultImageInput(),
      kind: "layer",
      mask: "layer-alpha",
      range: "selection",
    });
    assert.deepEqual([...alpha.mask!], [255, 128]);
    assert.equal(h.requests[1].layerID, 9);
    assert.equal(h.requests[2].layerID, 9);
    assert.equal(h.disposed(), 4);
  });

  test(`${depth}-bit color samples preserve RGB and reject translucent reference pixels`, async () => {
    const h = nativeHost(depth);
    const sample = await readColorSample(h.photoshop, 7, region);
    assert.deepEqual([...sample.data], [0, 128, 255, 255, 0, 0, 0, 128]);
    assert.equal(h.disposed(), 1);
  });

  test(`${depth}-bit chat capture writes normalized PNG colors and alpha`, async () => {
    const h = nativeHost(depth);
    let cached: Uint8Array | undefined;
    const chat = new ChatCache(
      {
        async write(bytes: Uint8Array) {
          cached = bytes;
        },
      } as any,
      {},
    );
    const result = await chat.capture(h.photoshop, "test");
    assert.deepEqual([...decodePng(cached!).pixels], rgba);
    assert.equal(result.noSelection, false);
    assert.equal(h.document.bitsPerChannel, depth);
    assert.equal(h.disposed(), 1);
  });

  test(`${depth}-bit SDPPP image transfer preserves colors, alpha and document depth`, async () => {
    const h = nativeHost(depth);
    const sdppp = new SdpppPhotoshop(h.photoshop);
    const result = await sdppp.call("getImage", {
      layer_identify: "### The Canvas ###",
      boundary: { left: region.x, top: region.y, width: 2, height: 1 },
    });
    const png = new Uint8Array(
      Buffer.from(result.jpegData.comfdexBase64, "base64"),
    );
    assert.deepEqual([...decodePng(png).pixels], rgba);
    assert.equal(h.document.bitsPerChannel, depth);
    assert.equal(h.disposed(), 1);
  });
}

test("16-bit capture without a selection still reads the full canvas and pads trimmed pixels", async () => {
  const h = nativeHost(16, false);
  const captured = await readInput(h.photoshop, "test", defaultImageInput());
  assert.deepEqual(captured.region, { x: 0, y: 0, width: 6, height: 3 });
  const offset = (region.y * 6 + region.x) * 4;
  assert.deepEqual([...captured.image.subarray(offset, offset + 8)], rgba);
  assert.deepEqual([...captured.image.subarray(0, 4)], [0, 0, 0, 0]);
  assert.ok(captured.mask!.every((value) => value === 255));
  assert.equal(h.disposed(), 1);
});
