import { test } from "node:test";
import assert from "node:assert/strict";
import { ImageCache } from "../../src/host/image-cache";
import { CloudJobs } from "../../src/host/cloud-jobs";
import { ApiDiscoveryAdapter } from "../../src/services/api-center";
import { defaultGrsService } from "../../src/services/grsai";
import { encodePng } from "../../src/core/image-input";
import { memoryFolder } from "./memory-storage";

test("image cache chooses a dedicated folder, persists its token, and clears only owned image names", async () => {
  const data = memoryFolder("PluginData"),
    selected = memoryFolder("ChosenFolder");
  const tokens = new Map<string, any>();
  const storage = {
    formats: { binary: "binary" },
    localFileSystem: {
      getDataFolder: async () => data,
      getFolder: async () => selected,
      createPersistentToken: async (folder: any) => {
        tokens.set("folder-token", folder);
        return "folder-token";
      },
      getEntryForPersistentToken: async (token: string) => tokens.get(token),
    },
  };
  const cache = new ImageCache(storage);
  assert.match((await cache.status()).path, /PluginData/);
  await cache.choose();
  assert.match((await cache.status()).path, /ChosenFolder/);
  await cache.write(
    new Uint8Array([1, 2, 3]),
    "comfdex-11111111-1111-4111-8111-111111111111-result.png",
  );
  const folder = await selected.createFolder("Comfdex图片缓存");
  const unrelated = await folder.createFile("my-photo.png");
  await unrelated.write("original");
  assert.equal((await new ImageCache(storage).status()).count, 1);
  assert.equal((await cache.clear()).removed, 1);
  assert.equal(await unrelated.read(), "original");
  await assert.rejects(cache.write(new Uint8Array(), "../image.png"), /名称/);
  assert.match((await cache.reset()).path, /PluginData/);
});

test("image cache stores, reads and clears numbered batch results without accepting arbitrary paths", async () => {
  const data = memoryFolder("BatchCacheData");
  const cache = new ImageCache({
    formats: { binary: "binary" },
    localFileSystem: { getDataFolder: async () => data },
  });
  const prefix = "comfdex-11111111-1111-4111-8111-111111111111";
  for (const index of [1, 2, 12]) {
    const name = `${prefix}-result-${index}.png`;
    await cache.write(new Uint8Array([index]), name);
    assert.deepEqual((await cache.read(name)).bytes, new Uint8Array([index]));
  }
  assert.equal((await cache.status()).count, 3);
  for (const name of [
    `../${prefix}-result-1.png`,
    `${prefix}/result-1.png`,
    `${prefix}-result-0.png`,
    `${prefix}-result-01.png`,
    `${prefix}-result-one.png`,
    `${prefix}-mask-1.png`,
  ]) {
    await assert.rejects(cache.write(new Uint8Array([1]), name), /名称/);
    await assert.rejects(cache.read(name), /名称/);
  }
  assert.equal((await cache.clear()).removed, 3);
  assert.equal((await cache.status()).count, 0);
});

test("GRS uses the documented async endpoints and supplies its built-in image catalog", async () => {
  const service = defaultGrsService();
  const calls: any[] = [];
  const adapter = new ApiDiscoveryAdapter(
    service,
    "fake-grs-key",
    ["https://grsaiapi.com"],
    async (url, init) => {
      calls.push({ url, init });
      assert.equal(
        (init?.headers as Record<string, string>).Authorization,
        "Bearer fake-grs-key",
      );
      return Response.json({ id: "task-123", status: "running" });
    },
  );
  assert.ok(
    (await adapter.listModels()).some((model) => model.id === "nano-banana-2"),
  );
  assert.equal(calls.length, 0);
  await adapter.startImage({
    modelId: "nano-banana-2",
    prompt: "A red fabric",
    aspectRatio: "3:4",
    imageSize: "2K",
  });
  assert.equal(calls[0].url, "https://grsaiapi.com/v1/api/generate");
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.replyType, "async");
  assert.equal(body.aspectRatio, "3:4");
  assert.equal(body.imageSize, "2K");
  await adapter.imageStatus("task-123");
  assert.equal(calls[1].url, "https://grsaiapi.com/v1/api/result?id=task-123");
});

