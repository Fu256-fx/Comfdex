import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createUpdateHost,
  fixtureRelease,
  nextVersion,
} from "./update-host.mjs";

test("update host uses the pinned repository, deduplicates checks and rejects injected download URLs", async () => {
  let resolveFetch;
  const host = await createUpdateHost({
    fetcher: async () =>
      new Promise((resolve) => {
        resolveFetch = resolve;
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
