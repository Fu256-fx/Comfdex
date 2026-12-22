import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareGlowPreview } from "../../src/host/glow-preview";
import {
  buildGlowSubmitGraph,
  glowConfigFromNode,
  readGlowGraph,
  thresholdPosition,
  thresholdAt,
  clampGlowConfig,
  GLOW_PARAMETERS,
  GLOW_PRESETS,
  resolveGlowLights,
  type DecodedGlowPasses,
} from "../../src/ui/glow-preview";
import type { ApiWorkflow, NodeCatalog } from "../../src/types";
import type { ComfyClient } from "../../src/services/comfy-client";

test("glow preview requests only RGB, camera depth and normals", async () => {
  const names: string[] = [];
  const catalog = Object.fromEntries(
    [
      "LoadMoGeModel",
      "ComfdexLoadImage16",
      "ComfdexSaveImage16",
      "ComfdexGlowPrepare",
      "ComfdexCinematicGlow",
    ].map((k) => [k, {}]),
  ) as NodeCatalog;
  const client = {
    submit: async (graph: ApiWorkflow) => {
      const node = Object.values(graph).find(
        (n) => n.class_type === "ComfdexGlowPrepare",
      )!;
      assert.deepEqual(Object.keys(node.inputs).sort(), [
        "analysis_mp",
        "image",
        "moge_model",
      ]);
      assert.equal(graph["1"].inputs.image, "master.png");
      return { promptId: "preview" };
    },
    getOutputs: async () => [{}],
    getGlowNode: async () => ({
      cache_key: "a".repeat(64),
      meta: { width: 10000, height: 10000 },
    }),
    getGlowPass: async (_: string, name: string) => {
      names.push(name);
      return new Uint8Array([1]);
    },
  };
  const result = await prepareGlowPreview(
    client as unknown as ComfyClient,
    "master.png",
    16,
    {},
    catalog,
  );
  assert.deepEqual(names, ["rgb", "depth", "normal"]);
  assert.equal(result.width, 10000);
});

test("Studio submission keeps original dimensions and serializes all six sliders with tint", () => {
  assert.deepEqual(Object.keys(GLOW_PRESETS), [
    "cinematic",
    "pro_mist",
    "film_halation",
    "atmospheric",
  ]);
  assert.deepEqual(Object.keys(GLOW_PARAMETERS), [
    "exposure",
    "threshold",
    "radius",
    "falloff",
    "spatial_depth",
    "halation",
  ]);
  const graph: ApiWorkflow = {
    "1": { class_type: "ComfdexLoadImage16", inputs: { image: "" } },
    "3": { class_type: "ComfdexGlowPrepare", inputs: { image: ["1", 0] } },
    "4": {
      class_type: "ComfdexCinematicGlow",
      inputs: { image: ["1", 0], glow_context: ["3", 0] },
    },
    "17": { class_type: "ComfdexSaveImage16", inputs: { images: ["4", 0] } },
  };
  const config = clampGlowConfig(
    { exposure: 3, glow_tint: "#cde4ff" },
    "pro_mist",
  );
  const bounds = { x: 0, y: 0, width: 7200, height: 4800 };
  const job = buildGlowSubmitGraph(
    { graph, input: "1", prepare: "3", glow: "4", output: "17" },
    {
      image: "master.png",
      bounds,
      document: {
        ...bounds,
        id: 123,
        sessionId: "s",
        name: "photo",
        layerIds: [1],
      },
      noSelection: true,
      bitDepth: 16,
    },
    { preset: "pro_mist", config },
  );
  assert.equal(job["1"].inputs.image, "master.png");
  assert.equal(graph["1"].inputs.image, "");
  assert.equal(job["4"].inputs.exposure, 2.5);
  assert.equal(job["4"].inputs.radius, 72);
  assert.deepEqual(JSON.parse(String(job["4"].inputs.glow_config)), config);
  assert.equal(job["17"].inputs.output_format, "png16");
  assert.deepEqual(job["17"].inputs.images, ["4", 0]);
  assert.equal(config.halation, 0);
  for (const preset of Object.keys(GLOW_PRESETS) as (keyof typeof GLOW_PRESETS)[]) {
    assert.equal(clampGlowConfig({ halation: 0.9 }, preset).halation, 0);
  }
});

