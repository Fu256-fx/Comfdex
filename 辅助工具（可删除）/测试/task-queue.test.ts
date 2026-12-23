import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BasicJobs } from "../../src/host/basic-jobs";
import { CloudJobs, type CloudRequest } from "../../src/host/cloud-jobs";
import { ComfyClient } from "../../src/services/comfy-client";
import { AppError } from "../../src/core/errors";
import { taskPollDelay, taskSnapshots } from "../../src/core/task-snapshots";
import { encodePng } from "../../src/core/image-input";
import { decodePng } from "../../src/core/image-result";
import type { BasicJob, Bounds, DocumentRef, ApiWorkflow, TaskList, TaskStatus } from "../../src/types";

test("queue polling skips unchanged large outputs but detects session, result, progress and cloud receipt changes", () => {
  const snapshots = taskSnapshots("one");
  const list: TaskList = {
    local: [{id:"1",toolId:"workflow",message:"",status:"completed",workflowOutputs:{data:"x".repeat(100000)}}],
    cloud: [{id:"2",toolId:"cloud",message:"",status:"completed",hasImage:true}],
  };
  assert.equal(taskPollDelay(list),4000);
  const first = snapshots(list);
  assert.ok("revision" in first);
  const next = {local:list.local.map(job=>({...job})),cloud:list.cloud.map(job=>({...job}))};
  assert.deepEqual(snapshots(next,first.revision),{unchanged:true});
  assert.ok("revision" in taskSnapshots("two")(next, first.revision));
  const writing = {...next,cloud:[{...next.cloud[0],writing:true}]};
  assert.equal(taskPollDelay(writing),1000);
  const second = snapshots(writing,first.revision);
  assert.ok("revision" in second);
  const receipt = snapshots({...next,cloud:[{...next.cloud[0],returned:true}]},second.revision);
  assert.ok("revision" in receipt && receipt.cloud[0].returned);
  const changed = snapshots({...next,cloud:receipt.cloud,local:[{...next.local[0],workflowOutputs:{data:"new"}}]},receipt.revision);
  assert.ok("revision" in changed && changed.local[0].workflowOutputs?.data === "new");
  const progress = {...next,local:[{...next.local[0],status:"running" as const,progress:50}]};
  assert.equal(taskPollDelay(progress),1000);
  assert.ok("revision" in snapshots(progress,changed.revision));
});

