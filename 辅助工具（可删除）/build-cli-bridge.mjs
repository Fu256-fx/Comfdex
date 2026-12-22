import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = path.join(root, "Comfdex", "cli");
await mkdir(dir, {recursive:true});
const compiler = path.join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
execFileSync(compiler, [
  "/nologo", "/target:winexe", "/optimize+", "/codepage:65001",
  "/reference:System.Web.Extensions.dll", "/reference:System.IO.Compression.dll",
  "/out:" + path.join(dir, "ComfdexCliBridge.exe"),
  "/reference:System.Management.dll",
  ...["AgentTransport", "HelperSession", "FixedProxy", "ProxyRelay", "CliInstaller", "CliModels", "LocalComfy"].map(file => path.join(root, "src/cli", file + ".cs")),
  path.join(root, "src/cli/CliBridge.cs"),
], { windowsHide:true, stdio:"inherit" });
