import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
if (process.platform !== "win32")
  throw new Error("The Windows updater must be built on Windows.");
const release = JSON.parse(
  await readFile(path.join(root, "src/release.json"), "utf8"),
);
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/.test(release.repository))
  throw Error("Invalid release repository");
const compiler = path.join(
  process.env.WINDIR || "C:/Windows",
  "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
);
const references = [
  "System.Net.Http.dll",
  "System.IO.Compression.dll",
  "System.IO.Compression.FileSystem.dll",
  "System.Web.Extensions.dll",
  "System.Windows.Forms.dll",
  "System.Drawing.dll",
];
export function compileUpdater(output, sources, main, kind = "exe") {
  mkdirSync(path.dirname(output), { recursive: true });
  const metadata = path.join(here, "临时/UpdaterMetadata.cs");
  mkdirSync(path.dirname(metadata), { recursive: true });
  const mirror = release.updateMirror ?? {};
  const proxies = (Array.isArray(mirror.githubProxies) ? mirror.githubProxies : [])
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => JSON.stringify(item.trim().replace(/\/+$/, "")));
  writeFileSync(metadata, `namespace ComfdexUpdate {
  internal static class ProductInfo {
    internal const string Repository = ${JSON.stringify(release.repository)};
    internal const string CnbRepository = ${JSON.stringify(mirror.cnbRepository ?? "")};
    internal const string MirrorBaseUrl = ${JSON.stringify(mirror.mirrorBaseUrl ?? "")};
    internal static readonly string[] GithubProxies = new string[] { ${proxies.join(", ")} };
  }
}\n`);
  execFileSync(
    compiler,
    [
      "/nologo",
      "/optimize+",
      "/platform:anycpu",
      "/codepage:65001",
      `/target:${kind}`,
      `/main:${main}`,
      `/out:${output}`,
      ...references.map((name) => `/reference:${name}`),
      path.join(root, "src/updater/UpdaterEngine.cs"),
      path.join(root, "src/cli/FixedProxy.cs"),
      metadata,
      ...sources,
    ],
    { stdio: "inherit", windowsHide: true },
  );
  copyFileSync(
    path.join(root, "src/updater/ComfdexUpdater.exe.config"),
    `${output}.config`,
  );
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  compileUpdater(
    path.join(root, "Comfdex/updater/ComfdexUpdater.exe"),
    [path.join(root, "src/updater/UpdaterWindow.cs")],
    "ComfdexUpdate.UpdaterWindow",
    "winexe",
  );
  console.log("Built bundled Windows automatic updater (no process started).");
}
