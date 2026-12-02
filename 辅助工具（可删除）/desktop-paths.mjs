import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const configPath = new URL("desktop.local.json", import.meta.url);
const content = await readFile(configPath, "utf8").catch((error) => {
  if (error.code !== "ENOENT") throw error;
});
const configuredOutput = content === undefined ? undefined : JSON.parse(content)?.output;
if (content !== undefined && (typeof configuredOutput !== "string" || !path.isAbsolute(configuredOutput)))
  throw new Error("desktop.local.json must provide an absolute output path.");

export const desktopOutput = process.env.COMFDEX_DESKTOP_OUTPUT
  ? path.resolve(process.env.COMFDEX_DESKTOP_OUTPUT)
  : configuredOutput ?? fileURLToPath(new URL("桌面交付", import.meta.url));
export const usesLocalDesktopOutput =
  Boolean(configuredOutput) && desktopOutput === configuredOutput;
