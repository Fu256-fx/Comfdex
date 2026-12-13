import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createUpdateHost,
  fixtureRelease,
  nextVersion,
} from "./update-host.mjs";

test("update host uses the pinned repository, deduplicates checks and rejects injected download URLs", async () => {
  let resolveFetch, markFetched;
  const fetched = new Promise((resolve) => {
    markFetched = resolve;
  });
  const host = await createUpdateHost({
    fetcher: async () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
        markFetched();
      }),
  });
  assert.equal(host.requests.length, 0);
  assert.equal(
    (
      await host.send("update.open", {
        target: "download",
        url: "https://evil.invalid",
      })
    ).ok,
    false,
  );
  assert.equal(host.opened.length, 0);
  const first = host.send("update.check", { repository: "evil/other" });
  const second = host.send("update.check");
  await fetched;
  resolveFetch(Response.json(fixtureRelease()));
  assert.equal((await first).result.updateAvailable, true);
  assert.equal((await second).ok, true);
  assert.equal(host.requests.length, 1);
  assert.match(host.requests[0].url, /Fu256-fx\/Comfdex\/releases\/latest$/);
  assert.equal(
    (
      await host.send("update.open", {
        target: "download",
        url: "https://evil.invalid",
      })
    ).ok,
    true,
  );
  assert.equal(
    host.opened[0],
    `https://github.com/Fu256-fx/Comfdex/releases/download/v${nextVersion}/Comfdex-${nextVersion}-PLUGINS.zip`,
  );
  host.setBrowserError("failed");
  assert.equal(
    (await host.send("update.open", { target: "release" })).error.code,
    "BROWSER_OPEN",
  );
});

test("update host clears stale downloads after a failed recheck and never offers downgrades", async () => {
  let data = fixtureRelease(),
    status = 200;
  const host = await createUpdateHost({
    fetcher: async () => Response.json(data, { status }),
  });
  await host.send("update.check");
  status = 404;
  assert.equal(
    (await host.send("update.check")).error.code,
    "UPDATE_NOT_PUBLISHED",
  );
  assert.equal(
    (await host.send("update.open", { target: "download" })).error.code,
    "UPDATE_LINK",
  );
  status = 200;
  data = fixtureRelease("0.0.1");
  assert.equal((await host.send("update.check")).result.updateAvailable, false);
  assert.equal(
    (await host.send("update.open", { target: "download" })).error.code,
    "UPDATE_LINK",
  );
  assert.equal(
    (await host.send("update.open", { target: "repository" })).ok,
    true,
  );
  assert.equal(host.opened.at(-1), "https://github.com/Fu256-fx/Comfdex");
});

test("automatic update stages the bundled helper and a pinned target, restores progress, and deduplicates launches", async () => {
  const host = await createUpdateHost({
    fetcher: async () => Response.json(fixtureRelease()),
  });
  assert.equal((await host.send("update.status")).result, null);
  assert.equal(
    (await host.send("update.install", { target: "C:\\Windows" })).error.code,
    "UPDATE_NOT_READY",
  );
  await host.send("update.check");
  const launched = await host.send("update.install", {
    target: "C:\\Windows",
    version: "99.0.0",
  });
  assert.equal(launched.result.phase, "starting");
  assert.equal(host.launched.length, 1);
  assert.match(
    host.launched[0].path,
    /comfdex-update-[a-z0-9-]+\\ComfdexUpdater\.exe$/i,
  );
  assert.match(host.launched[0].text, /不会强制关闭文档/);
  const active = JSON.parse(
    await (await host.folder.getEntry("comfdex-update-active.json")).read(),
  );
  const staged = await host.folder.getEntry(active.folder);
  const request = JSON.parse(
    await (await staged.getEntry("request.json")).read(),
  );
  assert.equal(request.target, host.plugin.nativePath);
  assert.equal(request.pluginTarget, host.plugin.nativePath);
  assert.equal(request.initiator, "plugin");
  assert.equal(request.version, nextVersion);
  assert.equal(request.protocol, 2);
  assert.equal(request.preferBundle, false);
  assert.deepEqual(
    await (await staged.getEntry("ComfdexUpdater.exe")).read(),
    new Uint8Array([77, 90, 1, 2]),
  );
  await host.send("update.install");
  assert.equal(host.launched.length, 1);
  await (
    await staged.getEntry("status.json")
  ).write(
    JSON.stringify({
      phase: "waiting",
      version: nextVersion,
      message: "请保存并退出 Photoshop。",
      percent: 100,
    }),
  );
  assert.equal((await host.send("update.status")).result.phase, "waiting");
});

test("automatic update handles denied launch and permits retry without changing plugin files", async () => {
  const host = await createUpdateHost({
    fetcher: async () => Response.json(fixtureRelease()),
  });
  await host.send("update.check");
  host.setBrowserError("denied");
  assert.equal((await host.send("update.install")).error.code, "UPDATE_LAUNCH");
  assert.equal((await host.send("update.status")).result.phase, "failed");
  host.setBrowserError("");
  assert.equal((await host.send("update.install")).ok, true);
  assert.equal(host.launched.length, 2);
});
