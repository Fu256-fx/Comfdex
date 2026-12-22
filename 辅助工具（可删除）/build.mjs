import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
await import("./version.mjs");
const clientOnly = process.env.COMFDEX_CLIENT_ONLY === "1";
if (!clientOnly) await import("./sync-glow.mjs");
execFileSync(process.execPath, [path.join(here, "build-updater.mjs")], { stdio: "inherit" });
await import("./build-sdppp-runtime.mjs");
await import("./build-cli-bridge.mjs");
const plugin = path.join(root, "Comfdex");
await build({
  entryPoints: [path.join(root, "src/comfy/native-window-runtime.ts")],
  outfile: path.join(plugin, "runtime/native-window.js"),
  bundle: true, minify: true, format: "iife", platform: "browser", target: "chrome100",
});
await import("./make-icons.mjs");
await mkdir(path.join(plugin, "licenses"), { recursive: true });
await copyFile(
  path.join(root, "src/vendor/natural-color/NOTICE.md"),
  path.join(plugin, "licenses/natural-color.txt"),
);
for (const name of [
  "react",
  "react-dom",
  "scheduler",
  "loose-envify",
  "js-tokens",
  "fflate",
  "socket.io-client",
  "socket.io-parser",
  "engine.io-client",
  "engine.io-parser",
])
  await copyFile(
    path.join(here, "node_modules", name, "LICENSE"),
    path.join(plugin, "licenses", `${name}.txt`),
  );
await copyFile(
  path.join(here, "node_modules/@socket.io/component-emitter/LICENSE"),
  path.join(plugin, "licenses/socket.io-component-emitter.txt"),
);
await mkdir(path.join(plugin, "webview"), { recursive: true });
await build({
  entryPoints: [path.join(root, "src/ui/index.tsx")],
  outfile: path.join(plugin, "webview/app.js"),
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: "chrome100",
  nodePaths: [path.join(here, "node_modules")],
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "eof",
  jsx: "automatic",
});
await build({
  entryPoints: [path.join(root, "src/host/uxp-entry.ts")],
  outfile: path.join(plugin, "host.js"),
  bundle: true,
  minify: false,
  format: "cjs",
  platform: "browser",
  target: "es2020",
  external: ["photoshop", "uxp"],
  nodePaths: [path.join(here, "node_modules")],
  legalComments: "eof",
});
if (!clientOnly) {
  await build({
    entryPoints: [path.join(root, "src/comfy/extension.ts")],
    nodePaths: [path.join(here, "node_modules")],
    outfile: path.join(root, "comfyui-extension/web/workflows.js"),
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "chrome100",
    external: ["../../scripts/app.js", "../../scripts/api.js"],
  });
  await copyFile(
    path.join(root, "LICENSE"),
    path.join(root, "comfyui-extension/LICENSE"),
  );
}
for (const filename of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  try {
    await copyFile(path.join(root, filename), path.join(plugin, filename));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
const manifest = JSON.parse(
  await readFile(path.join(plugin, "manifest.json"), "utf8"),
);
// UXP grants network permissions when loading the plugin. API requests are
// authorized against saved HTTPS service configurations by the host at runtime.
manifest.requiredPermissions.network.domains = "all";
manifest.requiredPermissions.launchProcess.extensions = [".exe"];
await writeFile(
  path.join(plugin, "manifest.json"),
  JSON.stringify(manifest, null, 2) + "\n",
);
console.log(
  "Built Comfdex/manifest.json + host.js + webview/app.js + app.css (no server started).",
);