test("queue summary ignores completed and cancelled history and prioritizes active, pending and failed messages", async () => {
  // The UI bridge registers a window message listener when first loaded.
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener() {} } });
  try {
    const { TaskProgress } = await import("../../src/ui/task-progress");
    const local = (status: TaskStatus): BasicJob => ({
      id: status, toolId: "workflow", engine: "local", status, message: "status-" + status,
    });
    const history: TaskList = {
      local: [{ ...local("cancelled"), queuePosition: 1 }],
      cloud: [{ ...local("completed"), engine: "cloud", hasImage: true }],
    };
    function render(...jobs: BasicJob[]) {
      return renderToStaticMarkup(createElement(TaskProgress, {
        tasks: { ...history, local: [...history.local, ...jobs] }, error: "", writing: [],
        notify() {}, async refresh() {}, viewCloud() {}, async writeCloud() { throw Error(); },
      }));
    }
    assert.doesNotMatch(render(), /queue-caption|排队|并行|status-/);
    const failed = local("failed"), pending = local("write-pending");
    assert.match(render(failed), /status-failed/);
    assert.match(render(failed, pending), /status-write-pending/);
    const summary = render(failed, pending, { ...local("queued"), queuePosition: 1 }, local("running"));
    for (const text of ["本地 1", "排队 1", "1 失败", "1 待处理", "status-running"])
      assert.ok(summary.includes(text), summary);
    assert.doesNotMatch(summary, /status-completed|status-cancelled/);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(condition: () => boolean) {
  for (let i = 0; i < 200 && !condition(); i++) await tick();
  assert.ok(condition(), "queue did not reach expected state");
}
const bounds = (x: number) => ({ x, y: 1, width: 1, height: 1 });
const document = (x: number): DocumentRef => ({
  id: x,
  name: "doc-" + x,
  sessionId: "session",
  width: 100,
  height: 3,
  layerIds: [1],
  selection: bounds(x),
});
const request = (id: number) => ({
  requestId: "local-" + id,
  toolId: "workflow",
  url: "http://localhost:8188",
  path: "workflow-" + id,
  profileId: "",
  fullReference: false,
  values: [],
  workflowText: JSON.stringify({
    "1": { class_type: "LoadImage", inputs: { image: "placeholder.png" } },
    "2": {
      class_type: "SaveImage",
      inputs: { images: ["1", 0], filename_prefix: "result" },
    },
  }),
  workflowInputNodes: ["1"],
  workflowOutputNode: "2",
});
const png = (id: number) => encodePng(new Uint8Array([id, 2, 3, 255]), 1, 1, 4);
const cloudRequest = (id: number) => ({
  requestId: "cloud-" + id,
  serviceId: "test",
  modelId: "model-" + id,
  prompt: String(id),
  aspectRatio: "1:1",
  imageSize: "1K",
});
const url = (id: number) =>
  "data:image/png;base64," + Buffer.from(png(id)).toString("base64");

function fixture(t: TestContext, timeoutFirst = false, interrupt = async (_id: string): Promise<{ cancelled: boolean; state?: string }> => ({ cancelled: true })) {
  const polls: string[] = [];
  let timedOut = "";
  let selection = 1,
    capturing = 0,
    maxCaptures = 0;
  const captures: number[] = [],
    writes: number[] = [],
    submits: number[] = [],
    cancels: string[] = [];
  const first = gate();
  const ps = {
    external: {
      async capture() {
        maxCaptures = Math.max(maxCaptures, ++capturing);
        const x = selection;
        captures.push(x);
        await tick();
        capturing--;
        return {
          document: document(x),
          region: bounds(x),
          image: new Uint8Array([x, 2, 3, 255]),
        };
      },
      async writeResult(_session: string, source: DocumentRef, target: Bounds) {
        assert.equal(source.id, target.x);
        writes.push(target.x);
        return target.x;
      },
    },
  };
  const mock = (
    method: Exclude<keyof ComfyClient, "baseUrl" | "clientId">,
    fn: (...args: any[]) => any,
  ) => t.mock.method(ComfyClient.prototype, method, fn);
  mock("getNodes", async () => ({}));
  mock(
    "uploadImage",
    async (bytes: Uint8Array) => decodePng(bytes).pixels[0] + ".png",
  );
  mock("submit", async (graph: ApiWorkflow, _nodes: unknown, id: string) => {
    const key = String(graph["1"].inputs.image);
    submits.push(parseInt(key));
    if (timeoutFirst && submits.length === 1) {
      timedOut = id;
      await first.wait;
      throw new AppError("COMFY_TIMEOUT", "timeout");
    }
    return { promptId: key };
  });
  mock("subscribe", () => () => {});
  mock("getOutputs", async (id: string) => {
    polls.push(id);
    if (id === timedOut) id = "1.png";
    if (id === "1.png") await first.wait;
    return [{ nodeId: "2", type: "output", filename: id, subfolder: "" }];
  });
  mock("download", async ({ filename }) => png(parseInt(filename)));
  mock("interrupt", async (id) => {
    cancels.push(id);
    return interrupt(id);
  });
  const jobs = new BasicJobs(ps, "session");
  return {
    ps,
    jobs,
    first,
    captures,
    polls,
    writes,
    submits,
    cancels,
    peak: () => maxCaptures,
    async add(x: number) {
      selection = x;
      return jobs.enqueue(request(x));
    },
  };
}

test("local enqueue freezes pixels, document and selection before FIFO execution", async (t) => {
  const f = fixture(t);
  const first = await f.add(1);
  await until(() => f.submits.length === 1);
  const second = await f.add(2);
  assert.equal((await f.add(2)).id, second.id);
  const third = await f.add(3);
  assert.deepEqual(f.captures, [1, 2, 3]);
  assert.equal(second.documentName, "doc-2");
  assert.equal(second.status, "queued");
  assert.equal(second.queuePosition, 1);
  assert.equal(third.queuePosition, 2);
  assert.match(third.message, /前方 2/);
  assert.deepEqual(f.submits, [1]);
  assert.equal(f.jobs.get()?.id, first.id);
  f.first.release();
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.submits, [1, 2, 3]);
  assert.deepEqual(f.writes, [1, 2, 3]);
  assert.equal(f.jobs.get()?.id, third.id);
  assert.ok(
    f.jobs
      .list()
      .every((item) => item.status === "completed" && !item.queuePosition),
  );
  f.jobs.clearFailed();
  assert.equal(f.jobs.get()?.id, third.id);
});

