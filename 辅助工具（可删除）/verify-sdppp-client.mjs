import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const origin = new URL(process.argv[2]).origin;
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const extensions = await (await fetch(`${origin}/extensions`)).json();
assert.ok(extensions.some((name) => name.endsWith("/sdppp-custom.js")));
assert.ok(!extensions.some((name) => name.includes("comfdex_workflows")));

const runtime = fileURLToPath(new URL("../Comfdex/runtime/", import.meta.url));
const systemTemp = await realpath(os.tmpdir());
const stage = await mkdtemp(path.join(systemTemp, "comfdex-verify-sdppp-"));
const mail = path.join(stage, "messages");
const token = randomUUID();
const channel = "comfdex:sdppp:v1";
await cp(runtime, stage, { recursive: true });
await mkdir(mail);
await writeFile(
  path.join(stage, "request.json"),
  JSON.stringify({ origin, token }),
);
await writeFile(path.join(stage, "lease"), "test");
const helper = spawn(path.join(stage, "ComfdexSdpppRuntime.exe"), [], {
  windowsHide: true,
});
const exited = new Promise((resolve, reject) => {
  helper.once("exit", resolve);
  helper.once("error", reject);
});
let sequence = 0;
let nativeInspections = 0;

async function waitFor(operation, description, timeout = 12000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await operation();
    if (result) return result;
    await delay(75);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function send(message) {
  const file = path.join(mail, `in-${String(++sequence).padStart(12, "0")}`);
  await writeFile(
    `${file}.json`,
    JSON.stringify({ token, channel, ...message }),
  );
  await writeFile(`${file}.ready`, "");
}

async function receive() {
  await writeFile(path.join(stage, "lease"), "test");
  const files = (await readdir(mail))
    .filter((name) => /^out-\d+\.json$/.test(name))
    .sort();
  const results = [];
  for (const name of files) {
    const file = path.join(mail, name);
    const data = JSON.parse(await readFile(file, "utf8"));
    await unlink(file);
    assert.equal(data.token, token);
    assert.equal(data.channel, channel);
    if (data.errorNotice) throw new Error(data.errorNotice);
    if (data.nativeRequest) {
      assert.equal(data.op, "sdppp.inspect");
      nativeInspections++;
      await send({
        id: data.id,
        nativeResult: true,
        ok: true,
        result: {
          uname: "Comfdex Test",
          activeDocumentID: 0,
          documents: {},
          actions: [],
        },
      });
    } else results.push(data);
  }
  return results;
}

async function call(action, payload = {}) {
  const id = randomUUID();
  await send({ id, action, payload });
  const result = await waitFor(
    async () => (await receive()).find((item) => item.id === id),
    action,
  );
  assert.ok(result.ok, `${action}: ${result.error}`);
  return result.result;
}

try {
  await waitFor(
    async () => {
      const file = await readFile(
        path.join(stage, "status.json"),
        "utf8",
      ).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      const status = file && JSON.parse(file);
      if (status?.phase === "failed") throw new Error(status.detail);
      return status?.phase === "ready";
    },
    "the WebView2 document and bundled module",
    35000,
  );
  await waitFor(
    async () => (await call("hello")).ready,
    "the SDPPP formatters",
  );
  await call("connect");
  await waitFor(async () => {
    await receive();
    return nativeInspections > 0;
  }, "the real SDPPP Socket.IO handshake");

  const canvas = {
    version: 0.4,
    last_node_id: 2,
    last_link_id: 1,
    links: [[1, 1, 0, 2, 0, "IMAGE"]],
    groups: [],
    config: {},
    extra: {},
    nodes: [
      {
        id: 1,
        type: "LoadImage",
        title: "#Source",
        pos: [0, 0],
        size: [260, 300],
        order: 0,
        flags: {},
        mode: 0,
        inputs: [],
        outputs: [
          { name: "IMAGE", type: "IMAGE", links: [1] },
          { name: "MASK", type: "MASK", links: null },
        ],
        properties: { "#sdppp_variant": "file" },
        widgets_values: ["Comfdex-test.png", "image"],
      },
      {
        id: 2,
        type: "SaveImage",
        title: "#Output",
        pos: [320, 0],
        size: [260, 300],
        order: 1,
        flags: {},
        mode: 0,
        inputs: [{ name: "images", type: "IMAGE", link: 1 }],
        outputs: [],
        properties: {},
        widgets_values: ["ComfdexTest"],
      },
    ],
  };
  const modern = {
    ...canvas,
    version: 1,
    state: { lastNodeId: 2, lastLinkId: 1, lastGroupId: 0, lastRerouteId: 0 },
    links: [
      {
        id: 1,
        origin_id: 1,
        origin_slot: 0,
        target_id: 2,
        target_slot: 0,
        type: "IMAGE",
      },
    ],
  };
  for (const graph of [canvas, modern]) {
    const snapshot = await call("load", { text: JSON.stringify(graph) });
    assert.deepEqual(snapshot.errors, []);
    assert.equal(snapshot.outputs[0].id, "2");
    const output = snapshot.nodes.find((node) => node.id === "2");
    const filename = output.widgets.find(
      (widget) => widget.value === "ComfdexTest",
    );
    await call("set", {
      revision: snapshot.revision,
      nodeId: output.id,
      index: filename.index,
      value: "ComfdexTest-Renamed",
    });
    const prepared = await call("prepare");
    assert.equal(
      prepared.prompt["2"].inputs.filename_prefix,
      "ComfdexTest-Renamed",
    );
    await call("rejected");
  }
  console.log(
    `Verified SDPPP handshake and workflow formats 0.4/1.0 through queue preparation at ${origin}.`,
  );
} finally {
  await writeFile(path.join(stage, "stop"), "");
  await Promise.race([exited, delay(5000)]);
  if (helper.exitCode === null) helper.kill();
  await exited;
  if (path.dirname(await realpath(stage)) === systemTemp)
    await rm(stage, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    });
}
