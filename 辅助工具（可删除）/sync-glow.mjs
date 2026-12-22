// Keep the ComfyUI extension standalone. Compile the same renderer used in the UXP webview.
import { transform } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { format } from "prettier";
const ui = await readFile(
  new URL("../src/ui/glow-preview.ts", import.meta.url),
  "utf8",
);
const url = new URL(
  "../comfyui-extension/web/cinematic_glow_editor.js",
  import.meta.url,
);
const editor = await readFile(url, "utf8");
const start = editor.includes("// BEGIN SHARED GLOW")
  ? editor.indexOf("// BEGIN SHARED GLOW")
  : editor.indexOf("export const VERT =");
const end = editor.indexOf("const SCENE_BOUNDS");
const config = ui.slice(
  ui.indexOf("export const DEFAULT_GLOW_CONFIG"),
  ui.indexOf("export const GLOW_VIEW_MODES"),
);
const renderer = ui.slice(ui.indexOf("export function resolveGlowLights"));
if (start < 0 || end < start || !renderer.includes("class GlowWebGLRenderer"))
  throw Error("Glow source boundaries changed");
const tiles = await readFile(new URL("../src/ui/image-tiles.ts", import.meta.url),"utf8");
const source = (tiles + config + renderer)
  .replaceAll("DEFAULT_GLOW_CONFIG", "SCENE_CONFIG")
  .replaceAll("GLOW_PRESETS", "SCENE_PRESETS")
  .replaceAll("GLOW_VIEW_MODES", "VIEW_MODES")
  .replaceAll("GlowWebGLRenderer", "GlowRenderer")
  .replace("const VERT =", "export const VERT =")
  .replace("const COMMON =", "export const COMMON =")
  .replace("const SHADERS:", "export const SHADERS:")
  .replace("function octavePlan(", "export function octavePlan(")
  .replace(
    "private config: GlowConfig = { ...SCENE_CONFIG };",
    "private config: GlowConfig = { ...DEFAULT_CONFIG };",
  );
const { code } = await transform(source, { loader: "ts", target: "es2022" });
const result =
  editor.slice(0, start) +
  "// BEGIN SHARED GLOW\n" +
  code +
  "// END SHARED GLOW\n" +
  editor.slice(end);
await writeFile(url, await format(result, { parser: "babel" }));
