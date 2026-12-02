import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkForUpdate,
  hasAutoUpdatePackage,
  isNewerVersion,
  parseUpdateRelease,
  PLUGIN_VERSION,
  repositoryUrl,
  stableVersion,
  UPDATE_REPOSITORY,
} from "../../src/core/updates";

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
  assert.equal(result.bundleAssetName, `Comfdex-${nextVersion}-Windows-Update.zip`);
  assert.equal(result.desktopInstallerName, `Comfdex-Desktop-${nextVersion}-Windows-x64.exe`);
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
  const result = await checkForUpdate(async (url, init) => {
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
  });
  assert.equal(calls, 1);
  assert.equal(result.latestVersion, nextVersion);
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
