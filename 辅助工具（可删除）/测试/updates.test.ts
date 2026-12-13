import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkForUpdate,
  defaultGithubProxies,
  mirrorBase,
  normalizeMirrorUrl,
  hasAutoUpdatePackage,
  isNewerVersion,
  parseUpdateRelease,
  PLUGIN_VERSION,
  repositoryUrl,
  stableVersion,
  UPDATE_REPOSITORY,
} from "../../src/core/updates";
import { AutoUpdater } from "../../src/host/auto-update";
import { memoryFolder } from "./memory-storage";
import { defaultState, patchState, restoreState } from "../../src/core/config";

const versionParts = PLUGIN_VERSION.split(".").map(Number);
const nextVersion = `${versionParts[0]}.${versionParts[1]}.${versionParts[2] + 1}`;
const release = (tag = `v${nextVersion}`) => ({
  tag_name: tag,
  name: "Comfdex",
  body: "更新说明\n<script>not executable</script>",
  draft: false,
  prerelease: false,
  published_at: "2026-11-15T00:00:00Z",
  assets: [
    {
      name: `Comfdex-${tag.slice(1)}-PLUGINS.zip`,
      state: "uploaded",
      size: 1234,
      browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag}/Comfdex-${tag.slice(1)}-PLUGINS.zip`,
    },
    {
      name: `Comfdex-${tag.slice(1)}-Windows-Update.zip`,
      state: "uploaded",
      size: 567890,
      browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag}/Comfdex-${tag.slice(1)}-Windows-Update.zip`,
    },
    {
      name: `Comfdex-Desktop-${tag.slice(1)}-Windows-x64.exe`,
      state: "uploaded",
      size: 456789,
      browser_download_url: `https://github.com/${UPDATE_REPOSITORY}/releases/download/${tag}/Comfdex-Desktop-${tag.slice(1)}-Windows-x64.exe`,
    },
  ],
});

test("updates compare numeric versions and reject prerelease or malformed tags", () => {
  assert.equal(isNewerVersion("0.0.100", "0.0.99"), true);
  assert.equal(isNewerVersion("1.0.0", "0.99.99"), true);
  assert.equal(isNewerVersion("v0.0.27", "0.0.27"), false);
  assert.equal(isNewerVersion("0.0.26", "0.0.27"), false);
  for (const version of [
    "0.0.28-beta",
    "01.0.0",
    "v1.2",
    "1.2.3/evil",
    "1.2.9007199254740992",
    null,
  ])
    assert.throws(() => stableVersion(version));
});

test("updates accept only matching installation assets from the official release", () => {
  const result = parseUpdateRelease(release());
  assert.equal(result.updateAvailable, true);
  assert.equal(result.currentVersion, PLUGIN_VERSION);
  assert.equal(result.assetName, `Comfdex-${nextVersion}-PLUGINS.zip`);
  assert.equal(
    result.bundleAssetName,
    `Comfdex-${nextVersion}-Windows-Update.zip`,
  );
  assert.equal(
    result.desktopInstallerName,
    `Comfdex-Desktop-${nextVersion}-Windows-x64.exe`,
  );
  assert.equal(hasAutoUpdatePackage(result, false), true);
  assert.equal(hasAutoUpdatePackage(result, true), true);
  for (const url of [
    "javascript:alert(1)",
    "https://evil.invalid/plugin.zip",
    `https://github.com/${UPDATE_REPOSITORY}/releases/download/v0.0.1/Comfdex-${nextVersion}-PLUGINS.zip`,
  ]) {
    const data = release();
    data.assets[0].browser_download_url = url;
    data.assets[1].browser_download_url = url;
    const parsed = parseUpdateRelease(data);
    assert.equal(parsed.downloadUrl, null);
    assert.equal(parsed.bundleDownloadUrl, null);
    assert.equal(hasAutoUpdatePackage(parsed, true), false);
    assert.equal(hasAutoUpdatePackage(parsed, false), false);
  }
  const pluginOnly = { ...release(), assets: [release().assets[0]] };
  const parsedPluginOnly = parseUpdateRelease(pluginOnly);
  assert.equal(hasAutoUpdatePackage(parsedPluginOnly, false), true);
  assert.equal(hasAutoUpdatePackage(parsedPluginOnly, true), false);
  const noAsset = { ...release(), assets: [] };
  assert.equal(parseUpdateRelease(noAsset).downloadUrl, null);
  assert.equal(parseUpdateRelease(noAsset).bundleDownloadUrl, null);
  assert.equal(
    parseUpdateRelease(noAsset).releaseUrl,
    `https://github.com/${UPDATE_REPOSITORY}/releases/tag/v${nextVersion}`,
  );
  assert.throws(() => parseUpdateRelease({ ...release(), draft: true }));
  assert.throws(() => parseUpdateRelease({ ...release(), prerelease: true }));
  assert.throws(() => repositoryUrl("owner/../secret"));
});

