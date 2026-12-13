import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { desktopOutput } from "./desktop-paths.mjs";
import { packWindowsZip } from "./pack-windows-zip.mjs";

const tooling = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(tooling);
const pluginRoot = path.join(root, "Comfdex");
const desktopUnpacked = path.join(desktopOutput, "win-unpacked");
const outDir = path.join(tooling, "交付归档");

if (process.platform !== "win32")
  throw new Error("The unified Windows update package must be built on Windows.");

const release = JSON.parse(await readFile(path.join(root, "src/release.json"), "utf8"));
const pluginManifest = JSON.parse(await readFile(path.join(pluginRoot, "manifest.json"), "utf8"));
const desktopManifest = JSON.parse(
  await readFile(path.join(desktopUnpacked, "resources", "comfdex-desktop.json"), "utf8"),
);

assert.equal(pluginManifest.id, "dev.wenzi.comfdex");
assert.equal(pluginManifest.version, release.version, "Plugin manifest version differs from release.json");
assert.equal(desktopManifest.appId, "dev.wenzi.comfdex.desktop");
assert.equal(desktopManifest.version, release.version, "Desktop manifest version differs from release.json");
assert.equal(desktopManifest.executable, "Comfdex Desktop.exe");

for (const rel of [
  "manifest.json",
  "index.html",
  "host.js",
  "webview/app.js",
  "webview/app.css",
  "updater/ComfdexUpdater.exe",
  "updater/ComfdexUpdater.exe.config",
  "runtime/ComfdexSdpppRuntime.exe",
  "runtime/runtime.js",
  "LICENSE",
])
  await access(path.join(pluginRoot, rel));

for (const rel of [
  "Comfdex Desktop.exe",
  "resources/app.asar",
  "resources/comfdex-desktop.json",
  "resources/native/ComfdexPhotoshopBridge.exe",
  "resources/native/photoshop.jsx",
  "resources/updater/ComfdexUpdater.exe",
  "resources/updater/ComfdexUpdater.exe.config",
])
  await access(path.join(desktopUnpacked, rel));

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

const stage = await mkdtemp(path.join(os.tmpdir(), "comfdex-bundle-"));
const filename = `Comfdex-${release.version}-Windows-Update.zip`;
const archive = path.join(outDir, filename);

try {
  const bundleRoot = path.join(stage, "bundle");
  const pluginStage = path.join(bundleRoot, "plugin", "Comfdex");
  const desktopStage = path.join(bundleRoot, "desktop");
  await mkdir(pluginStage, { recursive: true });
  await mkdir(desktopStage, { recursive: true });
  await mkdir(outDir, { recursive: true });

  for (const name of ["manifest.json", "index.html", "host.js", "LICENSE", "THIRD_PARTY_NOTICES.md"])
    await cp(path.join(pluginRoot, name), path.join(pluginStage, name));
  for (const name of ["icons", "licenses", "webview", "updater", "runtime", "cli"])
    await cp(path.join(pluginRoot, name), path.join(pluginStage, name), { recursive: true });

  await cp(desktopUnpacked, desktopStage, { recursive: true });

  const updateManifest = {
    schemaVersion: 1,
    version: release.version,
    pluginId: "dev.wenzi.comfdex",
    desktopAppId: "dev.wenzi.comfdex.desktop",
    desktopExecutable: "Comfdex Desktop.exe",
  };
  await writeFile(
    path.join(bundleRoot, "update-manifest.json"),
    JSON.stringify(updateManifest, null, 2) + "\n",
  );

  const stagedArchive = path.join(stage, "package.zip");
  const entryCount = await packWindowsZip(bundleRoot, stagedArchive, "update");
  await copyFile(stagedArchive, archive);

  const info = await stat(archive);
  const sha256 = await sha256File(archive);
  const report = {
    filename,
    version: release.version,
    bytes: info.size,
    sha256,
    entryCount,
    includes: ["update-manifest.json", "plugin/Comfdex", "desktop"],
    verified: true,
  };
  await writeFile(path.join(outDir, `${filename}.sha256`), `${sha256}  ${filename}\n`);
  await writeFile(path.join(outDir, `${filename}.校验.json`), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ ...report, archive }, null, 2));
} finally {
  await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