for (const state of ["finished", "not_found", undefined]) {
  test(`cancelled=false (${state}) suppresses local write without claiming backend interruption`, async (t) => {
    const f = fixture(t, false, async () => ({ cancelled: false, state }));
    const first = await f.add(1);
    await until(() => f.polls.length > 0);
    await f.add(2);
    const result = await f.jobs.cancel(first.id);
    assert.doesNotMatch(result.message, /打断已确认|已打断/);
    f.first.release();
    await until(() => !f.jobs.hasActive());
    const job = f.jobs.getById(first.id)!;
    assert.equal(job.status, "cancelled");
    assert.match(job.message, state === "finished" ? /已完成/ : state === "not_found" ? /未找到/ : /已结束或未找到/);
    assert.deepEqual(f.writes, [2]);
    assert.deepEqual(f.cancels, ["1.png"]);
  });
}

test("failed cancel permits explicit local release only after draining, without a second backend call", async (t) => {
  const f = fixture(t, false, async () => { throw new Error("offline"); });
  const first = await f.add(1);
  await until(() => f.polls.length > 0);
  const second = await f.add(2);
  assert.throws(() => f.jobs.detach(first.id), /无法结束跟踪/);
  await assert.rejects(f.jobs.cancel(first.id), /offline/);
  assert.throws(() => f.jobs.detach(first.id), /无法结束跟踪/);
  f.first.release();
  await until(() => !!f.jobs.getById(first.id)?.canDetach);
  assert.deepEqual(f.submits, [1]);
  assert.throws(() => f.jobs.detach(second.id), /无法结束跟踪/);
  const detached = f.jobs.detach(first.id);
  assert.equal(detached.status, "cancelled");
  assert.match(detached.message, /后端可能继续/);
  assert.throws(() => f.jobs.detach(first.id), /无法结束跟踪/);
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.cancels, ["1.png"]);
  assert.deepEqual(f.writes, [2]);
});

test("a failed cancel of a timed-out submission can detach while another job is active", async t => {
  const f = fixture(t, true, async () => { throw new Error("offline"); });
  const old = await f.add(1);
  f.first.release();
  await until(() => f.jobs.getById(old.id)?.status === "write-pending");
  const hold = gate();
  const write = f.ps.external.writeResult;
  f.ps.external.writeResult = async (...args) => {
    await hold.wait;
    return write(...args);
  };
  const active = await f.add(2);
  await until(() => f.jobs.getById(active.id)?.status === "writing");
  await assert.rejects(f.jobs.cancel(old.id), /offline/);
  assert.equal(f.jobs.getById(old.id)?.canDetach, true);
  assert.equal(f.jobs.detach(old.id).status, "cancelled");
  assert.equal(f.jobs.get()?.id, active.id);
  assert.equal(f.jobs.hasActive(), true);
  hold.release();
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.cancels, [old.id]);
  assert.deepEqual(f.writes, [2]);
});

test("pending cancellation skips backend and active interruption drains before advancing", async (t) => {
  const f = fixture(t);
  const first = await f.add(1);
  await until(() => !!f.jobs.get()?.accepted);
  const second = await f.add(2);
  const third = await f.add(3);
  assert.equal((await f.jobs.cancel(second.id)).status, "cancelled");
  assert.equal(
    f.jobs.list().find((item) => item.id === third.id)?.queuePosition,
    1,
  );
  assert.deepEqual(f.cancels, []);
  await f.jobs.interrupt(first.id);
  assert.deepEqual(f.cancels, ["1.png"]);
  assert.deepEqual(f.submits, [1]);
  assert.equal(f.jobs.hasActive(), true);
  f.first.release();
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.writes, [3]);
  assert.deepEqual(f.submits, [1, 3]);
  assert.deepEqual(
    f.jobs.list().map((item) => item.status),
    ["cancelled", "cancelled", "completed"],
  );
});

