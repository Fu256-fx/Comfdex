import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync } from "fflate";
import { build } from "esbuild";

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(tools);
const runtime = path.join(root, "Comfdex", "runtime");
const cache = path.join(tools, "临时", "webview2-preview");
const sdkVersion = "1.0.4022.49";
const sdkHash =
  "ee9de67e5bb9ef3a96c5689b2efc8188e2df160a0e79234c0404243782fde5fb";
const sdkName = `microsoft.web.webview2.${sdkVersion}.nupkg`;
const sdkArchive = path.join(cache, sdkName);
const matches = (bytes) =>
  createHash("sha256").update(bytes).digest("hex") === sdkHash;

await mkdir(cache, { recursive: true });
await mkdir(runtime, { recursive: true });
let archive = await readFile(sdkArchive).catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
});
if (!archive || !matches(archive)) {
  const response = await fetch(
    `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${sdkVersion}/${sdkName}`,
    { signal: AbortSignal.timeout(30000) },
  );
  if (!response.ok)
    throw new Error(
      `WebView2 SDK download failed with HTTP ${response.status}`,
    );
  archive = Buffer.from(await response.arrayBuffer());
  if (!matches(archive)) throw new Error("WebView2 SDK checksum mismatch.");
  await writeFile(sdkArchive, archive);
}

const entries = unzipSync(archive);
const libraries = [
  "lib/net462/Microsoft.Web.WebView2.Core.dll",
  "lib/net462/Microsoft.Web.WebView2.WinForms.dll",
  "runtimes/win-x64/native/WebView2Loader.dll",
];
for (const name of libraries)
  await writeFile(path.join(runtime, path.posix.basename(name)), entries[name]);
for (const name of ["LICENSE", "NOTICE"])
  await writeFile(
    path.join(runtime, `WebView2-${name}.txt`),
    entries[`${name}.txt`],
  );

execFileSync(
  path.join(
    process.env.WINDIR || "C:/Windows",
    "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  ),
  [
    "/nologo",
    "/optimize+",
    "/platform:x64",
    "/codepage:65001",
    "/target:winexe",
    `/out:${path.join(runtime, "ComfdexSdpppRuntime.exe")}`,
    "/reference:System.Drawing.dll",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.Web.Extensions.dll",
    ...libraries
      .slice(0, 2)
      .map(
        (name) => `/reference:${path.join(runtime, path.posix.basename(name))}`,
      ),
    path.join(root, "src/comfy/ClientRuntime.cs"),
  ],
  { stdio: "inherit", windowsHide: true },
);

await build({
  entryPoints: [path.join(root, "src/comfy/sdppp-client.ts")],
  nodePaths: [path.join(tools, "node_modules")],
  outfile: path.join(runtime, "runtime.js"),
  bundle: true,
  minify: true,
  format: "esm",
  platform: "browser",
  target: "chrome100",
  external: ["../../scripts/app.js", "../../scripts/api.js"],
  legalComments: "eof",
});
console.log("Built the Comfdex SDPPP client runtime.");
