// Pure module helpers are imported with only the two ComfyUI imports stubbed.
// No decoder source is duplicated here; this tests the shipped module itself.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { deflateSync } from "node:zlib";
const here = path.dirname(fileURLToPath(import.meta.url));
let source = await readFile(
  path.join(here, "../web/cinematic_glow_editor.js"),
  "utf8",
);
source = source.replace(/^import .* from "\.\.\/\.\.\/scripts\/.*";$/gm, "");
source =
  "const app={registerExtension(){}};const api={addEventListener(){},removeEventListener(){}};\n" +
  source;
const mod = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);
const contract = JSON.parse(
  await readFile(path.join(here, "cinematic_glow_api_contract.json"), "utf8"),
);
assert.deepEqual(Object.keys(mod.PARAMETERS), [
  "exposure",
  "threshold",
  "radius",
  "falloff",
  "spatial_depth",
  "halation",
]);
assert.deepEqual(Object.keys(mod.PRESETS), [
  "cinematic",
  "pro_mist",
  "film_halation",
  "atmospheric",
]);
assert.deepEqual(mod.DEFAULT_CONFIG, contract.default_config);
assert.deepEqual(mod.PRESETS, contract.presets);
for (const [k, [d, min, max]] of Object.entries(mod.PARAMETERS))
  assert.deepEqual(
    [d, min, max],
    [
      contract.glow_config_schema.properties[k].default,
      contract.glow_config_schema.properties[k].minimum,
      contract.glow_config_schema.properties[k].maximum,
    ],
  );
assert.equal(
  mod.mergeConfig('{"exposure":0.1}', "interactive_json", "cinematic", {
    exposure: 3,
  }).exposure,
  0.1,
);
assert.equal(
  mod.mergeConfig("invalid", "panel_sliders", "atmospheric", { exposure: 0.7 })
    .radius,
  420,
);
assert.equal(
  mod.mergeConfig("invalid", "panel_sliders", "cinematic", { exposure: 0.7 })
    .exposure,
  0.7,
);
for (const bad of [
  '{"version":2}',
  '{"exposure":99}',
  '{"unknown":1}',
  '{"exposure":true}',
  "null",
  "[]",
])
  assert.throws(() => mod.mergeConfig(bad));