test("a held write survives later jobs and clearing history, retries without resubmitting", async (t) => {
  const f = fixture(t);
  const write = f.ps.external.writeResult;
  let changed = true;
  f.ps.external.writeResult = async (...args) => {
    if (args[1].id === 1 && changed)
      throw new AppError("PS_DOCUMENT_CHANGED", "changed");
    return write(...args);
  };
  const first = await f.add(1);
  await f.add(2);
  f.first.release();
  await until(() => f.jobs.get()?.status === "completed");
  assert.deepEqual(f.writes, [2]);
  f.jobs.clearFailed();
  assert.equal(f.jobs.hasActive(), true);
  assert.equal(f.jobs.list().find(job => job.id === first.id)?.status, "write-pending");
  changed = false;
  await f.jobs.retry(first.id);
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.submits, [1, 2]);
  assert.deepEqual(f.writes, [2, 1]);
});

test("rollback failure blocks queued writes, retries and new local submissions", async (t) => {
  const f = fixture(t);
  f.ps.external.writeResult = async () => {
    throw new AppError("PS_ROLLBACK", "rollback");
  };
  const first = await f.add(1);
  await f.add(2);
  f.first.release();
  await until(() => f.jobs.list()[1].status === "failed");
  assert.deepEqual(f.submits, [1]);
  assert.throws(() => f.jobs.start(request(3)), /检查回写图层/);
  await assert.rejects(f.jobs.retry(first.id), /检查回写图层/);
});

function cloudPool(ps: object, limit?: number) {
  const gates = Array.from({ length: 9 }, gate);
  const started: number[] = [],
    opened: string[] = [],
    written: number[] = [];
  let current = 0,
    peak = 0;
  const adapter = {
    baseUrl: "https://example.invalid",
    async startImage(input: CloudRequest) {
      const n = Number(input.prompt);
      if (n === -1) throw new AppError("API_CONFIG", "测试失败");
      started.push(n);
      peak = Math.max(peak, ++current);
      await gates[n].wait;
      current--;
      return {
        id: "remote-" + n,
        status: "succeeded",
        results: [{ dataUrl: url(n) }],
      };
    },
  };
  const writeGate = gate();
  const files = new Map<string, Uint8Array>();
  const reads: string[] = [];
  const pool = new CloudJobs(
    ps,
    {
      write: async (bytes: Uint8Array, name: string) => {
        files.set(name, bytes.slice());
        return { name };
      },
      readFile: async ({ name }: { name: string }) => {
        reads.push(name);
        const bytes = files.get(name);
        if (!bytes) throw new Error("missing");
        return bytes.slice();
      },
    } as any,
    async () => adapter as any,
    {
      async open(file) {
        opened.push(file.name);
      },
      async write(bytes, mime, source) {
        const n = decodePng(bytes).pixels[0];
        assert.equal(mime, "image/png");
        assert.equal(source?.document.id, n);
        written.push(n);
        await writeGate.wait;
        return { layerId: n, documentId: n, bounds: bounds(n) };
      },
    },
    limit,
  );
  return {
    pool,
    files,
    reads,
    gates,
    started,
    opened,
    written,
    writeGate,
    peak: () => peak,
    add: (id: number) =>
      pool.start(cloudRequest(id), {
        document: document(id),
        bounds: bounds(id),
      }),
  };
}

test("clearing cloud failures preserves queued, running and completed results", async (t) => {
  const c = cloudPool(fixture(t).ps, 1);
  const done = c.add(1);
  c.gates[1].release();
  c.add(-1);
  const running = c.add(2), queued = c.add(3);
  await until(() => c.pool.list()[1].status === "failed");
  c.pool.clearFailed();
  assert.deepEqual(c.pool.list().map(job => job.id), [done.id, running.id, queued.id]);
  assert.equal((await c.pool.preview(done.id)).dataUrl, url(1));
  c.gates.forEach(g => g.release());
  await until(() => !c.pool.hasActive());
});

