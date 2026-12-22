import { build } from "esbuild";
import { spawn, execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { desktopOutput as output, usesLocalDesktopOutput } from "./desktop-paths.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const staging = path.join(output, "app");
const webview = path.join(staging, "webview");
const nativeFolder = path.join(staging, "native");
const updaterFolder = path.join(staging, "updater");
const runtimeFolder = path.join(staging, "runtime");
const dependencies = path.join(here, "node_modules");
const plugin = path.join(root, "Comfdex");
const relativeOutput = path.relative(plugin, output);
if (!relativeOutput || (!path.isAbsolute(relativeOutput) && relativeOutput !== ".." && !relativeOutput.startsWith(".." + path.sep)))
  throw Error("Desktop output must be outside the Comfdex plugin folder.");
const { version } = JSON.parse(await readFile(path.join(root, "src/release.json"), "utf8"));
const development = JSON.parse(await readFile(path.join(here, "package.json"), "utf8"));
const mode = process.argv[2];
if (!["build", "start", "package"].includes(mode)) throw Error("Use build, start or package.");

async function bundle(config) {
  const result = await build({ ...config, write: false });
  await Promise.all(result.outputFiles.map((file) => writeFile(file.path, file.contents)));
}

async function electronExecutable() {
  if (process.env.COMFDEX_ELECTRON_DIST)
    return path.join(process.env.COMFDEX_ELECTRON_DIST, "electron.exe");
  if (usesLocalDesktopOutput) {
    const cached = path.join(output, "构建工具缓存", `electron-v${development.devDependencies.electron}`, "electron.exe");
    if (await access(cached).then(() => true, () => false)) return cached;
  }
  return (await import("electron")).default;
}

if (mode === "start") {
  const executable = await electronExecutable();
  const args = usesLocalDesktopOutput
    ? [staging, `--user-data-dir=${path.join(output, "桌面版数据")}`]
    : [staging];
  const processHandle = spawn(executable, args, { stdio: "inherit" });
  processHandle.on("error", (error) => { throw error; });
  processHandle.on("exit", (code) => { process.exitCode = code ?? 1; });
} else {
  if (process.platform !== "win32") throw Error("The desktop Photoshop bridge builds on Windows.");
  await import("./build-cli-bridge.mjs");
  const { compileUpdater } = await import("./build-updater.mjs");
  await Promise.all([
    mkdir(nativeFolder, { recursive: true }),
    mkdir(webview, { recursive: true }),
    mkdir(updaterFolder, { recursive: true }),
    mkdir(runtimeFolder, { recursive: true }),
  ]);
  compileUpdater(
    path.join(updaterFolder, "ComfdexUpdater.exe"),
    [path.join(root, "src/updater/UpdaterWindow.cs")],
    "ComfdexUpdate.UpdaterWindow",
    "winexe",
  );
  const compiler = path.join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const bridge = path.join(nativeFolder, "ComfdexPhotoshopBridge.exe");
  const nativeSource = path.join(root, "desktop", "native");
  const shared = { bundle: true, nodePaths: [dependencies], legalComments: "eof" };
  await Promise.all([
    bundle({
      ...shared, entryPoints: [path.join(root, "src/ui/index.tsx")],
      outfile: path.join(webview, "app.js"), platform: "browser", format: "iife",
      minify: true, jsx: "automatic", target: "chrome120",
      define: { "process.env.NODE_ENV": '"production"' },
    }),
    bundle({
      ...shared, entryPoints: [path.join(root, "src/desktop/window.ts")],
      outfile: path.join(webview, "window.js"), platform: "browser", format: "iife",
      minify: true, target: "chrome120",
    }),
    bundle({
      ...shared,
      entryPoints: { main: path.join(root, "src/desktop/main.ts"), preload: path.join(root, "src/desktop/preload.ts"),
        "native-window-preload": path.join(root, "src/desktop/native-window-preload.ts") },
      outdir: staging, outExtension: { ".js": ".cjs" }, platform: "node",
      format: "cjs", target: "node22", external: ["electron"],
      plugins: [{
        name: "desktop-host-platform",
        setup(api) {
          api.onResolve({ filter: /^\.\/platform$/ }, (request) =>
            request.importer === path.join(root, "src", "host", "index.ts")
              ? { path: path.join(root, "src", "desktop", "platform.ts") } : undefined,
          );
        },
      }],
    }),
    promisify(execFile)(compiler, [
      "/nologo", "/target:exe", "/platform:x64", "/optimize+", "/codepage:65001",
      `/out:${bridge}`, path.join(nativeSource, "PhotoshopBridge.cs"),
    ], { windowsHide: true }),
    copyFile(path.join(nativeSource, "photoshop.jsx"), path.join(nativeFolder, "photoshop.jsx")),
    cp(path.join(plugin, "cli"), path.join(staging, "cli"), {recursive:true}),
    cp(path.join(plugin, "runtime"), runtimeFolder, { recursive: true, filter: (file) => path.basename(file) !== "native-window.js" }),
    bundle({
      ...shared, entryPoints: [path.join(root, "src/comfy/native-window-runtime.ts")],
      outfile: path.join(runtimeFolder, "native-window.js"), platform: "browser", format: "iife",
      minify: true, target: "chrome120",
    }),
    copyFile(path.join(root, "desktop", "index.html"), path.join(webview, "index.html")),
    copyFile(path.join(plugin, "icons", "comfdex-48.png"), path.join(webview, "icon.png")),
    copyFile(path.join(root, "LICENSE"), path.join(staging, "LICENSE")),
    copyFile(path.join(root, "THIRD_PARTY_NOTICES.md"), path.join(staging, "THIRD_PARTY_NOTICES.md")),
    writeFile(path.join(staging, "comfdex-desktop.json"), JSON.stringify({
      appId: "dev.wenzi.comfdex.desktop",
      version,
      executable: "Comfdex Desktop.exe",
    }, null, 2) + "\n"),
    writeFile(path.join(staging, "package.json"), JSON.stringify({
      name: "comfdex-desktop", productName: "Comfdex Desktop", version,
      description: "Comfdex Desktop image workspace with Photoshop integration",
      license: "GPL-3.0-only", main: "main.cjs",
      author: "Comfdex contributors",
    }, null, 2) + "\n"),
  ]);
  await mkdir(path.join(staging, "licenses"), { recursive: true });
  const notices = ["react", "react-dom", "scheduler", "loose-envify", "js-tokens", "fflate",
    "socket.io-client", "socket.io-parser", "engine.io-client", "engine.io-parser", "@socket.io/component-emitter"];
  await Promise.all(notices.map((name) => copyFile(path.join(dependencies, name, "LICENSE"),
    path.join(staging, "licenses", `${name.split("/").pop()}.txt`))));
  await copyFile(path.join(root, "src/vendor/natural-color/NOTICE.md"), path.join(staging, "licenses/natural-color.txt"));
  console.log(`Built Comfdex Desktop ${version} in ${staging}`);

  if (mode === "package") {
    if (usesLocalDesktopOutput)
      process.env.ELECTRON_BUILDER_CACHE ??= path.join(output, "构建工具缓存", "electron-builder");
    const { build: packageApp, Platform, Arch } = await import("electron-builder");
    const filename = `Comfdex-Desktop-${version}-Windows-x64.exe`;
    await packageApp({
      targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64),
      projectDir: staging,
      publish: "never",
      config: {
        appId: "dev.wenzi.comfdex.desktop",
        electronVersion: development.devDependencies.electron,
        electronDist: path.dirname(await electronExecutable()),
        directories: { app: staging, output },
        files: ["**/*", "!native/**", "!cli/**", "!updater/**", "!runtime/**", "!comfdex-desktop.json"],
        extraResources: [
          { from: path.join(staging, "cli"), to: "cli" },
          { from: nativeFolder, to: "native" },
          { from: updaterFolder, to: "updater" },
          { from: runtimeFolder, to: "runtime" },
          { from: path.join(staging, "comfdex-desktop.json"), to: "comfdex-desktop.json" },
        ],
        npmRebuild: false,
        win: { signAndEditExecutable: false },
        nsis: {
          artifactName: filename,
          oneClick: false,
          perMachine: false,
          allowElevation: false,
          packElevateHelper: false,
        },
      },
    });
    const archive = path.join(output, filename);
    const checksum = createHash("sha256").update(await readFile(archive)).digest("hex");
    await writeFile(`${archive}.sha256`, `${checksum}  ${filename}\n`);
  }
}
