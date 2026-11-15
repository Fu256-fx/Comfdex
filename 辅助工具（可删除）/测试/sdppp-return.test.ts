import { test } from "node:test";
import assert from "node:assert/strict";
import { BasicJobs } from "../../src/host/basic-jobs";
import { encodePng } from "../../src/core/image-input";
import { bindCapturedInput } from "../../src/core/workflow-document";

async function until(check: () => boolean) {
  for (let index = 0; index < 200 && !check(); index++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "task did not reach expected state");
}

function fixture() {
  const area = { x: 3, y: 2, width: 4, height: 2 };
  const source = {
    id: 7,
    sessionId: "session",
    name: "original",
    width: 20,
    height: 10,
    layerIds: [1],
  };
  const layer = { id: 1 };
  const doc: any = {
    id: 7,
    title: "original",
    width: 20,
    height: 10,
    layers: [layer],
    activeLayers: [layer],
    selection: { bounds: { left: 10, top: 7, right: 11, bottom: 8 } },
    createLayer: async () => ({ id: 2 }),
  };
  const writes: any[] = [];
  const ps = {
    app: { documents: [doc], activeDocument: doc },
    core: {
      executeAsModal: async (fn: any) =>
        fn({
          hostControl: {
            suspendHistory: async () => 1,
            resumeHistory: async () => {},
          },
        }),
    },
    imaging: {
      getPixels: async () => {
        throw Error("must not reread changed PS selection");
      },
      createImageDataFromBuffer: async (pixels: Uint8Array, options: any) => ({
        pixels,
        ...options,
        dispose() {},
      }),
      putPixels: async (options: any) => {
        writes.push(options);
      },
    },
  };
  const graph = bindCapturedInput(
    {
      "1": { class_type: "LoadImage", inputs: { image: "old.png" } },
      "2": {
        class_type: "SaveImage",
        inputs: { images: ["1", 0], filename_prefix: "original" },
      },
    },
    "1",
    "image",
    {
      image: "primary.png",
      bounds: area,
      document: source,
      noSelection: false,
    },
  );
  const request = {
    requestId: "aligned",
    toolId: "workflow",
    url: "http://localhost:8188",
    path: "",
    profileId: "",
    fullReference: false,
    values: [],
    losslessWorkflow: true,
    workflowOutputNode: "2",
    workflowPrimaryInputNode: "1",
    workflowText: JSON.stringify(graph),
  };
  const pixels = new Uint8Array([100, 150, 200, 64, 80, 70, 60, 128]);
  let output = encodePng(pixels, 2, 1, 4);
  let historyGate: Promise<void> | undefined,
    submitGate: Promise<void> | undefined;
  let failCancel = false;
  let submissions = 0,
    histories = 0;
  let submitted: any;
  const cancels: string[] = [];
  const fetcher = async (url: any, init: any) => {
    const path = String(url);
    if (path.endsWith("/object_info"))
      return Response.json({
        LoadImage: {
          input: { required: { image: ["STRING"] } },
          output: ["IMAGE"],
        },
        GetImageSize: {
          input: { required: { image: ["IMAGE"] } },
          output: ["INT", "INT"],
        },
        ImageScale: {
          input: {
            required: {
              image: ["IMAGE"],
              upscale_method: [["lanczos"]],
              width: ["INT"],
              height: ["INT"],
              crop: [["disabled"]],
            },
          },
          output: ["IMAGE"],
        },
        SaveImage: {
          input: {
            required: { images: ["IMAGE"], filename_prefix: ["STRING"] },
          },
          output_node: true,
        },
      });
    if (path.endsWith("/prompt")) {
      submissions++;
      submitted = JSON.parse(init.body);
      await submitGate;
      return Response.json({ prompt_id: "returned-id" });
    }
    if (path.endsWith("/cancel")) {
      cancels.push(path);
      if (failCancel) return new Response("unavailable", { status: 503 });
      return Response.json({ cancelled: true });
    }
    if (path.includes("/history/")) {
      histories++;
      await historyGate;
      return Response.json({
        "returned-id": {
          status: { completed: true, status_str: "success" },
          outputs: {
            "2": {
              images: [{ filename: "test.png", subfolder: "", type: "output" }],
            },
          },
        },
      });
    }
    if (path.includes("/view?")) return new Response(output);
    throw Error(`unexpected ${path}`);
  };
  return {
    area,
    source,
    doc,
    ps,
    graph,
    request,
    pixels,
    writes,
    fetcher,
    cancels,
    submissions: () => submissions,
    submitted: () => submitted,
    histories: () => histories,
    setOutput: (bytes: Uint8Array) => {
      output = bytes;
    },
    setHistoryGate: (gate: Promise<void>) => {
      historyGate = gate;
    },
    setSubmitGate: (gate: Promise<void>) => {
      submitGate = gate;
    },
    failCancel: (fail: boolean) => {
      failCancel = fail;
    },
  };
}