test("updates request public GitHub metadata without credentials or redirects", async () => {
  let calls = 0;
  const result = await checkForUpdate(
    async (url, init) => {
      calls++;
      assert.equal(
        url,
        `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,
      );
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      assert.equal(
        (init?.headers as Record<string, string>).Authorization,
        undefined,
      );
      return Response.json(release());
    },
    12000,
    { updateSource: "github" },
  );
  assert.equal(calls, 1);
  assert.equal(result.latestVersion, nextVersion);
});

test("built-in China GitHub proxy pool fails over across nodes and falls back to GitHub official", async () => {
  assert.ok(defaultGithubProxies.length >= 3);
  const seen: string[] = [];
  const viaSecond = await checkForUpdate(
    async (url) => {
      const target = String(url);
      seen.push(target);
      if (target.startsWith("https://p1.example/"))
        return new Response("", { status: 403 });
      return Response.json(release());
    },
    5000,
    {
      updateSource: "auto",
      githubProxies: ["https://p1.example", "https://p2.example"],
    },
  );
  assert.equal(viaSecond.source, "mirror");
  assert.equal(viaSecond.latestVersion, nextVersion);
  assert.equal(
    viaSecond.downloadUrl,
    `https://github.com/${UPDATE_REPOSITORY}/releases/download/v${nextVersion}/Comfdex-${nextVersion}-PLUGINS.zip`,
  );
  assert.deepEqual(seen, [
    `https://p1.example/https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,
    `https://p2.example/https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,
  ]);

  const fallbackSeen: string[] = [];
  const viaOfficial = await checkForUpdate(
    async (url) => {
      const target = String(url);
      fallbackSeen.push(target);
      if (!target.startsWith("https://api.github.com/"))
        throw new Error("proxy offline");
      return Response.json(release());
    },
    5000,
    {
      updateSource: "auto",
      githubProxies: ["https://dead1.example", "https://dead2.example"],
    },
  );
  assert.equal(viaOfficial.source, "github");
  assert.equal(viaOfficial.updateSource, "github");
  assert.equal(fallbackSeen.length, 3);
  assert.equal(
    fallbackSeen[2],
    `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,
  );
});

test("updates distinguish unpublished releases, rate limits, malformed responses and network errors", async () => {
  for (const [status, code] of [
    [404, "UPDATE_NOT_PUBLISHED"],
    [403, "UPDATE_RATE_LIMIT"],
    [429, "UPDATE_RATE_LIMIT"],
    [500, "UPDATE_HTTP"],
  ] as const)
    await assert.rejects(
      checkForUpdate(async () => new Response("", { status })),
      { code },
    );
  await assert.rejects(
    checkForUpdate(async () => new Response("<html>bad gateway</html>")),
    { code: "UPDATE_RESPONSE" },
  );
  await assert.rejects(
    checkForUpdate(async () => new Response("a".repeat(1024 * 1024 + 1))),
    { code: "UPDATE_RESPONSE" },
  );
  await assert.rejects(
    checkForUpdate(async () => {
      throw Error("offline");
    }),
    { code: "UPDATE_NETWORK" },
  );
});

test("updates time out even if the runtime cannot abort a request or response body", async () => {
  await assert.rejects(
    checkForUpdate(async () => new Promise(() => {}), 15),
    { code: "UPDATE_TIMEOUT" },
  );
  await assert.rejects(
    checkForUpdate(
      async () =>
        ({
          ok: true,
          status: 200,
          text: () => new Promise(() => {}),
        }) as Response,
      15,
    ),
    { code: "UPDATE_TIMEOUT" },
  );
});

test("HTTPS mirror settings round-trip and exclude credentials, queries, fragments and malformed CNB paths", () => {
  const state = patchState(defaultState(), {
    config: {
      updateSource: "mirror",
      updateMirrorUrl: "https://mirror.example/path/",
    },
  });
  assert.equal(
    restoreState(state).config.updateMirrorUrl,
    "https://mirror.example/path",
  );
  assert.equal(restoreState(state).config.updateSource, "mirror");
  assert.throws(() =>
    patchState(state, { config: { updateMirrorUrl: "http://example" } }),
  );
  assert.equal(
    restoreState({
      ...state,
      config: {
        ...state.config,
        updateMirrorUrl: "file:///invalid",
      },
    }).config.updateMirrorUrl,
    undefined,
  );
  for (const bad of [
    "http://x.example",
    "https://a:b@x.example",
    "https://x.example?a",
    "https://x.example/#frag",
    "https://",
    "file:///C:/x",
    "https://x.example\\evil",
  ]) {
    assert.throws(() => normalizeMirrorUrl(bad));
  }
  assert.throws(() => mirrorBase({ cnbRepository: "a/../b" }));
});

test("mirror checks reconstruct pinned package names and never use arbitrary manifest links", async () => {
  const base = "https://cnb.cool/example/repo/-/releases/download";
  const result = await checkForUpdate(
    async (url, init) => {
      assert.equal(url, base + "/latest.json");
      assert.equal(init?.credentials, "omit");
      assert.equal(init?.redirect, "error");
      const data = release();
      data.assets[1].browser_download_url = "https://other.invalid/bad.zip";
      return Response.json(data);
    },
    100,
    { cnbRepository: "example/repo" },
  );
  assert.equal(result.source, "mirror");
  assert.equal(
    result.bundleDownloadUrl,
    base + "/v" + nextVersion + "/" + result.bundleAssetName,
  );
  assert.equal(
    result.downloadUrl,
    base + "/v" + nextVersion + "/" + result.assetName,
  );
  assert.equal(result.updateSource, "auto");
  assert.equal(result.cnbRepository, "example/repo");
  assert.ok(hasAutoUpdatePackage(result, true));
});

test("mirror failures, bad metadata, missing Desktop package and timeouts use a fresh GitHub request", async () => {
  for (const scenario of [
    "offline",
    "invalid",
    "timeout",
    "missing",
    "prerelease",
    "http",
    "github",
  ]) {
    const calls: string[] = [];
    const result = await checkForUpdate(
      async (url) => {
        calls.push(String(url));
        if (String(url).startsWith("https://api.github.com/"))
          return Response.json(release());
        if (scenario === "offline") throw Error("offline");
        if (scenario === "invalid") return new Response("<html>");
        if (scenario === "timeout") return new Promise<Response>(() => {});
        if (scenario === "missing")
          return Response.json({ ...release(), assets: [release().assets[0]] });
        if (scenario === "prerelease")
          return Response.json({ ...release(), prerelease: true });
        return new Response("", { status: 502 });
      },
      25,
      {
        updateSource: scenario === "github" ? "github" : "mirror",
        desktop: true,
        updateMirrorUrl: "https://mirror.example/base/",
      },
    );
    assert.equal(result.source, "github");
    assert.equal(calls.length, scenario === "github" ? 1 : 2);
    if (scenario !== "github")
      assert.equal(calls[0], "https://mirror.example/base/latest.json");
    assert.equal(
      calls.at(-1),
      `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`,
    );
  }
});

test("protocol 2 stages the checked mirror and prunes only inactive update folders on launch and terminal status", async () => {
  const staging = memoryFolder("comfdex-updates");
  const stale = await staging.createFolder("comfdex-update-old-01");
  await (
    await (await stale.createFolder("unpacked")).createFile("test")
  ).write("data");
  const other = await staging.createFolder("comfdex-update-invalid.name");
  await (await staging.createFile("comfdex-update-file")).write("keep");
  const updater = new AutoUpdater(
    { formats: { binary: "binary" } },
    {},
    {
      initiator: "desktop",
      desktopTarget: "D:\\Test\\win-unpacked",
      getStagingFolder: async () => staging,
      readHelper: async () => ({ executable: new Uint8Array([1]), config: "" }),
      launch: async () => ({ error: "" }),
    },
  );
  const parsed = await checkForUpdate(
    async () => Response.json({ version: nextVersion }),
    100,
    {
      updateSource: "mirror",
      cnbRepository: "team/test",
      updateMirrorUrl: "https://mirror.example/",
    },
  );
  await updater.launch(parsed);
  const pointer = JSON.parse(
    await (await staging.getEntry("comfdex-update-active.json")).read(),
  );
  const active = await staging.getEntry(pointer.folder);
  const request = JSON.parse(
    await (await active.getEntry("request.json")).read(),
  );
  assert.equal(request.protocol, 2);
  assert.equal(request.updateSource, "mirror");
  assert.equal(request.mirrorBaseUrl, "https://mirror.example");
  assert.equal(request.cnbRepository, "team/test");
  await assert.rejects(staging.getEntry(stale.name));
  for (const phase of ["completed", "failed", "cancelled"]) {
    const dir = await staging.createFolder("comfdex-update-" + phase);
    await (
      await active.getEntry("status.json")
    ).write(JSON.stringify({ phase, message: "", version: nextVersion }));
    assert.equal((await updater.status())?.phase, phase);
    await assert.rejects(staging.getEntry(dir.name));
    assert.equal(await staging.getEntry(pointer.folder), active);
    assert.equal(await staging.getEntry(other.name), other);
    assert.equal(
      await (await staging.getEntry("comfdex-update-file")).read(),
      "keep",
    );
  }
});

test("auto updater recovers from dead desktop process, stale starting/heartbeat status, and legacy stuck files", async () => {
  let clock = Date.parse("2026-12-03T10:00:00.000Z");
  const alivePids = new Set<number>();
  let nextPid = 4100;
  let launchCount = 0;
  const staging = memoryFolder("comfdex-updates");
  const storage = {
    formats: { binary: "binary" },
    localFileSystem: { getDataFolder: async () => staging },
  };
  const updater = new AutoUpdater(
    storage,
    {},
    {
      initiator: "desktop",
      desktopTarget: "D:\\Comfyui\\Comfdex\\win-unpacked",
      desktopUserDataDir: "D:\\Comfyui\\Comfdex\\data",
      getStagingFolder: async () => staging,
      readHelper: async () => ({
        executable: new Uint8Array([77, 90, 1, 2]),
        config: "<configuration/>",
      }),
      launch: async () => {
        launchCount++;
        const pid = nextPid++;
        alivePids.add(pid);
        return { error: "", pid };
      },
      isProcessRunning: (pid) => alivePids.has(pid),
    },
    () => clock,
  );
  const parsed = parseUpdateRelease(release());

  // 1. Live process in starting phase deduplicates launches.
  const first = await updater.launch(parsed);
  assert.equal(first.phase, "starting");
  assert.equal(launchCount, 1);
  await updater.launch(parsed);
  assert.equal(launchCount, 1);

  // 2. If spawned updater dies before updating status.json, status() recovers immediately and allows relaunch.
  alivePids.delete(4100);
  const recovered = await updater.status();
  assert.equal(recovered?.phase, "failed");
  await updater.launch(parsed);
  assert.equal(launchCount, 2);

  // 3. Elevated UAC handoff: old PID exits during waiting -> stays active during grace period, switches to new live PID.
  const active2 = JSON.parse(
    await (await staging.getEntry("comfdex-update-active.json")).read(),
  );
  const statusFile2 = await staging.getEntry(`${active2.folder}/status.json`);
  await statusFile2.write(
    JSON.stringify({
      phase: "waiting",
      version: nextVersion,
      message: "请授权安装",
      percent: 0,
      pid: 4101,
      updatedAt: new Date(clock).toISOString(),
    }),
  );
  alivePids.delete(4101);
  clock += 5_000;
  assert.equal((await updater.status())?.phase, "waiting");
  // Simulate elevated child writing its new live PID.
  alivePids.add(9001);
  await statusFile2.write(
    JSON.stringify({
      phase: "downloading",
      version: nextVersion,
      message: "正在下载…",
      percent: 10,
      pid: 9001,
      updatedAt: new Date(clock).toISOString(),
    }),
  );
  assert.equal((await updater.status())?.phase, "downloading");
  // If elevated process also dies and grace period expires, recover to failed.
  alivePids.delete(9001);
  clock += 20_000;
  assert.equal((await updater.status())?.phase, "failed");

  // 4. UXP / legacy stuck starting file (no PID, only file mtime or old startedAt) recovers after 30s.
  const legacyDir = await staging.createFolder("comfdex-update-legacy-1011");
  const legacyStatus = await legacyDir.createFile("status.json");
  await legacyStatus.write(
    JSON.stringify({
      phase: "starting",
      version: nextVersion,
      message: "正在启动更新程序…",
    }),
  );
  const activeFile = await staging.createFile("comfdex-update-active.json");
  await activeFile.write(
    JSON.stringify({
      folder: "comfdex-update-legacy-1011",
      startedAt: new Date(clock - 35_000).toISOString(),
    }),
  );
  assert.equal((await updater.status())?.phase, "failed");

  // 5. Heartbeat-bearing active status with no updates for >= 60s recovers even without process probe (UXP).
  const uxpUpdater = new AutoUpdater(
    storage,
    { openPath: async () => "" },
    undefined,
    () => clock,
  );
  await legacyStatus.write(
    JSON.stringify({
      phase: "waiting",
      version: nextVersion,
      message: "请退出 Photoshop",
      percent: 100,
      updatedAt: new Date(clock - 65_000).toISOString(),
    }),
  );
  assert.equal((await uxpUpdater.status())?.phase, "failed");

  // 6. Corrupt active pointer does not crash status() or block relaunch.
  await activeFile.write("{broken json");
  assert.equal(await updater.status(), null);
  await updater.launch(parsed);
  assert.equal(launchCount, 3);
});
