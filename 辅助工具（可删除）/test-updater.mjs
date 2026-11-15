import { compileUpdater } from "./build-updater.mjs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const output = fileURLToPath(
  new URL("./临时/UpdaterTests.exe", import.meta.url),
);
compileUpdater(
  output,
  [fileURLToPath(new URL("../src/updater/UpdaterTests.cs", import.meta.url))],
  "ComfdexUpdate.UpdaterTests",
);
execFileSync(output, process.argv.slice(2), {
  stdio: "inherit",
  windowsHide: true,
});
