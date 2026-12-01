import { test } from "node:test";
import assert from "node:assert/strict";
import { JobProgress } from "../../src/services/job-progress";
import { ComfyClient } from "../../src/services/comfy-client";
import { restoreState, defaultState, patchState } from "../../src/core/config";

test("region stage progress is monotonic and internal VAE bars cannot finish sampling early", () => {
  const progress = new JobProgress({
    "30": { class_type: "ComfdexSelectionRegion", inputs: {} },
  });
  const event = { promptId: "own", node: "30" };
  progress.update({ ...event, type: "executing" });
  const first = progress.update({
    ...event,
    type: "comfdex_progress",
    fraction: 0.1,
    phase: "VAE 编码",
  });
  assert.equal(first.progressPhase, "VAE 编码");
  assert.equal(
    progress.update({ ...event, type: "progress", value: 12, max: 12 })
      .progress,
    first.progress,
  );
  assert.equal(
    progress.update({ ...event, type: "comfdex_progress", fraction: 0 })
      .progress,
    first.progress,
  );
  assert.equal(
    progress.update({ ...event, type: "comfdex_progress", fraction: 1 })
      .progress,
    90,
  );
});

test("interrupt uses only the owned prompt's targeted atomic cancel endpoint", async () => {
  const requests: string[] = [];
  const id = "11111111-1111-4111-8111-111111111111";
  const client = new ComfyClient(
    "http://localhost:8189",
    "own",
    async (url) => {
      requests.push(url);
      return Response.json(
        url.endsWith("/prompt") ? { prompt_id: id } : { cancelled: true },
      );
    },
  );
  await assert.rejects(client.interrupt("foreign"), /本客户端/);
  assert.equal(requests.length, 0);
  await client.submit(
    { "1": { class_type: "Output", inputs: {} } },
    { Output: { input: { required: {} }, output_node: true } },
    id,
  );
  assert.equal((await client.interrupt(id)).cancelled, true);
  assert.equal(requests.at(-1), `http://localhost:8189/api/jobs/${id}/cancel`);
  assert.equal(
    requests.some((url) => url.endsWith("/interrupt")),
    false,
  );
});

test("older backends fall back only on missing cancel APIs and include client ownership", async () => {
  for (const status of [404, 405, 500]) {
    const requests: { url: string; body: any }[] = [];
    const client = new ComfyClient(
      "http://localhost:8188",
      "own",
      async (url, init) => {
        requests.push({
          url,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        if (url.endsWith("/prompt"))
          return Response.json({ prompt_id: "own-task" });
        if (url.includes("/api/jobs/"))
          return new Response("missing", { status });
        return Response.json({ cancelled: true, state: "running" });
      },
    );
    await client.submit(
      { "1": { class_type: "Output", inputs: {} } },
      { Output: { output_node: true } },
    );
    if (status === 500) {
      await assert.rejects(client.interrupt("own-task"), /HTTP 500/);
      assert.equal(requests.length, 2);
    } else {
      assert.equal((await client.interrupt("own-task")).cancelled, true);
      assert.deepEqual(requests.at(-1), {
        url: "http://localhost:8188/comfdex/jobs/own-task/cancel",
        body: { client_id: "own" },
      });
    }
    assert.equal(
      requests.some((item) => item.url.endsWith("/interrupt")),
      false,
    );
  }
});

test("grid repair stays enabled in the background and the saved sound preference survives restoration", () => {
  const initial = defaultState();
  assert.equal(initial.config.repairGrid, true);
  assert.equal(initial.config.completionSound, true);
  initial.config.repairGrid = false;
  initial.config.completionSound = false;
  assert.equal(restoreState(initial).config.repairGrid, true);
  assert.equal(restoreState(initial).config.completionSound, false);
});

test("completion volume defaults to full for existing settings and preserves zero", () => {
  const existing = defaultState();
  delete existing.config.completionSoundVolume;
  assert.equal(restoreState(existing).config.completionSoundVolume, 100);

  const quiet = patchState(existing, { config: { completionSoundVolume: 27 } });
  assert.equal(restoreState(quiet).config.completionSoundVolume, 27);
  const muted = patchState(quiet, { config: { completionSoundVolume: 0 } });
  assert.equal(restoreState(muted).config.completionSoundVolume, 0);

  for (const [input, expected] of [
    [-5, 0],
    [25.6, 26],
    [150, 100],
    [NaN, 100],
  ]) {
    assert.equal(
      patchState(existing, { config: { completionSoundVolume: input } }).config
        .completionSoundVolume,
      expected,
    );
  }
});
