import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { memoryFolder } from "./memory-storage.ts";

const releaseConfig = JSON.parse(
  await readFile(new URL("../../src/release.json", import.meta.url), "utf8"),
);
const versionParts = releaseConfig.version.split(".").map(Number);
export const nextVersion = `${versionParts[0]}.${versionParts[1]}.${versionParts[2] + 1}`;

export async function createUpdateHost({ fetcher, onResponse = () => {} }) {
  const code = await readFile(
    new URL("../../Comfdex/host.js", import.meta.url),
    "utf8",
  );
  const listeners = new Map(),
    responses = [],
    requests = [],
    opened = [],
    launched = [];
  const folder = memoryFolder("PluginData");
  const plugin = memoryFolder("Comfdex", new Map(), "C:\\Comfdex-host-fixture");
  const updater = await plugin.createFolder("updater");
  await (
    await updater.createFile("ComfdexUpdater.exe")
  ).write(new Uint8Array([77, 90, 1, 2]));
  await (
    await updater.createFile("ComfdexUpdater.exe.config")
  ).write("<configuration />");
  let setup,
    sequence = 0,
    browserError = "";
  const view = {
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    postMessage(message) {
      responses.push(message);
      onResponse(message);
    },
  };
  vm.runInNewContext(code, {
    require(name) {
      if (name === "photoshop")
        return { app: { version: "26.10", documents: [] }, core: {} };
      if (name === "uxp")
        return {
          entrypoints: {
            setup(value) {
              setup = value;
            },
          },
          storage: {
            localFileSystem: {
              getDataFolder: async () => folder,
              getPluginFolder: async () => plugin,
            },
            formats: { binary: "binary" },
            secureStorage: {},
          },
          shell: {
            openPath: async (path, text) => {
              launched.push({ path, text });
              return browserError;
            },
            openExternal: async (url) => {
              opened.push(url);
              return browserError;
            },
          },
        };
      throw Error(`Unexpected module ${name}`);
    },
    document: { getElementById: () => view },
    window: {
      addEventListener: (name, fn) => listeners.set(name, fn),
      removeEventListener: (name) => listeners.delete(name),
    },
    URL,
    Uint8Array,
    Math,
    Date,
    setTimeout,
    clearTimeout,
    // Deliberately no AbortController: older UXP hosts must still time out.
    fetch: async (url, init) => {
      requests.push({ url, init });
      return fetcher(url, init);
    },
    module: { exports: {} },
    exports: {},
  });
  setup.panels["comfdex-panel"].create();
  const receive = async (message) =>
    listeners.get("message")({ source: view, data: message });
  return {
    receive,
    requests,
    opened,
    launched,
    folder,
    plugin,
    setBrowserError(value) {
      browserError = value;
    },
    async send(op, payload) {
      const id = `cd-${++sequence}-1`;
      await receive({
        channel: "comfdex:v1",
        direction: "request",
        id,
        op,
        payload,
      });
      return responses.find((response) => response.id === id);
    },
  };
}

export const fixtureRelease = (version = nextVersion) => ({
  tag_name: `v${version}`,
  name: `Comfdex ${version}`,
  body: "新版更新说明\n修复与功能改进。\n<script>window.releaseExecuted = true</script>",
  draft: false,
  prerelease: false,
  published_at: "2026-11-15T00:00:00Z",
  assets: [
    {
      name: `Comfdex-${version}-PLUGINS.zip`,
      state: "uploaded",
      size: 1234,
      browser_download_url: `https://github.com/Fu256-fx/Comfdex/releases/download/v${version}/Comfdex-${version}-PLUGINS.zip`,
    },
  ],
});
