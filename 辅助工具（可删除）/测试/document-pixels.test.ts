import { test } from "node:test";
import assert from "node:assert/strict";
import { putDocumentPixels } from "../../src/host/document-pixels";
import { writeResult } from "../../src/host/write-result";
import { SdpppPhotoshop } from "../../src/host/sdppp";
import { encodePng } from "../../src/core/image-input";
import { encodeBase64 } from "../../src/core/base64";

const pixels = new Uint8Array([
  20, 80, 200, 0, 0, 128, 255, 128, 255, 0, 60, 255,
]);
const image = { width: 3, height: 1, pixels };
const target = { x: 4, y: 7, width: 3, height: 1 };
function host(depth: 8 | 16 | 32, failAt = 0) {
  const writes: any[] = [],
    commits: boolean[] = [];
  let disposed = 0;
  const layer = { id: 9 };
  const document: any = {
    id: 7,
    title: "RAW",
    width: 2048,
    height: 2048,
    bitsPerChannel: `bitDepth${depth}`,
    layers: [layer],
    activeLayers: [layer],
    createLayer: async () => ({ id: 10 }),
  };
  const photoshop = {
    app: { documents: [document], activeDocument: document },
    core: {
      executeAsModal: async (run: any) =>
        run({
          hostControl: {
            suspendHistory: async () => 1,
            resumeHistory: async (_id: number, commit: boolean) =>
              commits.push(commit),
          },
        }),
    },
    imaging: {
      async createImageDataFromBuffer(data: any, options: any) {
        const transferDepth =
          data instanceof Uint16Array
            ? 16
            : data instanceof Float32Array
              ? 32
              : 8;
        // Cross-depth writes silently lose alpha in native PS 26.10.
        assert.equal(
          transferDepth,
          depth,
          "write buffer must match native document depth to retain alpha",
        );
        assert.equal(options.fullRange, true);
        return {
          data,
          ...options,
          dispose() {
            disposed++;
          },
        };
      },
      async putPixels(request: any) {
        writes.push(request);
        if (writes.length === failAt) throw Error("native strip failed");
      },
    },
  };
  return { photoshop, document, writes, commits, disposed: () => disposed };
}
const source = {
  id: 7,
  sessionId: "test",
  name: "RAW",
  width: 2048,
  height: 2048,
  layerIds: [9],
};

for (const depth of [8, 16, 32] as const) {
  test(`${depth}-bit result write preserves transparent, feathered and opaque alpha in the native transfer`, async () => {
    const h = host(depth);
    await writeResult(h.photoshop, "test", source, target, image, "cutout");
    const data = h.writes[0].imageData.data;
    const maximum = depth === 16 ? 65535 : depth === 32 ? 1 : 255;
    assert.equal(data[3], 0);
    assert.ok(Math.abs(data[7] / maximum - 128 / 255) < 1e-7);
    assert.equal(data[11], maximum);
    if (depth === 32) {
      assert.ok(
        Math.abs(data[5] - 0.2158605) < 1e-6,
        "32-bit RGB must be linear, while alpha remains linear coverage",
      );
    } else {
      assert.equal(data[0], depth === 16 ? 20 * 257 : 20);
      assert.equal(data[6], maximum);
    }
    assert.deepEqual(h.writes[0].targetBounds, { left: 4, top: 7 });
    assert.equal(h.document.bitsPerChannel, `bitDepth${depth}`);
    assert.deepEqual(h.commits, [true]);
    assert.equal(h.disposed(), 1);
    assert.deepEqual(image.pixels, pixels);
  });
}

test("16-bit large RAW return bounds buffers, appends strips at the right origin and clears only once", async () => {
  const h = host(16);
  const big = {
    width: 1024,
    height: 1025,
    pixels: new Uint8Array(1024 * 1025 * 4).fill(128),
  };
  await putDocumentPixels(h.photoshop, h.document, 10, big, target);
  assert.equal(h.writes.length, 2);
  assert.deepEqual(
    h.writes.map((write) => write.replace),
    [true, false],
  );
  assert.deepEqual(
    h.writes.map((write) => write.targetBounds),
    [
      { left: 4, top: 7 },
      { left: 4, top: 1031 },
    ],
  );
  assert.equal(
    h.writes.reduce((count, write) => count + write.imageData.data.length, 0),
    big.pixels.length,
  );
  assert.ok(
    h.writes.every(
      (write) => write.imageData.data.byteLength <= 8 * 1024 * 1024,
    ),
  );
  assert.ok(h.writes.every((write) => write.imageData.data[3] === 128 * 257));
  assert.equal(h.disposed(), 2);
});

test("a failed 16-bit strip disposes its buffer and rolls back the entire result transaction", async () => {
  const h = host(16, 2);
  const big = {
    width: 1024,
    height: 1025,
    pixels: new Uint8Array(1024 * 1025 * 4),
  };
  await assert.rejects(
    writeResult(h.photoshop, "test", source, target, big, "cutout"),
    /native strip failed/,
  );
  assert.deepEqual(h.commits, [false]);
  assert.equal(h.disposed(), 2);
});

test("SDPPP returns use native 16-bit RGBA without losing PNG transparency", async () => {
  const h = host(16);
  const bridge = new SdpppPhotoshop(h.photoshop);
  await bridge.call("sendImages", {
    layer_identifies: ["### New Layer ###"],
    boundaries: [{ left: 4, top: 7, width: 3, height: 1 }],
    image_blobs: [
      { pngData: { comfdexBase64: encodeBase64(encodePng(pixels, 3, 1, 4)) } },
    ],
  });
  const expected = Uint16Array.from(pixels, (n) => n * 257);
  // The existing alpha-aware alignment discards hidden RGB at alpha zero.
  expected.fill(0, 0, 4);
  assert.deepEqual(h.writes[0].imageData.data, expected);
  assert.deepEqual(h.commits, [true]);
});
