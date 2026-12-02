import { compileUpdater } from "./build-updater.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const tempDir = realpathSync.native(
  mkdtempSync(path.join(os.tmpdir(), "comfdex-updater-test-")),
);
const output = path.join(tempDir, "UpdaterTests.exe");
try {
  compileUpdater(
    output,
    [fileURLToPath(new URL("../src/updater/UpdaterTests.cs", import.meta.url))],
    "ComfdexUpdate.UpdaterTests",
  );
  execFileSync(output, process.argv.slice(2), {
    stdio: "inherit",
    windowsHide: true,
  });
} finally {
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
