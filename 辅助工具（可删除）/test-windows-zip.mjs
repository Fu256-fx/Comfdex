import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { packWindowsZip } from "./pack-windows-zip.mjs";

const temp = await realpath(os.tmpdir());
const work = await mkdtemp(path.join(temp, "Comfdex ZIP-"));
const source = path.join(work, "bundle");
const files = [
  "update-manifest.json",
  "plugin/Comfdex/manifest.json",
  "plugin/Comfdex/host.js",
  "plugin/Comfdex/webview/app.js",
  "plugin/Comfdex/updater/ComfdexUpdater.exe",
  "plugin/Comfdex/runtime/ComfdexSdpppRuntime.exe",
  "plugin/Comfdex/runtime/Microsoft.Web.WebView2.Core.dll",
  "plugin/Comfdex/runtime/Microsoft.Web.WebView2.WinForms.dll",
  "plugin/Comfdex/runtime/WebView2Loader.dll",
  "plugin/Comfdex/runtime/runtime.js",
  "desktop/Comfdex Desktop.exe",
  "desktop/resources/app.asar",
  "desktop/resources/comfdex-desktop.json",
  "desktop/resources/updater/ComfdexUpdater.exe",
  "desktop/res-v1..2.txt",
];
const shortPathProbe = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public static class DosPath { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern uint GetShortPathName(string path, StringBuilder buffer, uint size); }'
$buffer = [Text.StringBuilder]::new(32768)
$size = [DosPath]::GetShortPathName($env:COMFDEX_ZIP_TEST_SOURCE, $buffer, 32768)
if ($size -gt 0 -and $size -lt 32768) { $buffer.ToString() }
`;

try {
  for (const name of files) {
    const destination = path.join(source, name);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, name, "utf8");
  }
  const short = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-EncodedCommand", Buffer.from(shortPathProbe, "utf16le").toString("base64")],
    { env: { ...process.env, COMFDEX_ZIP_TEST_SOURCE: source }, encoding: "utf8", windowsHide: true },
  ).trim();
  const sourcePath = short || source;
  assert.equal(await packWindowsZip(sourcePath, path.join(work, "update.zip"), "update"), files.length);
  const guide = path.join(source, "guide");
  await mkdir(guide);
  await writeFile(path.join(guide, "新手说明.txt"), "guide", "utf8");
  assert.equal(await packWindowsZip(sourcePath, path.join(work, "installer.zip"), "installer"), files.length + 1);
  await assert.rejects(
    packWindowsZip(sourcePath, path.join(work, "unexpected-root.zip"), "update"),
    /Unexpected package path: guide\//,
  );
  console.log(`Windows update and installer ZIP paths verified (${short && short.toLowerCase() !== source.toLowerCase() ? "DOS alias" : "long path"}).`);
} finally {
  const resolved = await realpath(work);
  assert.equal(path.dirname(resolved), temp);
  await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