assert.equal(
  mod.mergeConfig({ exposure: 99 }, "interactive_json", "cinematic", {}, true)
    .exposure,
  2.5,
);
for (const radius of [10, 160, 800]) {
  const p = mod.octavePlan(radius, 2, 1600);
  assert.equal(p.length, 7);
  assert.ok(Math.abs(p.reduce((s, e) => s + e.weight, 0) - 1) < 1e-12);
}
const fixtures = process.argv[2] ?? path.join(here, "e2e_preview");
const metrics = {
  syntax: "pass",
  contract_parameters: Object.keys(mod.DEFAULT_CONFIG).length,
  png_cases: 0,
  max_lsb_error: 0,
  filter_types: [0, 1, 2, 3, 4],
  color_types: [0, 2, 4, 6],
};
for (const name of ["rgb", "depth"]) {
  const b = await readFile(path.join(fixtures, `decoder_${name}.png`));
  const p = await mod.decodePng16(
    b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength),
  );
  assert.equal(p.bitDepth, 16);
  assert.equal(p.width, 256);
  assert.equal(p.height, 256);
  let error = 0;
  for (let y = 0; y < 256; y++)
    for (let x = 0; x < 256; x++)
      for (let c = 0; c < p.channels; c++) {
        const expected =
          c === 0
            ? y * 256 + x
            : c === 1
              ? y * 256 + 255 - x
              : (255 - y) * 256 + x;
        error = Math.max(
          error,
          Math.abs(
            Math.round(p.data[(y * 256 + x) * p.channels + c] * 65535) -
              expected,
          ),
        );
      }
  assert.equal(error, 0);
  metrics.png_cases++;
}
// Hand-encode every channel layout/depth with each filter, including alpha.
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const name = Buffer.from(type),
    b = Buffer.alloc(data.length + 12);
  b.writeUInt32BE(data.length);
  name.copy(b, 4);
  data.copy(b, 8);
  b.writeUInt32BE(crc32(Buffer.concat([name, data])), data.length + 8);
  return b;
}
for (const bits of [8, 16])
  for (const type of [0, 2, 4, 6])
    for (let filter = 0; filter <= 4; filter++) {
      const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[type],
        w = 11,
        h = 7,
        bpp = (channels * bits) / 8,
        stride = w * bpp,
        max = bits === 16 ? 65535 : 255;
      const raw = Buffer.alloc(h * stride),
        expected = [];
      for (let i = 0; i < w * h * channels; i++) {
        const v = (i * 173 + 199) % (max + 1);
        expected.push(v);
        if (bits === 16) raw.writeUInt16BE(v, i * 2);
        else raw[i] = v;
      }
      const packed = Buffer.alloc(h * (stride + 1));
      for (let y = 0; y < h; y++) {
        packed[y * (stride + 1)] = filter;
        for (let x = 0; x < stride; x++) {
          const i = y * stride + x,
            a = x >= bpp ? raw[i - bpp] : 0,
            b = y ? raw[i - stride] : 0,
            c = y && x >= bpp ? raw[i - stride - bpp] : 0,
            p = a + b - c,
            pa = Math.abs(p - a),
            pb = Math.abs(p - b),
            pc = Math.abs(p - c),
            predict = [
              0,
              a,
              b,
              (a + b) >> 1,
              pa <= pb && pa <= pc ? a : pb <= pc ? b : c,
            ][filter];
          packed[y * (stride + 1) + 1 + x] = (raw[i] - predict) & 255;
        }
      }
      const hdr = Buffer.alloc(13);
      hdr.writeUInt32BE(w);
      hdr.writeUInt32BE(h, 4);
      hdr[8] = bits;
      hdr[9] = type;
      const png = Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", hdr),
        chunk("IDAT", deflateSync(packed)),
        chunk("IEND", Buffer.alloc(0)),
      ]);
      const decoded = await mod.decodePng16(
        png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
      );
      assert.equal(decoded.channels, channels);
      for (let i = 0; i < expected.length; i++)
        assert.equal(Math.round(decoded.data[i] * max), expected[i]);
      metrics.png_cases++;
    }
// Exercise the Node zlib fallback as well as the native DecompressionStream.
const native = globalThis.DecompressionStream;
globalThis.DecompressionStream = undefined;
try {
  const b = await readFile(path.join(fixtures, "decoder_depth.png"));
  assert.equal(
    (
      await mod.decodePng16(
        b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength),
      )
    ).data[65535],
    1,
  );
} finally {
  globalThis.DecompressionStream = native;
}
for (const shader of Object.values(mod.SHADERS))
  assert.ok(shader.includes("void main()"));
if (process.argv.includes("--emit-shaders"))
  await writeFile(
    path.join(fixtures, "shader_sources.json"),
    JSON.stringify({
      vertex: mod.VERT,
      fragments: Object.fromEntries(
        Object.entries(mod.SHADERS).map(([name, body]) => [
          name,
          "#version 300 es\n" + mod.COMMON + "\n" + body,
        ]),
      ),
    }),
  );