test("V2 studio separates automatic sources, positive pins and exclusions", () => {
  const depth = {
    width: 2,
    height: 1,
    channels: 1,
    data: new Float32Array([0.2, 0.6]),
    bitDepth: 16,
  };
  const d: DecodedGlowPasses = {
    sourceWidth: 2,
    sourceHeight: 1,
    warnings: [],
    depth,
    normal: depth,
    rgb: {
      ...depth,
      channels: 3,
      data: new Float32Array([0.9, 0.8, 0.7, 0.1, 0.2, 0.3]),
    },
    lights: [[0.2, 0.4, 0.2, 0.7, 1, 1, 1, 0.6]],
  };
  const cfg = clampGlowConfig({
    source_mode: "lamps",
    volume: 4,
    surface: -1,
    dispersion: 0.3,
  });
  assert.equal(cfg.version, 2);
  assert.equal(cfg.volume, 1);
  assert.equal(cfg.surface, 0);
  assert.equal(resolveGlowLights(d, clampGlowConfig({})).length, 0);
  assert.equal(resolveGlowLights(d, cfg).length, 1);
  assert.equal(
    resolveGlowLights(d, { ...cfg, pins: [[0.2, 0.4, -1]] }).length,
    0,
  );
  assert.equal(
    resolveGlowLights(d, { ...cfg, pins: [[0.7, 0.6, 1]] })[0][0],
    0.7,
  );
  assert.deepEqual(clampGlowConfig({ pins: [[0.5, 2, 1]] }).pins, []);
});

test("Lens workflow opens the live studio and keeps direct parameters and lamp pins on submission", () => {
  const workflow: ApiWorkflow = {
    "1": { class_type: "ComfdexLoadImage16", inputs: { image: "" } },
    "3": { class_type: "ComfdexGlowPrepare", inputs: { image: ["1", 0] } },
    "4": {
      class_type: "CinematicLensGlow",
      inputs: {
        image: ["1", 0],
        glow_context: ["3", 0],
        source_mode: "原图高光",
        lens_model: "复古电影镜头",
        exposure: 1.05,
        radius: 192,
        threshold: 0.0005,
        surface: 0.35,
        spatial_depth: 0.65,
        dispersion: 0.4,
        glow_tint: "#ffffff",
      },
    },
    "17": { class_type: "ComfdexSaveImage16", inputs: { images: ["4", 0] } },
  };
  const info = readGlowGraph({
    workflow,
    descriptor: {
      preview: {
        version: 1,
        module: "glow",
        inputNode: "1",
        effectNode: "4",
        outputNode: "17",
      },
    },
  });
  const config = glowConfigFromNode(info.graph[info.glow]);
  assert.equal(config.lens_model, "vintage");
  assert.equal(config.threshold, 0.0005);
  assert.equal(config.volume, 0.29);
  assert.equal(config.halation, 0);
  for (const v of [0, 0.0001, 0.0005, 0.001, 0.01, 0.05, 0.4, 1, 2])
    assert.equal(thresholdAt(thresholdPosition(v)), v);
  const bounds = { x: 0, y: 0, width: 500, height: 800 };
  const capture = {
    image: "master.png",
    bounds,
    document: {
      ...bounds,
      id: 2,
      sessionId: "session",
      name: "test",
      layerIds: [1],
    },
    noSelection: true,
  };
  const job = buildGlowSubmitGraph(info, capture, {
    preset: "cinematic",
    config: { ...config, lens_model: "cine" },
  });
  assert.equal(job["4"].class_type, "CinematicLensGlow");
  assert.equal(job["4"].inputs.lens_model, "现代电影镜头");
  assert.equal(job["4"].inputs.glow_config, undefined);
  const lamp = buildGlowSubmitGraph(info, capture, {
    preset: "cinematic",
    config: { ...config, source_mode: "lamps", pins: [[0.3, 0.6, 1]] },
  });
  assert.equal(lamp["4"].class_type, "ComfdexCinematicGlow");
  const saved = JSON.parse(String(lamp["4"].inputs.glow_config));
  assert.equal(saved.lens_model, "vintage");
  assert.deepEqual(saved.pins, [[0.3, 0.6, 1]]);
  assert.equal(workflow["4"].inputs.lens_model, "复古电影镜头");
});
