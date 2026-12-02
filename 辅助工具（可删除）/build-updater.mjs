import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { readFile, mkdir, writeFile } from "node:fs/promises";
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
await mkdir(path.join(here, "临时"), { recursive: true });
await mkdir(path.join(root, "Comfdex/updater"), { recursive: true });
const metadata = path.join(here, "临时/UpdaterMetadata.cs");
await writeFile(
  metadata,
  `namespace ComfdexUpdate { internal static class ProductInfo { internal const string Repository = "${release.repository}"; } }\n`,
);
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
compileUpdater(
  path.join(root, "Comfdex/updater/ComfdexUpdater.exe"),
  [path.join(root, "src/updater/UpdaterWindow.cs")],
  "ComfdexUpdate.UpdaterWindow",
  "winexe",
);
console.log("Built bundled Windows automatic updater (no process started).");