// Use a fresh live E2E fixture directory as argv[2], then --parity.
// Exercise both shipped implementations, including the unmodified TS shader bodies.
async function parity() {
  const { createRequire } = await import("node:module");
  const dev = createRequire(
    path.resolve(
      here,
      "../../../../../Comydex/辅助工具（可删除）/package.json",
    ),
  );
  const { chromium } = dev("playwright");
  const ts = dev("typescript");
  const ui = await readFile(
    path.resolve(here, "../../../../../Comydex/src/ui/glow-preview.ts"),
    "utf8",
  );
  const renderSource =
    ui.slice(
      ui.indexOf("export const GLOW_PARAMETERS"),
      ui.indexOf("export function clampGlowConfig"),
    ) + ui.slice(ui.indexOf("const VERT ="));
  const studio = ts.transpile(renderSource, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
  });
  const browser = process.env.GLOW_TEST_CDP
    ? await chromium.connectOverCDP(process.env.GLOW_TEST_CDP)
    : await chromium.launch({ headless: true });
  try {
    const page = browser.contexts()[0]?.pages()[0] ?? (await browser.newPage());
    page.on("pageerror", (e) => console.error(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "warning") console.error(msg.text());
    });
    const files = {};
    for (const [key, file] of Object.entries({
      rgb: "input",
      depth: "depth",
      normal: "normal",
      expected: "output",
    }))
      files[key] = (
        await readFile(path.join(fixtures, file + ".png"))
      ).toString("base64");
    const result = await page.evaluate(
      async ({ source, studio, files }) => {
        const load = (s, names) =>
          new Function(s.replace(/export /g, "") + ";return {" + names + "}")();
        const web = load(
            source,
            "GlowRenderer,GlowEditor,DEFAULT_CONFIG,decodePng16",
          ),
          uxp = load(studio, "GlowWebGLRenderer");
        const passes = {};
        for (const [key, b64] of Object.entries(files)) {
          console.warn("decoding "+key);
          const raw = atob(b64),
            bytes = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
          passes[key] = await web.decodePng16(bytes.buffer);
        }
        const { width: w, height: h } = passes.rgb;
        const metrics = {};
        for (const [name, Renderer] of Object.entries({
          web: web.GlowRenderer,
          studio: uxp.GlowWebGLRenderer,
        })) {
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          console.warn(name);
          const renderer = new Renderer(canvas);
          renderer.load(passes);
          renderer.configure(web.DEFAULT_CONFIG);
          renderer.render({
            mode: "final",
            zoom: 1,
            pan: [0, 0],
            wipe: 0.5,
            original: false,
            split: false,
          });
          const gl = renderer.gl,
            output = new Uint8Array(w * h * 4);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, output);
          const error = gl.getError();
          if (error) throw Error("WebGL error " + error);
          let mae = 0,
            baseline = 0;
          for (let y = 0; y < h; y++)
            for (let x = 0; x < w; x++)
              for (let c = 0; c < 3; c++) {
                const i = (y * w + x) * 3 + c;
                const expected = passes.expected.data[i];
                mae += Math.abs(
                  output[((h - y - 1) * w + x) * 4 + c] / 255 - expected,
                );
                baseline += Math.abs(passes.rgb.data[i] - expected);
              }
          metrics[name] = {
            mae: mae / (w * h * 3),
            unprocessed: baseline / (w * h * 3),
            width: w,
            height: h,
          };
          renderer.dispose();
        }
        const editor = new web.GlowEditor({
          id: 4,
          widgets: [],
          properties: {},
        });
        document.body.append(editor.root);
        editor.open();
        const count = (selector) =>
          document.querySelectorAll(".cg-modal " + selector).length;
        if (
          count("input[type=range]") !== 6 ||
          count(".cg-pcard") !== 4 ||
          count(".cg-swatch") !== 5 ||
          count("input[type=color]") !== 1 ||
          count("input[type=checkbox],details") !== 0
        )
          throw Error("unexpected control count");
        document.querySelectorAll(".cg-modal .cg-pcard")[1].click();
        if (editor.config.radius !== 72) throw Error("preset did not update");
        editor.dispose();
        return metrics;
      },
      { source, studio, files },
    );
    console.error("WebGL2", result);
    for (const sample of Object.values(result)) {
      assert.ok(sample.mae < 0.015);
      assert.ok(sample.mae < sample.unprocessed * 0.35);
    }
    return result;
  } finally {
    await browser.close();
  }
}
if (process.argv.includes("--parity")) metrics.webgl2 = await parity();
console.log(JSON.stringify(metrics));
