import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
await mkdir(path.join(here, "临时"), { recursive: true });
const outfile = path.join(here, "临时/core.test.cjs");
await build({
  entryPoints: [path.join(here, "测试/core.test.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  nodePaths: [path.join(here, "node_modules")],
});
const result = spawnSync(
  process.execPath,
  [
    "--test",
    "--test-reporter=spec",
    outfile,
    path.join(here, "测试/host.test.mjs"),
    path.join(here, "测试/updates-host.test.mjs"),
  ],
  { encoding: "utf8", windowsHide: true, cwd: here },
);
process.stdout.write(result.stdout ?? "");
process.stderr.write(result.stderr ?? "");
await mkdir(path.join(here, "测试结果"), { recursive: true });
await writeFile(
  path.join(here, "测试结果/核心与宿主替身验证.txt"),
  (result.stdout ?? "") + (result.stderr ?? ""),
);
process.exitCode = result.status ?? 1;