test("four parallel cloud slots run beside local FIFO, end drains only its own slot", async (t) => {
  const f = fixture(t);
  await f.add(1);
  await until(() => !!f.jobs.get()?.accepted);
  const c = cloudPool(f.ps);
  const all = [1, 2, 3, 4, 5, 6, 7].map(c.add);
  assert.equal(c.add(2).id, all[1].id);
  await tick();
  assert.deepEqual(c.started, [1, 2, 3, 4]);
  assert.equal(all[4].queuePosition, 1);
  assert.equal(c.pool.end(all[5].id)?.status, "cancelled");
  assert.equal(c.pool.end(all[1].id)?.status, "cancelling");
  c.gates[3].release();
  await until(() => c.started.length === 5);
  assert.equal((await c.pool.preview(all[2].id)).dataUrl, url(3));
  assert.equal(c.pool.hasActive(), true);
  assert.throws(() => c.pool.clearResult(), /等待/);
  c.gates.forEach((g) => g.release());
  await until(() => !c.pool.hasActive());
  assert.equal(c.peak(), 4);
  assert.deepEqual(c.started, [1, 2, 3, 4, 5, 7]);
  assert.equal(c.pool.list()[1].status, "cancelled");
  await assert.rejects(c.pool.preview(all[1].id));
  for (const i of [1, 3, 4, 5, 7]) {
    const job = all[i - 1];
    assert.equal((await c.pool.preview(job.id)).dataUrl, url(i));
    assert.deepEqual((await c.pool.image(job.id)).bytes, png(i));
    await c.pool.open(job.id);
    assert.equal(c.opened.at(-1), "comfdex-" + job.id + "-cloud.png");
  }
  assert.deepEqual(f.writes, []);
  f.first.release();
  await until(() => !f.jobs.hasActive());
  c.pool.clearFailed();
  assert.equal((await c.pool.preview(all[2].id)).dataUrl, url(3));
  c.writeGate.release();
  assert.equal((await c.pool.writeSelection(all[2].id, "paste", "session")).layerId, 3);
});

test("old cloud images reload once per concurrent read and reject changed cache bytes before Photoshop write", async (t) => {
  const c = cloudPool(fixture(t).ps);
  const [old, recent, latest] = [1, 2, 3].map(c.add);
  c.gates.forEach(g => g.release());
  await until(() => !c.pool.hasActive());
  await c.pool.image(recent.id);
  await c.pool.image(latest.id);
  assert.deepEqual(c.reads, []);
  const [preview, image] = await Promise.all([c.pool.preview(old.id), c.pool.image(old.id)]);
  const file = "comfdex-" + old.id + "-cloud.png";
  assert.deepEqual(c.reads, [file]);
  assert.equal(preview.dataUrl, url(1));
  assert.deepEqual(image.bytes, png(1));
  c.files.get(file)![30] ^= 1;
  c.writeGate.release();
  await assert.rejects(c.pool.writeSelection(old.id, "paste", "session"), /已更改/);
  assert.deepEqual(c.written, []);
  c.files.set(file, png(1));
  await c.pool.writeSelection(old.id, "paste", "session");
  assert.deepEqual(c.written, [1]);
  assert.deepEqual(c.started, [1, 2, 3]);
});

test("stopping Work while a cloud write waits for Photoshop prevents a late paste", async t => {
  const c = cloudPool(fixture(t).ps);
  const [first, second] = [1, 2].map(c.add);
  c.gates.forEach(g => g.release());
  await until(() => !c.pool.hasActive());
  const busy = c.pool.writeSelection(first.id, "paste1", "session");
  await until(() => c.written.length === 1);
  const controller = new AbortController();
  const paste = c.pool.writeSelection(second.id, "paste2", "session", false, controller.signal);
  controller.abort();
  c.writeGate.release();
  await busy;
  await assert.rejects(paste, {code:"CHAT_STOPPED"});
  assert.deepEqual(c.written, [1]);
  await c.pool.writeSelection(second.id, "manual", "session");
  assert.deepEqual(c.written, [1, 2]);
});