test("evicted cloud images use the original file even after switching cache folders", async () => {
  const data = memoryFolder("PluginData");
  const selected = memoryFolder("NewCache");
  let tokenFolder: any;
  const cache = new ImageCache({
    formats: { binary: "binary" },
    localFileSystem: {
      getDataFolder: async () => data,
      getFolder: async () => selected,
      createPersistentToken: async (folder: any) => { tokenFolder = folder; return "test"; },
      getEntryForPersistentToken: async () => tokenFolder,
    },
  });
  const original = await cache.folder();
  const png = encodePng(new Uint8Array([13, 15, 17, 255]), 1, 1, 4);
  const adapter = {
    baseUrl: "https://test.invalid",
    startImage: async () => ({
      id: "remote",
      status: "succeeded",
      results: [{ dataUrl: "data:image/png;base64," + Buffer.from(png).toString("base64") }],
    }),
  };
  const jobs = new CloudJobs({}, cache, async () => adapter as any, undefined, 1);
  const [first] = ["a", "b", "c"].map(requestId => jobs.start({
    requestId, serviceId: "test", modelId: "test", prompt: "test", aspectRatio: "1:1", imageSize: "1K",
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(jobs.hasActive(), false);
  const name = "comfdex-" + first.id + "-cloud.png";
  await cache.choose();
  await cache.write(new Uint8Array([1, 2, 3]), name);
  assert.deepEqual((await jobs.image(first.id)).bytes, png);
  await (await original.getEntry(name)).write(new Uint8Array([3, 4, 5]).buffer);
  await assert.rejects(jobs.preview(first.id), { code: "CACHE_CHANGED" });
  jobs.clearResult();
  await assert.rejects(jobs.image(first.id), { code: "CLOUD_IMAGE" });
});

test("cloud task captures one submission, retries a failed download, caches the image, and opens it without resubmission", async () => {
  const originalFetch = globalThis.fetch;
  const png = encodePng(new Uint8Array(16).fill(255), 2, 2, 4);
  let submits = 0,
    failDownload = true,
    opens = 0,
    cached = 0;
  const jobCache = {
    write: async (bytes: Uint8Array) => {
      assert.deepEqual(bytes, png);
      cached++;
      return { name: "cached.png" };
    },
  };
  const adapter = {
    baseUrl: "https://grsaiapi.com/v1",
    startImage: async () => {
      submits++;
      return {
        id: "remote-123",
        status: "succeeded",
        results: [{ url: "https://cdn.example.invalid/result.png" }],
      };
    },
  };
  const jobs = new CloudJobs(
    {
      core: { executeAsModal: async (run: any) => run() },
      app: {
        open: async () => {
          opens++;
        },
      },
    },
    jobCache as any,
    async () => adapter as any,
  );
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), "https://cdn.example.invalid/result.png");
    assert.equal(init?.headers, undefined);
    if (failDownload) throw Error("temporary download failure");
    return new Response(png);
  };
  async function wait(status: string) {
    for (let i = 0; i < 100; i++) {
      if (jobs.get()?.status === status) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(JSON.stringify(jobs.get()));
  }
  try {
    const request = {
      requestId: "once",
      serviceId: "grsai-default",
      modelId: "nano-banana-2",
      prompt: "red",
      aspectRatio: "1:1",
      imageSize: "1K",
    };
    const first = jobs.start(request);
    assert.equal(jobs.start(request).id, first.id);
    await wait("write-pending");
    assert.equal(submits, 1);
    failDownload = false;
    await jobs.retry(first.id);
    await wait("completed");
    assert.equal(submits, 1);
    assert.equal(cached, 1);
    const preview = (await jobs.preview(first.id)).dataUrl;
    assert.deepEqual(
      new Uint8Array(Buffer.from(preview.split(",")[1], "base64")),
      png,
    );
    await jobs.open(first.id);
    assert.equal(opens, 1);
    jobs.clearResult();
    assert.equal(jobs.get()!.hasImage, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ending a stalled download aborts it and releases its slot without accepting late bytes", async () => {
  let resolveDownload!: (value: Response) => void;
  let signal: AbortSignal | undefined;
  let saved = 0;
  const adapter = {
    baseUrl: "https://test.invalid",
    startImage: async () => ({id:"remote",status:"succeeded",results:[{url:"https://test.invalid/output"}]}),
  };
  const jobs = new CloudJobs({}, {write: async () => {saved++;}} as any, async () => adapter as any, undefined, 1,
    async (_url, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(resolve => {resolveDownload = resolve;});
    });
  const job = jobs.start({requestId:"cancel-download",serviceId:"test",modelId:"model",prompt:"x",aspectRatio:"1:1",imageSize:"1K"});
  await new Promise(resolve => setImmediate(resolve));
  jobs.end(job.id);
  await new Promise(resolve => setImmediate(resolve));
  const released = !jobs.hasActive();
  resolveDownload(new Response(encodePng(new Uint8Array(4),1,1,4)));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released,true);
  assert.equal(signal?.aborted,true);
  assert.equal(jobs.get()?.status,"cancelled");
  assert.equal(saved,0);
});

test("cloud download rejects oversized headers before buffering and retries without billing another submission", async () => {
  let calls = 0, buffered = 0;
  const adapter = {
    baseUrl:"https://test.invalid",
    startImage: async () => { calls++; return {id:"remote", status:"succeeded",results:[{url:"https://test.invalid/output"}]}; },
  };
  let oversized = true;
  const jobs = new CloudJobs({}, {write: async () => ({name:"output.png"})} as any, async () => adapter as any, undefined, 1,
    async () => ({
      ok:true,headers:new Headers({"content-length":oversized ? "104857601" : "70"}),
      async arrayBuffer() {buffered++; return encodePng(new Uint8Array(4),1,1,4).buffer;},
    } as Response));
  const job = jobs.start({requestId:"size",serviceId:"test",modelId:"model",prompt:"x",aspectRatio:"1:1",imageSize:"1K"});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(buffered,0);
  assert.equal(jobs.get()?.errorCode,"OUTPUT_SIZE");
  oversized = false;
  await jobs.retry(job.id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(jobs.get()?.status,"completed");
  assert.equal(calls,1);
  assert.equal(buffered,1);
});

test("ending cloud tracking during submission drains the request without caching or reviving the job", async () => {
  let resolveSubmission: (result: any) => void = () => {};
  let cached = 0;
  const adapter = { baseUrl: "https://grsaiapi.com/v1",
    startImage: () => new Promise((resolve) => { resolveSubmission = resolve; }) };
  const jobs = new CloudJobs({}, { write: async () => { cached++; } } as any, async () => adapter as any);
  const request = { requestId: "end-during-submit", serviceId: "grsai-default", modelId: "nano-banana-2",
    prompt: "test", aspectRatio: "1:1", imageSize: "1K" };
  const job = jobs.start(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(jobs.end(job.id)!.status, "cancelling");
  assert.equal(jobs.hasActive(), true);
  assert.equal(jobs.start(request).status, "cancelling");
  resolveSubmission({ id: "mock-remote", status: "succeeded", results: [{ url: "https://unused.invalid/result.png" }] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(jobs.get()!.status, "cancelled");
  assert.equal(cached, 0);
  assert.equal(jobs.get()!.hasImage, false);
});