async function withFixture(
  run: (f: ReturnType<typeof fixture>) => Promise<void>,
) {
  const originalFetch = globalThis.fetch,
    originalSocket = globalThis.WebSocket;
  const f = fixture();
  globalThis.fetch = f.fetcher;
  globalThis.WebSocket = class {
    close() {}
  } as any;
  try {
    await run(f);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalSocket;
  }
}

test("SDPPP single returns restore captured size and origin without applying a later selection mask", () =>
  withFixture(async (f) => {
    const jobs = new BasicJobs(f.ps, "session");
    const canvas = {
      nodes: [{ id: 1, type: "LoadImage" }],
      links: [],
      extra: { original: true },
    };
    jobs.start({ ...f.request, workflowCanvasText: JSON.stringify(canvas) });
    await until(() => jobs.get()?.status === "completed");
    const write = f.writes[0];
    assert.deepEqual(write.targetBounds, { left: 3, top: 2 });
    assert.deepEqual([write.imageData.width, write.imageData.height], [4, 2]);
    assert.equal(write.imageData.pixels[3], 64);
    assert.equal(write.imageData.pixels.at(-1), 128);
    assert.deepEqual(f.submitted().prompt.comfdex_return_size.inputs.image, [
      "1",
      0,
    ]);
    assert.deepEqual(f.submitted().prompt["2"].inputs.images, [
      "comfdex_return_image",
      0,
    ]);
    assert.deepEqual(f.submitted().extra_data.extra_pnginfo.workflow, canvas);
  }));

test("SDPPP equal-size output retains every RGBA byte including transparent RGB", () =>
  withFixture(async (f) => {
    const pixels = Uint8Array.from({ length: 32 }, (_, i) =>
      i % 4 === 3 ? 0 : i * 7,
    );
    f.setOutput(encodePng(pixels, 4, 2, 4));
    const jobs = new BasicJobs(f.ps, "session");
    jobs.start(f.request);
    await until(() => jobs.get()?.status === "completed");
    assert.deepEqual(f.writes[0].imageData.pixels, pixels);
  }));

test("SDPPP rejects capture metadata from another document, size, session or filename before submitting", async () => {
  for (const change of ["document", "size", "session", "image"])
    await withFixture(async (f) => {
      if (change === "document") f.doc.id++;
      if (change === "size") f.doc.width++;
      if (change === "session")
        f.graph["1"]._meta!.comfdex_source!.document!.sessionId = "old";
      if (change === "image") f.graph["1"].inputs.image = "changed.png";
      const jobs = new BasicJobs(f.ps, "session");
      jobs.start({ ...f.request, workflowText: JSON.stringify(f.graph) });
      await until(() => jobs.get()?.status === "failed");
      assert.match(jobs.get()!.message, /重新取图/);
      assert.equal(f.submissions(), 0);
      assert.equal(f.writes.length, 0);
    });
});

test("failed backend interruption immediately blocks writeback and permits targeted cancellation retry", () =>
  withFixture(async (f) => {
    let release!: () => void;
    f.setHistoryGate(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    f.failCancel(true);
    const jobs = new BasicJobs(f.ps, "session");
    const job = jobs.start(f.request);
    await until(() => f.histories() > 0);
    await assert.rejects(jobs.interrupt(job.id), /503/);
    assert.equal(jobs.canWriteSdppp(), false);
    assert.equal(jobs.get()?.cancelFailed, true);
    release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(f.writes.length, 0);
    assert.equal(jobs.get()?.status, "cancelling");
    await assert.rejects(jobs.retry(job.id), /没有可重试/);
    f.failCancel(false);
    await jobs.interrupt(job.id);
    assert.equal(jobs.get()?.status, "cancelled");
    assert.equal(jobs.get()?.cancelFailed, false);
    assert.equal(f.cancels.length, 2);
  }));

test("cancel during submission also targets the actual late acknowledgement and never writes output", () =>
  withFixture(async (f) => {
    let release!: () => void;
    f.setSubmitGate(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const jobs = new BasicJobs(f.ps, "session");
    const job = jobs.start(f.request);
    await until(() => f.submissions() === 1);
    await jobs.interrupt(job.id);
    release();
    await until(() => jobs.get()?.status === "cancelled");
    assert.equal(f.cancels.length, 2);
    assert.ok(f.cancels.at(-1)?.endsWith("/returned-id/cancel"));
    assert.equal(f.writes.length, 0);
  }));