test("local and cloud writes share one Photoshop lane and per-image receipts", async (t) => {
  const f = fixture(t);
  await f.add(1);
  const c = cloudPool(f.ps, 1);
  const a = c.add(1),
    b = c.add(2);
  c.gates[1].release();
  c.gates[2].release();
  await until(() => !c.pool.hasActive());
  assert.equal(c.peak(), 1);
  const write = (id: string) =>
    c.pool.writeSelection(id, "one-click", "session");
  const results = Promise.all([write(a.id), write(b.id), write(a.id)]);
  await until(() => c.written.length === 1);
  f.first.release();
  await until(() => f.jobs.get()?.status === "writing");
  await tick();
  assert.equal(c.pool.hasActive(), true);
  c.pool.clearFailed();
  assert.equal(c.pool.list().length, 2);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(c.written, [1]);
  c.writeGate.release();
  assert.deepEqual(
    (await results).map((r) => r.layerId),
    [1, 2, 1],
  );
  assert.equal((await write(b.id)).layerId, 2);
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(c.written, [1, 2]);
  assert.deepEqual(f.writes, [1]);
  assert.equal(c.pool.hasActive(), false);
});

test("simultaneous captures are serialized and history retains twenty terminal jobs", async (t) => {
  const f = fixture(t);
  f.first.release();
  await Promise.all(
    Array.from({ length: 22 }, (_, i) => f.jobs.enqueue(request(i))),
  );
  assert.equal(f.peak(), 1);
  await until(() => !f.jobs.hasActive());
  assert.equal(f.jobs.list().length, 20);
  assert.equal(f.jobs.list()[0].requestId, "local-2");
});

test("retrying an old local job after 20 newer completions keeps the recovered result", async t => {
  const f = fixture(t, true);
  const first = await f.add(1);
  f.first.release();
  for (let i = 2; i <= 21; i++) await f.add(i);
  await until(() => f.writes.length === 20);
  await f.jobs.retry(first.id);
  await until(() => !f.jobs.hasActive());
  assert.equal(f.jobs.list().length, 20);
  assert.equal(f.jobs.getById(first.id)?.status, "completed");
  assert.equal(f.jobs.get()?.id, first.id);
});

test("a slow cloud result remains available after 20 later submissions finish first", async t => {
  const c = cloudPool(fixture(t).ps);
  const first = c.add(1);
  c.gates[2].release();
  for (let i = 0; i < 20; i++) c.pool.start({ ...cloudRequest(2), requestId: "fast-" + i });
  await until(() => c.pool.list().filter(j => j.status === "completed").length === 20);
  c.gates[1].release();
  await until(() => !c.pool.hasActive());
  assert.equal(c.pool.list().length, 20);
  assert.equal((await c.pool.preview(first.id)).dataUrl, url(1));
});

test("timeout recovery polls the original prompt while the next local job runs normally", async (t) => {
  const f = fixture(t, true);
  const first = await f.add(1);
  await f.add(2);
  f.first.release();
  await until(() => f.jobs.get()?.status === "completed");
  assert.equal(f.jobs.list()[0].promptId, first.id);
  assert.equal(f.jobs.list()[0].status, "write-pending");
  await f.jobs.retry(first.id);
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.submits, [1, 2]);
  assert.deepEqual(f.polls, ["2.png", first.id]);
  assert.deepEqual(f.writes, [2, 1]);
});

test("invalid queued snapshot fails immediately, frees its place and leaves the worker alone", async (t) => {
  const f = fixture(t);
  const active = await f.add(1);
  await until(() => !!f.jobs.get()?.accepted);
  const broken = await f.jobs.enqueue({
    ...request(2),
    workflowInputNodes: ["missing"],
  });
  assert.equal(broken.status, "failed");
  assert.equal(broken.queuePosition, undefined);
  f.jobs.clearFailed();
  assert.deepEqual(f.jobs.list().map(job => job.id), [active.id]);
  assert.equal((await f.add(3)).queuePosition, 1);
  assert.equal(f.jobs.get()?.id, active.id);
  f.first.release();
  await until(() => !f.jobs.hasActive());
  assert.deepEqual(f.captures, [1, 3]);
  assert.deepEqual(f.submits, [1, 3]);
});
