import { AppError, readableError } from "../core/errors";
import {
  naturalColorMessage,
  naturalColorSummary,
} from "../core/natural-color";
import type {
  NaturalColorResult,
  ResultLayerInput,
  ResultWriteOptions,
  NaturalColorReference,
} from "../core/natural-color";
import { normalizeComfyUrl } from "../core/config";
import { parseWorkflow, parseWorkflowJson } from "../core/workflows";
import { createUuid } from "../core/id";
import {
  captureBounds,
  defaultImageInput,
  to8BitPixels,
} from "../core/image-input";
import { decodePng, prepareResult, type RgbaImage } from "../core/image-result";
import { extractScreenLayer } from "../core/layer-extract";
import { outpaintMask } from "../core/outpaint-mask";
import {
  restoreWorkflowOutputSize,
  upgradeRelightGraphTo16Bit,
} from "../core/workflow-output-size";
import {
  bindCapturedInput,
  declaredWorkflowControls,
  hasMissingOutfitReference,
  parseWorkflowDocument,
  prepareBasicWorkflow,
  PS_BLEND_MODES,
  selectWorkflowProfile,
  updateWorkflowInput,
} from "../core/workflow-document";
import { ComfyClient } from "../services/comfy-client";
import { JobProgress } from "../services/job-progress";
import { tools } from "../ui/catalog";
import { inspectDocument, readInput, uploadCapture } from "./images";
import type { PixelCapture } from "./images";
import { writeResult, writeResultLayers } from "./write-result";
import type { ImageCache } from "./image-cache";
import type {
  ApiWorkflow,
  BasicJob,
  BasicJobRequest,
  Bounds,
  NodeCatalog,
  GeneratedAsset,
  PsBlendMode,
  WorkflowOutputLayerSpec,
} from "../types";

import { checkRollback, withPhotoshop } from "./photoshop-queue";

type ColorOptions = () => Promise<boolean | ResultWriteOptions>;
interface NativeJobContext {
  capture?: Pick<PixelCapture, "document" | "region">;
  naturalColor: boolean;
}
const finished = (job: BasicJob) =>
  ["completed", "cancelled", "failed"].includes(job.status);

export class BasicJobs {
  private entries = new Map<string, LocalJob>();
  private pending: LocalJob[] = [];
  private active?: LocalJob;
  private latest?: LocalJob;
  private completionOrder = 0;

  constructor(
    private photoshop: any,
    private sessionId: string,
    private cache?: ImageCache,
    private naturalColorEnabled?: ColorOptions,
  ) {}

  get(): BasicJob | null {
    const entry = this.active ?? this.pending[0] ?? this.latest;
    return entry?.get() ?? this.list().pop() ?? null;
  }
  list() {
    return Array.from(this.entries.values(), (entry) => entry.get());
  }
  hasActive() {
    return (
      !!this.active ||
      [...this.entries.values()].some(
        (entry) => entry.capturing || !finished(entry.job),
      )
    );
  }
  clearFailed() {
    for (const [id, entry] of this.entries) {
      if (entry.job.status !== "failed" || entry.capturing) continue;
      this.entries.delete(id);
      if (entry === this.latest) this.latest = undefined;
    }
  }
  private trimHistory(keep: number) {
    const done = [...this.entries.values()].filter(
      (entry) => entry !== this.active && !entry.capturing && finished(entry.job) && entry.job.status !== "failed",
    ).sort((a, b) => a.completedAtOrder - b.completedAtOrder);
    for (const entry of done.slice(0, Math.max(0, done.length - keep))) {
      this.entries.delete(entry.job.id);
      if (entry === this.latest) this.latest = undefined;
    }
  }
  canWriteSdppp() {
    return !!this.sdpppOwner();
  }
  sdpppOwner() {
    return this.active?.canWriteSdppp() ? this.active.job.id : undefined;
  }
  recordNaturalColor(result: NaturalColorResult) {
    this.active?.recordNaturalColor(result);
  }

  // Synchronous callers can observe/cancel validation. RPC callers wait only
  // for the snapshot, even when another prompt is still running.
  start(request: BasicJobRequest) {
    return this.add(request).get();
  }
  async enqueue(request: BasicJobRequest) {
    const entry = this.add(request);
    await entry.ready;
    return entry.get();
  }
  async enqueueNative(request: BasicJobRequest, context: NativeJobContext) {
    const entry = this.add(request, context);
    await entry.ready;
    return entry.get();
  }
  getById(id: string) {
    return this.entries.get(id)?.get();
  }
  private add(request: BasicJobRequest, native?: NativeJobContext) {
    for (const entry of this.entries.values())
      if (request.requestId === entry.job.requestId) return entry;
    checkRollback(this.photoshop);
    const entry = new LocalJob(
      this.photoshop,
      this.sessionId,
      this.cache,
      this.naturalColorEnabled,
      native,
    );
    entry.prepare(request);
    this.entries.set(entry.job.id, entry);
    this.pending.push(entry);
    this.drain();
    void entry.ready.then(() => {
      if (finished(entry.job)) this.removePending(entry);
      this.trimHistory(20);
    });
    return entry;
  }
  private removePending(entry: LocalJob) {
    this.pending = this.pending.filter((item) => item !== entry);
    this.drain();
  }
  private drain() {
    if (!this.active && this.pending.length) {
      const entry = this.pending.shift()!;
      this.active = entry;
      delete entry.job.queuePosition;
      void entry.execute().finally(() => {
        // Keep ownership until retry or explicit release after local work drains.
        if (!entry.job.cancelFailed) this.release(entry);
      });
    }
    this.pending.forEach(({ job }, index) => {
      if (finished(job)) return;
      job.status = "queued";
      job.queuePosition = index + 1;
      job.message = "排队中（前方 " + job.queuePosition + " 个任务）";
    });
  }
  private release(entry: LocalJob) {
    if (entry !== this.active) return;
    this.active = undefined;
    this.latest = entry;
    entry.completedAtOrder = ++this.completionOrder;
    this.trimHistory(20);
    this.drain();
  }
  interrupt(id: string) {
    return this.cancel(id);
  }
  private finishCancellation(entry: LocalJob) {
    if (entry === this.active) this.release(entry);
    else {
      // A timed-out submission can already be outside the FIFO. Never release
      // the new active job when the user stops tracking that older prompt.
      entry.completedAtOrder = ++this.completionOrder;
      this.trimHistory(20);
    }
  }
  detach(id: string) {
    const entry = this.entries.get(id);
    if (!entry || !entry.get().canDetach)
      throw new AppError("TASK_INTERRUPT", "当前任务无法结束跟踪。");
    entry.detach();
    this.finishCancellation(entry);
    return entry.get();
  }
  async cancel(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new AppError("TASK_INTERRUPT", "找不到该任务。");
    if (
      this.pending.includes(entry) ||
      (entry.job.status === "write-pending" && entry.job.output)
    ) {
      entry.cancelPending();
      entry.completedAtOrder = ++this.completionOrder;
      this.removePending(entry);
      this.trimHistory(20);
      return entry.get();
    }
    const result = await entry.interrupt(id);
    if (!entry.runActive && !entry.job.cancelFailed) this.finishCancellation(entry);
    return result;
  }
  async retry(id: string) {
    checkRollback(this.photoshop);
    const entry = this.entries.get(id);
    if (!entry || entry.job.status !== "write-pending" || !entry.job.canRetry)
      throw new AppError("TASK_RETRY", "当前任务没有可重试的结果。");
    entry.resume();
    this.pending.push(entry);
    this.drain();
    return entry.get();
  }
}

export class LocalJob {
  completedAtOrder = 0;
  job!: BasicJob;
  ready!: Promise<void>;
  capturing = false;
  private action?: () => Promise<void>;
  private captured?: PixelCapture;
  private target?: Bounds;
  private outputRegion?: Bounds;
  private croppedOutput = false;
  private wholeDocumentOutput = false;
  private outputNode?: string;
  private outputLayers?: WorkflowOutputLayerSpec[];
  private outputGroup?: string | boolean;
  private preparedLayers?: ResultLayerInput[];
  private sourceBaseImage?: RgbaImage;
  private losslessWorkflow = false;
  private preserveSceneColor = false;
  private workflowCanvas?: unknown;
  private outpaintCalibration?: {
    rawNode: string;
    pairNode: string;
    rawAsset?: GeneratedAsset;
    pairAsset?: GeneratedAsset;
    raw?: ReturnType<typeof decodePng>;
    options?: ResultWriteOptions;
  };
  private batch?: {
    assets: GeneratedAsset[];
    index: number;
    layerIds: number[];
    colorReference?: NaturalColorReference;
    colorOptions?: ResultWriteOptions;
  };
  private result?: ReturnType<typeof prepareResult>;
  private retryAction?: () => Promise<void>;
  private client?: ComfyClient;
  private unsubscribe?: () => void;
  private cancelled = false;
  runActive = false;
  private cancelOperation?: Promise<void>;
  private cancelMessage = "已取消本地任务，未提交到后端。";
  constructor(
    private photoshop: any,
    private sessionId: string,
    private cache?: ImageCache,
    private naturalColorEnabled: ColorOptions = async () => false,
    private native?: NativeJobContext,
  ) {}
  get(): BasicJob {
    const snapshot = { ...this.job };
    if (this.cancelled && this.job.cancelFailed && !this.runActive && !this.cancelOperation)
      snapshot.canDetach = true;
    return snapshot;
  }
  detach() {
    this.job.cancelFailed = false;
    this.state("cancelled", "已结束本地跟踪，后端可能继续运行，不再回写。");
    this.dispose();
  }
  recordNaturalColor(result: NaturalColorResult) {
    this.job.naturalColorResults = [
      ...(this.job.naturalColorResults ?? []),
      result,
    ];
  }
  private async colorWriteOptions(): Promise<ResultWriteOptions> {
    if (this.preserveSceneColor) return { naturalColor: false };
    const value = await this.naturalColorEnabled();
    const options = typeof value === "boolean" ? { naturalColor: value } : value;
    return this.native ? { ...options, naturalColor: this.native.naturalColor } : options;
  }
  canWriteSdppp(): boolean {
    return (
      this.losslessWorkflow &&
      this.runActive &&
      !this.cancelled &&
      ["queued", "running"].includes(this.job.status)
    );
  }
  private state(status: BasicJob["status"], message: string) {
    const stages: Partial<Record<BasicJob["status"], number>> = {
      validating: 0,
      uploading: 3,
      queued: 5,
      running: 8,
      downloading: 94,
      writing: 98,
      completed: 100,
    };
    Object.assign(this.job, {
      status,
      message,
      canRetry: status === "write-pending" && !!this.retryAction,
      progress: Math.max(this.job.progress ?? 0, stages[status] ?? 0),
    });
  }
  prepare(request: BasicJobRequest) {
    normalizeComfyUrl(request.url);
    if (
      (!tools.some((tool) => tool.id === request.toolId) &&
        request.toolId !== "workflow") ||
      typeof request.requestId !== "string" ||
      !request.requestId ||
      !Array.isArray(request.values) ||
      request.values.some(
        (value) =>
          !value ||
          typeof value.nodeId !== "string" ||
          typeof value.field !== "string" ||
          !["string", "number", "boolean"].includes(typeof value.value) ||
          (typeof value.value === "number" && !Number.isFinite(value.value)),
      ) ||
      (request.workflowInputNodes !== undefined &&
        !Array.isArray(request.workflowInputNodes)) ||
      (request.workflowOutputLayers !== undefined &&
        (!Array.isArray(request.workflowOutputLayers) ||
          request.workflowOutputLayers.length > 32 ||
          request.workflowOutputLayers.some(
            (spec) =>
              !spec ||
              typeof spec.nodeId !== "string" ||
              !spec.nodeId.trim() ||
              (spec.name !== undefined &&
                (typeof spec.name !== "string" || spec.name.length > 120)) ||
              (spec.blendMode !== undefined &&
                !PS_BLEND_MODES.has(spec.blendMode as PsBlendMode)) ||
              (spec.opacity !== undefined &&
                (typeof spec.opacity !== "number" ||
                  !Number.isFinite(spec.opacity) ||
                  spec.opacity < 0 ||
                  spec.opacity > 100)) ||
              (spec.extractMode !== undefined &&
                spec.extractMode !== "screen-diff"),
          ))) ||
      (request.workflowOutputGroup !== undefined &&
        typeof request.workflowOutputGroup !== "boolean" &&
        (typeof request.workflowOutputGroup !== "string" ||
          request.workflowOutputGroup.length > 120))
    )
      throw new AppError("TASK_INPUT", "运行参数不完整，请重新读取工作流。");
    request = {
      ...request,
      values: request.values.map((value) => ({ ...value })),
      workflowInputNodes: request.workflowInputNodes?.slice(),
      workflowOutputLayers: request.workflowOutputLayers?.map((spec) => ({
        ...spec,
      })),
    };
    const preparedWorkflow = ["workflow", "relight", "glow"].includes(request.toolId);
    if (request.workflowText !== undefined && !preparedWorkflow)
      parseWorkflowJson(request.workflowText);
    this.losslessWorkflow =
      preparedWorkflow && request.losslessWorkflow === true;
    // Selection is an input requirement, independent of the user's color preference.
    this.preserveSceneColor =
      ["atmosphere", "white-studio"].includes(request.toolId) ||
      (preparedWorkflow && request.workflowPreserveColor === true);
    this.job = {
      id: createUuid(),
      requestId: request.requestId,
      toolId: request.toolId,
      engine: "local",
      label:
        tools.find((tool) => tool.id === request.toolId)?.name ||
        request.path ||
        "自定义工作流",
      createdAt: Date.now(),
      status: "validating",
      message: "正在校验工作流…",
      progress: 0,
    };
    this.capturing = true;
    this.ready = this.snapshot(request)
      .catch((error) => this.fail(error))
      .finally(() => {
        this.capturing = false;
        if (this.cancelled || finished(this.job)) this.dispose();
      });
  }
  private async snapshot(request: BasicJobRequest) {
    if (["workflow", "relight", "glow"].includes(request.toolId)) {
      await this.prepareCustom(request);
    } else {
      const captured = await readInput(this.photoshop, this.sessionId, {
        ...defaultImageInput(),
        range:
          request.fullReference ||
          ["remove", "outpaint"].includes(request.toolId)
            ? "document"
            : "selection",
      }, false, ["atmosphere", "white-studio"].includes(request.toolId));
      this.captured = captured;
      this.target = captureBounds(captured.document, defaultImageInput());
      this.outputRegion = captured.region;
      if (request.toolId === "remove" && !captured.document.selection)
        throw new AppError("PS_SELECTION", "对象移除需要先框选要移除的内容。");
      if (request.toolId === "outpaint" && !captured.document.selection)
        throw new AppError(
          "PS_SELECTION",
          "扩图需要先圈选待补区域，可包含一部分原图。",
        );
      this.action = () => this.run(request);
    }
    if (request.expectedDocumentId !== undefined && this.captured?.document.id !== request.expectedDocumentId)
      throw new AppError("PS_DOCUMENT_CHANGED","活动文档已切换，请回到本轮原文档。");
    this.job.enqueued = !this.cancelled;
    this.job.documentName = this.captured?.document.name;
    if (this.captured) this.job.noSelection = !this.captured.document.selection;
  }
  resume() {
    this.action = this.retryAction;
    this.state("downloading", "正在恢复已有任务…");
  }
  async execute() {
    this.runActive = true;
    if (!this.retryAction) this.state("validating", "正在校验工作流…");
    else this.state("downloading", "正在恢复已有任务…");
    try {
      await this.ready;
      if (!this.action || this.cancelled || finished(this.job)) return;
      checkRollback(this.photoshop);
      await this.action();
    } catch (error) {
      this.fail(error);
    } finally {
      this.action = undefined;
      await this.cancelOperation?.catch(() => {});
      this.finishRun();
    }
  }
  cancelPending() {
    this.cancelled = true;
    delete this.job.queuePosition;
    this.state("cancelled", this.job.output ? "已取消回写。" : "已取消排队。");
    this.dispose();
  }
  private dispose() {
    this.action = undefined;
    this.captured = undefined;
    this.result = undefined;
    this.preparedLayers = undefined;
    this.sourceBaseImage = undefined;
    this.retryAction = undefined;
    this.batch = undefined;
    this.workflowCanvas = undefined;
    this.outpaintCalibration = undefined;
    if (!this.job.cancelFailed) this.client = undefined;
  }
  private fail(error: unknown) {
    if (this.cancelled) {
      this.cancelState();
      return;
    }
    const stage = this.capturing
      ? "读取任务输入"
      : this.job.message.replace(/…$/, "");
    delete this.job.queuePosition;
    this.state("failed", `${stage}失败。${readableError(error)}`);
  }
  private finishRun() {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.runActive = false;
    if (this.cancelled) this.cancelState();
    if (this.cancelled || finished(this.job)) this.dispose();
  }
  private async checkpoint() {
    await this.cancelOperation;
    if (this.cancelled)
      throw new AppError("TASK_CANCELLED", "当前任务已打断。");
  }
  private cancelState() {
    if (this.job?.cancelFailed)
      this.state("cancelling", "回传已取消，后端打断尚未确认。请重试打断。");
    else
      this.state(
        this.runActive ? "cancelling" : "cancelled",
        this.cancelMessage,
      );
  }
  private async cancelBackend() {
    try {
      if (this.job.promptId && this.client) {
        const result = await this.client.interrupt(this.job.promptId);
        this.cancelMessage = result.cancelled
          ? "后端已接受打断请求，已取消回写。"
          : result.state === "finished"
            ? "后端任务已完成，已取消回写。"
            : result.state === "not_found"
              ? "后端未找到任务，已取消回写。"
              : "后端任务已结束或未找到，已取消回写。";
      }
      this.job.cancelFailed = false;
    } catch (error) {
      this.job.cancelFailed = true;
      throw error;
    } finally {
      this.cancelState();
    }
  }
  async interrupt(id: string): Promise<BasicJob> {
    if (
      this.job.id !== id ||
      ["writing", "completed", "failed", "cancelled"].includes(this.job.status)
    )
      throw new AppError("TASK_INTERRUPT", "当前阶段无法打断。");
    if (this.cancelOperation) {
      await this.cancelOperation;
      return this.get();
    }
    this.cancelled = true;
    this.retryAction = undefined;
    this.state("cancelling", "正在打断当前任务…");
    this.cancelOperation = this.cancelBackend();
    try {
      await this.cancelOperation;
      if (!this.runActive) this.finishRun();
      return this.get();
    } finally {
      this.cancelOperation = undefined;
    }
  }
  private async run(request: BasicJobRequest) {
    const client = new ComfyClient(
      request.url,
      `${this.sessionId}-${this.job.id}`,
    );
    this.client = client;
    const tool = tools.find((tool) => tool.id === request.toolId)!;
    if (!request.workflowText) {
      const files = await client.listWorkflows();
      if (!files.some((file) => file.path === request.path))
        throw new AppError("TASK_WORKFLOW", "工作流已移动或删除，请重新选择。");
    }
    const catalog = await client.getNodes();
    await this.checkpoint();
    const document = prepareBasicWorkflow(
      parseWorkflowDocument(
        request.workflowText ?? (await client.readWorkflow(request.path)),
        catalog,
      ),
      request.toolId,
      catalog,
    );
    const profile = document.descriptor.profiles?.find(
      (profile) => profile.id === request.profileId,
    );
    if (document.descriptor.profiles?.length && !profile)
      throw new AppError("TASK_PROFILE", "模型分支已变化，请重新读取。");
    let graph = document.workflow;
    const controls =
      document.descriptor.controls ?? declaredWorkflowControls(graph);
    for (const value of request.values) {
      const control = controls.find(
        (control) =>
          control.nodeId === value.nodeId && control.field === value.field,
      );
      if (!control)
        throw new AppError(
          "TASK_CONTROL",
          "提交了未声明的节点参数，请重新读取。",
        );
      const previous = graph[value.nodeId]?.inputs[value.field];
      if (
        typeof previous !== typeof value.value ||
        (typeof value.value === "number" && !Number.isFinite(value.value))
      )
        throw new AppError("TASK_CONTROL", "节点参数类型不匹配。");
      const isDynamicImage =
        ["LoadImage", "ComfdexLoadImage16"].includes(
          graph[value.nodeId]?.class_type,
        ) && value.field === "image";
      if (
        !isDynamicImage &&
        control?.options &&
        !control.options.includes(String(value.value))
      )
        throw new AppError(
          "TASK_CONTROL",
          "参数选项已变化，请重新读取工作流。",
        );
      graph = updateWorkflowInput(
        graph,
        value.nodeId,
        value.field,
        value.value,
      );
    }
    const active = selectWorkflowProfile(graph, profile);
    const declaredOutputs = request.workflowOutputLayers?.length
      ? request.workflowOutputLayers
      : document.descriptor.outputs;
    if (declaredOutputs?.length) {
      const matched = declaredOutputs.filter((spec) =>
        ["SaveImage", "ComfdexSaveImage16", "PreviewImage"].includes(
          active[spec.nodeId]?.class_type,
        ),
      );
      if (matched.length) this.outputLayers = matched.map((spec) => ({ ...spec }));
    }
    if (request.workflowOutputGroup !== undefined) {
      this.outputGroup = request.workflowOutputGroup;
    } else if (document.descriptor.outputGroup !== undefined) {
      this.outputGroup = document.descriptor.outputGroup;
    }
    if (tool.id === "outfit" && hasMissingOutfitReference(active, controls))
      throw new AppError("OUTFIT_REFERENCE", "请先选择服装参考图。");
    const selectionOutpaint =
      request.toolId === "outpaint"
        ? Object.entries(active).find(
            ([, node]) => node.class_type === "LMSelectionOutpaintPrepare",
          )
        : undefined;
    if (
      !Object.values(active).some((node) =>
        ["SaveImage", "ComfdexSaveImage16"].includes(node.class_type),
      )
    )
      throw new AppError(
        "OUTPUT_FORMAT",
        "基础编辑需要 SaveImage 输出节点，请调整工作流后重新读取。",
      );
    const primary = controls.find(
      (control) =>
        ["LoadImage", "ComfdexLoadImage16"].includes(
          active[control.nodeId]?.class_type,
        ) && control.field === "image",
    );
    if (!primary)
      throw new AppError(
        "TASK_IMAGE",
        "工作流需要声明一个 LoadImage 图片入口。",
      );
    this.state("uploading", "正在上传已读取的图片…");
    const captured = this.captured!;
    await this.checkpoint();
    if (request.toolId === "outpaint") {
      if (!selectionOutpaint)
        captured.mask = outpaintMask(
          captured.image,
          captured.region.width,
          captured.region.height,
          captured.mask,
        );
      for (let i = 0; i < captured.image.length; i += 4) {
        if (captured.image[i + 3] < 128) {
          captured.image[i] = 128;
          captured.image[i + 1] = 128;
          captured.image[i + 2] = 128;
          captured.image[i + 3] = 255;
        }
      }
    }
    if (this.outputLayers?.some((spec) => spec.extractMode === "screen-diff")) {
      this.sourceBaseImage = this.alignResult({
        width: captured.region.width,
        height: captured.region.height,
        pixels: captured.image.slice(),
        ...(captured.image16 ? { pixels16: captured.image16.slice() } : {}),
      });
    }
    const input = await uploadCapture(captured, client, this.cache);
    graph = bindCapturedInput(
      graph,
      primary.nodeId,
      primary.field,
      request.toolId === "upscale" ? { ...input, mask: undefined } : input,
    );
    captured.image = new Uint8Array();
    graph = selectWorkflowProfile(graph, profile);
    await this.checkpoint();
    const gridNodes = Object.entries(graph).filter(([, node]) =>
      ["VAEDeGrid", "ComfdexGridRepair"].includes(node.class_type),
    );
    const decodedNodes = gridNodes.length
      ? gridNodes
      : Object.entries(graph).filter(([, node]) =>
          /^VAEDecode/.test(node.class_type),
        );
    for (const [id, node] of gridNodes)
      node.inputs.enabled = request.repairGrid !== false;
    if (request.repairGrid !== false && decodedNodes.length) {
      if (!catalog.ComfdexGridRepair)
        throw new AppError(
          "REGION_ADAPTER",
          "网纹修复节点未加载，请更新内核并重启 ComfyUI。",
        );
      for (const [id, decoded] of decodedNodes) {
        if (decoded.class_type === "ComfdexGridRepair") continue;
        const repairId = `comfdex_grid_${id}`;
        if (graph[repairId])
          throw new AppError("WORKFLOW_NODE_ID", "网纹修复节点名称冲突。");
        for (const target of Object.values(graph))
          for (const [field, input] of Object.entries(target.inputs))
            if (Array.isArray(input) && input[0] === id && input[1] === 0)
              target.inputs[field] = [repairId, 0];
        graph[repairId] = {
          class_type: "ComfdexGridRepair",
          inputs: { image: [id, 0], enabled: true },
        };
      }
    }
    const colorNodes = Object.values(graph).filter(
      (node) => node.class_type === "LMColorMatch",
    );
    if (colorNodes.length) {
      if (!catalog.ComfdexBoundaryColorMatch || graph.comfdex_color_mask)
        throw new AppError(
          "REGION_ADAPTER",
          "接缝校色节点不可用，请更新内核并重启 ComfyUI。",
        );
      graph.comfdex_color_mask = {
        class_type: "LoadImageMask",
        inputs: {
          image: graph[primary.nodeId]._meta!.comfdex_mask!,
          channel: "red",
        },
      };
      for (const node of colorNodes) {
        node.class_type = "ComfdexBoundaryColorMatch";
        node.inputs.mask = ["comfdex_color_mask", 0];
      }
    }
    // Explicit masks bypass the legacy red-circle detector, leaving saved workflows untouched.
    if (["remove", "outpaint"].includes(request.toolId)) {
      const region = Object.values(graph).find(
        (node) => node.class_type === "LMQwenRegionEdit",
      );
      const maskCropRemoval =
        request.toolId === "remove" &&
        Object.values(graph).some(
          (node) => node.class_type === "GH_MaskCropV2",
        ) &&
        Object.values(graph).some(
          (node) => node.class_type === "GH_CropRestore",
        );
      if (
        (!region && !maskCropRemoval && !selectionOutpaint) ||
        (region && !catalog.ComfdexSelectionRegion)
      )
        throw new AppError(
          "REGION_ADAPTER",
          "选区区域适配节点未加载，请重启本地 ComfyUI 服务。",
        );
      graph.comfdex_selection = {
        class_type: "LoadImageMask",
        inputs: {
          image: graph[primary.nodeId]._meta!.comfdex_mask!,
          channel: "red",
        },
      };
      if (region) {
        region.class_type = "ComfdexSelectionRegion";
        region.inputs.mask = ["comfdex_selection", 0];
        region.inputs.repair_grid = request.repairGrid !== false;
      }
      if (selectionOutpaint)
        graph[selectionOutpaint[0]].inputs.mask = ["comfdex_selection", 0];
      if (!catalog.ComfdexSelectionOutput)
        throw new AppError(
          "REGION_ADAPTER",
          "选区输出节点未加载，请重启本地 ComfyUI 服务。",
        );
      for (const [id, node] of Object.entries(graph)) {
        if (!["SaveImage", "ComfdexSaveImage16"].includes(node.class_type))
          continue;
        let output = node.inputs.images;
        if (selectionOutpaint) {
          if (
            !Array.isArray(output) ||
            graph[String(output[0])]?.class_type !==
              "LMSelectionOutpaintComposite" ||
            output[1] !== 0
          )
            throw new AppError(
              "REGION_ADAPTER",
              "选区扩图需要从原位还原节点的完整预览输出保存。",
            );
          output = [output[0], 1];
          this.outputNode ??= id;
          if (
            !this.outpaintCalibration &&
            catalog.ComfdexOutpaintColorProbe &&
            catalog.PreviewImage
          ) {
            const probeId = "comfdex_outpaint_color_probe";
            const rawNode = "comfdex_outpaint_color_raw";
            const pairNode = "comfdex_outpaint_color_pair";
            if ([probeId, rawNode, pairNode].some((key) => graph[key]))
              throw new AppError(
                "WORKFLOW_NODE_ID",
                "扩图校色参考节点名称冲突。",
              );
            const composite = graph[String((output as [string, number])[0])];
            graph[probeId] = {
              class_type: "ComfdexOutpaintColorProbe",
              inputs: {
                image: composite.inputs.image,
                original: composite.inputs.original,
                region: composite.inputs.region,
                x: this.target!.x,
                y: this.target!.y,
                width: this.target!.width,
                height: this.target!.height,
              },
            };
            graph[rawNode] = {
              class_type: "PreviewImage",
              inputs: { images: [probeId, 0] },
            };
            graph[pairNode] = {
              class_type: "PreviewImage",
              inputs: { images: [probeId, 1] },
            };
            this.outpaintCalibration = { rawNode, pairNode };
          }
        }
        const cropId = `comfdex_crop_${id}`;
        if (graph[cropId])
          throw new AppError(
            "WORKFLOW_NODE_ID",
            "工作流选区节点名称冲突，请重新导入。",
          );
        graph[cropId] = {
          class_type: "ComfdexSelectionOutput",
          inputs: {
            image: output,
            mask: selectionOutpaint
              ? [selectionOutpaint[0], 5]
              : ["comfdex_selection", 0],
            x: this.target!.x,
            y: this.target!.y,
            width: this.target!.width,
            height: this.target!.height,
          },
        };
        node.inputs.images = [cropId, 0];
      }
      this.outputRegion = this.target;
      this.croppedOutput = true;
    }
    for (const [id,node] of Object.entries(graph))
      if (["SaveImage", "ComfdexSaveImage16"].includes(node.class_type)) {
        if (tool.id==="atmosphere" && this.outputLayers?.length && !this.outputLayers.some(layer=>layer.nodeId===id)){
          delete graph[id];
          continue;
        }
        node.inputs.filename_prefix = `Comfdex/${tool.id}${this.outputLayers?.length ? "/"+id.replace(/[^a-z0-9_-]/gi,"_") : ""}`;
      }
    await this.submit(graph, catalog, client, tool.name);
  }
  private async prepareCustom(request: BasicJobRequest) {
    if (typeof request.workflowText !== "string" || request.values.length)
      throw new AppError(
        "TASK_WORKFLOW",
        "自定义工作流内容不完整，请重新选择。",
      );
    const graph = parseWorkflow(request.workflowText);
    if (this.losslessWorkflow && request.workflowCanvasText) {
      const canvas = parseWorkflowJson(request.workflowCanvasText) as any;
      if (!Array.isArray(canvas?.nodes) || !Array.isArray(canvas?.links))
        throw new AppError("TASK_WORKFLOW", "工作流的原始画布信息不完整。");
      this.workflowCanvas = canvas;
    }
    const inputNodes = request.workflowInputNodes ?? [];
    if (
      !Array.isArray(inputNodes) ||
      inputNodes.length > 16 ||
      inputNodes.some(
        (id) =>
          typeof id !== "string" ||
          !["LoadImage", "ComfdexLoadImage16"].includes(graph[id]?.class_type),
      )
    )
      throw new AppError(
        "TASK_IMAGE",
        "请选择有效的 LoadImage 作为 PS 图片入口。",
      );
    const allowedOutputs = [
      "SaveImage",
      "ComfdexSaveImage16",
      ...(this.losslessWorkflow ? ["PreviewImage"] : []),
    ];
    if (request.workflowOutputLayers?.length) {
      for (const spec of request.workflowOutputLayers) {
        if (!allowedOutputs.includes(graph[spec.nodeId]?.class_type))
          throw new AppError("OUTPUT_FORMAT", "多图层输出需要指向有效的 SaveImage 节点。");
      }
      this.outputLayers = request.workflowOutputLayers.map((spec) => ({ ...spec }));
    }
    this.outputGroup = request.workflowOutputGroup;
    const effectiveOutputNode =
      request.workflowOutputNode ?? this.outputLayers?.[0]?.nodeId;
    if (!this.native && (effectiveOutputNode || !this.losslessWorkflow)) {
      if (
        !effectiveOutputNode ||
        !allowedOutputs.includes(graph[effectiveOutputNode]?.class_type)
      )
        throw new AppError("OUTPUT_FORMAT", "请选择 SaveImage 作为回传输出。");
    }
    this.outputNode = effectiveOutputNode;
    if (
      request.workflowPrimaryInputNode &&
      !["LoadImage", "ComfdexLoadImage16"].includes(
        graph[request.workflowPrimaryInputNode]?.class_type,
      )
    )
      throw new AppError(
        "TASK_IMAGE",
        "回传对齐入口已变化，请重新读取工作流。",
      );
    const primary =
      request.workflowPrimaryInputNode ??
      Object.keys(graph).find((id) =>
        ["LoadImage", "ComfdexLoadImage16"].includes(graph[id].class_type),
      );
    this.action = () => this.runCustom(request, graph, inputNodes, primary);
    if (this.losslessWorkflow && !this.outputNode) return;
    if (this.native?.capture) {
      const { document, region } = this.native.capture;
      this.captured = { document, region, image: new Uint8Array() };
      this.target = region;
      this.outputRegion = region;
      return;
    }
    this.wholeDocumentOutput = request.workflowOutputRange === "document";
    if (
      this.wholeDocumentOutput &&
      (!primary || !inputNodes.includes(primary) || !this.outputNode)
    )
      throw new AppError(
        "TASK_IMAGE",
        "整图回传需要 Photoshop 主图输入和图片输出。",
      );
    const node = primary ? graph[primary] : undefined;
    const source = this.losslessWorkflow
      ? node?._meta?.comfdex_source
      : undefined;
    let captured: PixelCapture;
    if (source && !inputNodes.length) {
      const current = await withPhotoshop(this.photoshop, async () =>
        this.photoshop.external
          ? (await this.photoshop.external.inspect(this.sessionId)).document
          : this.photoshop.app.documents.length
            ? inspectDocument(this.photoshop.app.activeDocument, this.sessionId)
            : undefined,
      );
      const expected = source.document;
      const area = source.bounds;
      if (
        !current ||
        current.id !== source.documentId ||
        (source.image && source.image !== node?.inputs.image) ||
        (expected &&
          (expected.id !== current.id ||
            expected.sessionId !== current.sessionId ||
            expected.width !== current.width ||
            expected.height !== current.height ||
            expected.name !== current.name)) ||
        !area ||
        ![area.x, area.y, area.width, area.height].every(
          Number.isSafeInteger,
        ) ||
        area.width <= 0 ||
        area.height <= 0 ||
        area.width * area.height > 160_000_000
      )
        throw new AppError(
          "PS_DOCUMENT_CHANGED",
          "取图来源已变化，请回到原文档并重新取图后运行。",
        );
      captured = {
        document: expected ?? current,
        region: { ...area },
        image: new Uint8Array(),
      };
    } else {
      captured = await readInput(
        this.photoshop,
        this.sessionId,
        {
          ...defaultImageInput(),
          range:
            request.fullReference || this.wholeDocumentOutput
              ? "document"
              : "selection",
        },
        request.workflowSelectionRequired,
        this.wholeDocumentOutput || request.preserve16Bit === true,
      );
    }
    this.captured = captured;
    this.target =
      this.wholeDocumentOutput || (source && !inputNodes.length)
        ? { ...captured.region }
        : captureBounds(captured.document, defaultImageInput());
    this.outputRegion = captured.region;
    if (this.outputLayers?.some((spec) => spec.extractMode === "screen-diff")) {
      if (captured.image.length || captured.image16?.length) {
        this.sourceBaseImage = this.alignResult({
          width: captured.region.width,
          height: captured.region.height,
          pixels: captured.image.slice(),
          ...(captured.image16 ? { pixels16: captured.image16.slice() } : {}),
        });
      } else {
        const baseCapture = await readInput(
          this.photoshop,
          this.sessionId,
          { kind: "document", range: "document", mask: "none" },
          false,
          request.preserve16Bit === true,
        );
        if (baseCapture.document.id !== captured.document.id) {
          throw new AppError(
            "PS_DOCUMENT_CHANGED",
            "取图来源已变化，请回到原文档并重新取图后运行。",
          );
        }
        this.sourceBaseImage = this.alignResult({
          width: baseCapture.region.width,
          height: baseCapture.region.height,
          pixels: baseCapture.image,
          ...(baseCapture.image16 ? { pixels16: baseCapture.image16 } : {}),
        });
      }
    }
  }
  private async runCustom(
    request: BasicJobRequest,
    graph: ApiWorkflow,
    inputNodes: string[],
    primary?: string,
  ) {
    const client = new ComfyClient(
      request.url,
      this.sessionId + "-" + this.job.id,
    );
    this.client = client;
    const catalog = await client.getNodes();
    await this.checkpoint();
    if (this.native && this.outputNode && !catalog[graph[this.outputNode]?.class_type]?.output_node)
      throw new AppError("OUTPUT_FORMAT", "请选择能生成图片文件的 ComfyUI 输出节点。");
    if (this.losslessWorkflow && !this.outputNode)
      return this.submit(graph, catalog, client, "自定义工作流");
    const label =
      request.toolId === "relight" || request.toolId === "glow"
        ? this.job.label!
        : "自定义编辑";
    this.state("uploading", "正在准备已读取的图片…");
    const captured = this.captured!;
    // Decide the server transfer depth after capture, without re-reading PS.
    if (
      captured.image16 &&
      !(catalog.ComfdexLoadImage16 && catalog.ComfdexSaveImage16)
    ) {
      captured.image = to8BitPixels(captured.image16);
      captured.image16 = undefined;
    }
    if (inputNodes.length) {
      if (this.outputLayers?.some((spec) => spec.extractMode === "screen-diff")) {
      this.sourceBaseImage = this.alignResult({
        width: captured.region.width,
        height: captured.region.height,
        pixels: captured.image.slice(),
        ...(captured.image16 ? { pixels16: captured.image16.slice() } : {}),
      });
    }
    const input = await uploadCapture(captured, client, this.cache);
      for (const id of new Set(inputNodes)) {
        const previousMask = graph[id]._meta?.comfdex_mask;
        const maskNode = graph[`comfdex_mask_${id}`];
        if (
          previousMask &&
          maskNode?.class_type === "LoadImageMask" &&
          maskNode._meta?.title === ".Comfdex 图像遮罩" &&
          maskNode.inputs.image === previousMask
        )
          maskNode.inputs.image = input.mask;
        graph = bindCapturedInput(graph, id, "image", input);
      }
    }
    const received16Bit = !!captured.image16;
    captured.image = new Uint8Array();
    captured.image16 = undefined;
    graph = selectWorkflowProfile(graph, undefined, {
      preserveBranches: this.losslessWorkflow,
    });
    const targetOutputIds = this.outputLayers?.length
      ? [...new Set(this.outputLayers.map((spec) => spec.nodeId))]
      : this.outputNode
        ? [this.outputNode]
        : [];
    if (this.losslessWorkflow || this.wholeDocumentOutput) {
      for (const outputId of targetOutputIds) {
        graph = restoreWorkflowOutputSize(
          graph,
          primary,
          outputId,
          catalog,
          this.wholeDocumentOutput || request.workflowPreserveAlpha === true,
          this.wholeDocumentOutput ||
            request.toolId === "relight" ||
            request.toolId === "glow",
        );
      }
    }
    if (
      ((request.toolId === "relight" || request.toolId === "glow") &&
        request.preserve16Bit) ||
      (this.native && request.preserve16Bit) ||
      (this.wholeDocumentOutput && received16Bit)
    ) {
      for (const outputId of targetOutputIds) {
        graph = upgradeRelightGraphTo16Bit(
          graph,
          primary,
          outputId,
          catalog,
        );
      }
    }
    // Custom graphs keep their processing nodes and additional references.
    // Only explicit PS inputs and the owned output filename are replaced.
    if (!this.losslessWorkflow) {
      for (const outputId of targetOutputIds)
        graph[outputId].inputs.filename_prefix = "Comfdex/workflow";
    }
    await this.checkpoint();
    await this.submit(graph, catalog, client, label);
  }
  private async submit(
    graph: ApiWorkflow,
    catalog: NodeCatalog,
    client: ComfyClient,
    label: string,
  ) {
    this.state(
      "queued",
      this.captured
        ? `${this.captured.document.selection ? "选区已读取" : "当前无选区，使用整幅画布"}，正在提交…`
        : "正在提交工作流…",
    );
    // SDPPP acknowledges this same ID when the host accepts its snapshot.
    const requestedId = this.job.id;
    this.job.promptId = requestedId;
    const progress = new JobProgress(graph);
    let submitted;
    try {
      submitted = await client.submit(
        graph,
        catalog,
        requestedId,
        this.workflowCanvas,
      );
      this.job.accepted = true;
      this.job.promptId = submitted.promptId;
      if (this.cancelled) {
        await this.cancelOperation?.catch(() => {});
        await this.cancelBackend();
      }
      await this.checkpoint();
    } catch (error) {
      if (this.cancelled) throw error;
      if (
        !(error instanceof AppError) ||
        !["COMFY_TIMEOUT", "COMFY_NETWORK"].includes(error.code)
      )
        throw error;
      this.job.promptId = requestedId;
      this.retryAction = () => this.collect(client, requestedId, label);
      this.state(
        "write-pending",
        "提交响应中断，已保留任务标识。点击重试读取已有任务。",
      );
      return;
    }
    this.job.promptId = submitted.promptId;
    try {
      this.unsubscribe = client.subscribe(submitted.promptId, (event) => {
        if (
          this.cancelled ||
          this.cancelOperation ||
          this.job.status !== "running" ||
          this.job.promptId !== event.promptId
        )
          return;
        Object.assign(this.job, progress.update(event));
        if (event.phase) this.job.message = `正在${event.phase}…`;
      });
    } catch {
      // HTTP polling still completes the task when WebSocket is unavailable.
    }
    this.retryAction = () => this.collect(client, submitted.promptId, label);
    await this.collect(client, submitted.promptId, label);
  }
  private async collect(client: ComfyClient, promptId: string, label: string) {
    await this.checkpoint();
    this.state("running", "ComfyUI 正在排队或生成…");
    const deadline = Date.now() + 45 * 60 * 1000;
    try {
      if (this.losslessWorkflow && !this.outputNode) {
        let result = await client.getWorkflowResult(promptId);
        while (!result) {
          await this.checkpoint();
          if (Date.now() > deadline)
            throw new AppError(
              "TASK_WAIT",
              "工作流等待超时，可重试读取已有任务。",
              true,
            );
          this.state("running", "工作流正在运行…");
          await new Promise((resolve) => setTimeout(resolve, 1500));
          await this.checkpoint();
          result = await client.getWorkflowResult(promptId);
        }
        await this.checkpoint();
        this.job.workflowOutputs = result;
        this.retryAction = undefined;
        this.state(
          "completed",
          `工作流已完成。${naturalColorSummary(this.job.naturalColorResults)}`,
        );
        return;
      }
      let outputs = await client.getOutputs(promptId);
      while (!outputs.length) {
        await this.checkpoint();
        if (Date.now() > deadline)
          throw new AppError(
            "TASK_WAIT",
            "等待超过 45 分钟，可重试读取已有任务。",
          );
        await new Promise((resolve) => setTimeout(resolve, 1500));
        await this.checkpoint();
        outputs = await client.getOutputs(promptId);
      }
      await this.checkpoint();
      if (this.outputLayers?.length || this.outputGroup) {
        const allowTemp = this.losslessWorkflow;
        const resolvedItems: {
          asset: GeneratedAsset;
          name: string;
          blendMode?: PsBlendMode;
          opacity?: number;
          extractMode?: "screen-diff";
        }[] = [];
        if (this.outputLayers?.length) {
          for (const spec of this.outputLayers) {
            const matched = outputs.filter(
              (item) =>
                (item.type === "output" || (allowTemp && item.type === "temp")) &&
                /\.png$/i.test(item.filename) &&
                item.nodeId === spec.nodeId,
            );
            if (!matched.length)
              throw new AppError(
                "OUTPUT_FORMAT",
                "回写需要 SaveImage 输出 PNG 图片。",
              );
            const baseName = spec.name?.trim() || `Comfdex · ${label}`;
            matched.forEach((asset, index) => {
              resolvedItems.push({
                asset,
                name:
                  matched.length > 1 ? `${baseName} ${index + 1}` : baseName,
                blendMode: spec.blendMode,
                opacity: spec.opacity,
                extractMode: spec.extractMode,
              });
            });
          }
        } else {
          const matched = outputs.filter(
            (item) =>
              (item.type === "output" || (allowTemp && item.type === "temp")) &&
              /\.png$/i.test(item.filename) &&
              (!this.outputNode || item.nodeId === this.outputNode),
          );
          if (!matched.length)
            throw new AppError(
              "OUTPUT_FORMAT",
              "回写需要 SaveImage 输出 PNG 图片。",
            );
          matched.forEach((asset, index) => {
            resolvedItems.push({
              asset,
              name:
                matched.length > 1
                  ? `${label} · 图层 ${index + 1}`
                  : `Comfdex · ${label}`,
            });
          });
        }
        this.job.output = resolvedItems[0].asset;
        if (this.losslessWorkflow)
          this.job.workflowOutputs = await client.getWorkflowResult(promptId);
        const groupName =
          typeof this.outputGroup === "string"
            ? this.outputGroup.trim() || `Comfdex · ${label}`
            : this.outputGroup === true
              ? `Comfdex · ${label}`
              : undefined;
        if (resolvedItems.length === 1 && !groupName) {
          const single = resolvedItems[0];
          this.state("downloading", "正在下载并对齐结果…");
          const bytes = await client.download(single.asset);
          await this.checkpoint();
          await this.cache?.write(bytes, `comfdex-${this.job.id}-result.png`);
          const region = this.outputRegion;
          const decoded = decodePng(
            bytes,
            region ? { width: region.width, height: region.height } : undefined,
          );
          const aligned = this.alignResult(decoded);
          this.result =
            single.extractMode === "screen-diff" && this.sourceBaseImage
              ? extractScreenLayer(this.sourceBaseImage, aligned)
              : aligned;
          const layerOverride = {
            name: single.name,
            blendMode: single.blendMode,
            opacity: single.opacity,
          };
          this.retryAction = () => this.write(label, layerOverride);
          await this.write(label, layerOverride);
          return;
        }
        const prepared: ResultLayerInput[] = [];
        const region = this.outputRegion;
        for (let i = 0; i < resolvedItems.length; i++) {
          await this.checkpoint();
          this.state(
            "downloading",
            `正在下载并对齐第 ${i + 1} / ${resolvedItems.length} 个图层…`,
          );
          const item = resolvedItems[i];
          const bytes = await client.download(item.asset);
          await this.checkpoint();
          await this.cache?.write(
            bytes,
            `comfdex-${this.job.id}-result-${i + 1}.png`,
          );
          const decoded = decodePng(
            bytes,
            region ? { width: region.width, height: region.height } : undefined,
          );
          const aligned = this.alignResult(decoded);
          prepared.push({
            image:
              item.extractMode === "screen-diff" && this.sourceBaseImage
                ? extractScreenLayer(this.sourceBaseImage, aligned)
                : aligned,
            name: item.name,
            blendMode: item.blendMode,
            opacity: item.opacity,
          });
        }
        this.preparedLayers = prepared;
        this.retryAction = () => this.writeLayerStack(label, groupName);
        await this.writeLayerStack(label, groupName);
        return;
      }
      const selectedOutputs = outputs.filter(
        (output) =>
          (output.type === "output" ||
            (this.losslessWorkflow && output.type === "temp")) &&
          /\.png$/i.test(output.filename) &&
          (!this.outputNode || output.nodeId === this.outputNode),
      );
      const output = selectedOutputs[0];
      if (!output)
        throw new AppError(
          "OUTPUT_FORMAT",
          "回写需要 SaveImage 输出 PNG 图片。",
        );
      this.job.output = output;
      if (this.outpaintCalibration) {
        this.outpaintCalibration.rawAsset = outputs.find(
          (asset) =>
            asset.nodeId === this.outpaintCalibration!.rawNode &&
            /\.png$/i.test(asset.filename),
        );
        this.outpaintCalibration.pairAsset = outputs.find(
          (asset) =>
            asset.nodeId === this.outpaintCalibration!.pairNode &&
            /\.png$/i.test(asset.filename),
        );
      }
      if (this.losslessWorkflow)
        this.job.workflowOutputs = await client.getWorkflowResult(promptId);
      if (this.losslessWorkflow && selectedOutputs.length > 1) {
        this.batch = { assets: selectedOutputs, index: 0, layerIds: [] };
        this.retryAction = () => this.writeBatch(client, label);
        await this.writeBatch(client, label);
        return;
      }
      this.state("downloading", "正在下载并对齐结果…");
      const bytes = await client.download(output);
      await this.checkpoint();
      await this.cache?.write(bytes, `comfdex-${this.job.id}-result.png`);
      const region = this.outputRegion;
      const decoded = decodePng(
        bytes,
        region ? { width: region.width, height: region.height } : undefined,
      );
      this.result = this.alignResult(decoded);
      // Once pixels are ready, retries only write the saved result and never resubmit generation.
      this.retryAction = () => this.write(label);
      await this.write(label);
    } catch (error) {
      if (this.cancelled) throw error;
      if (
        error instanceof AppError &&
        [
          "COMFY_EXECUTION",
          "OUTPUT_EMPTY",
          "OUTPUT_FORMAT",
          "PNG_OUTPUT",
        ].includes(error.code)
      )
        throw error;
      this.state(
        "write-pending",
        `${readableError(error)} 已保留任务，可重试获取/回写。`,
      );
    }
  }
  private alignResult(image: ReturnType<typeof decodePng>) {
    const target = this.target!;
    if (
      this.losslessWorkflow &&
      image.width === target.width &&
      image.height === target.height &&
      this.outputRegion!.x === target.x &&
      this.outputRegion!.y === target.y &&
      this.outputRegion!.width === target.width &&
      this.outputRegion!.height === target.height
    )
      return image;
    return prepareResult(
      image,
      this.outputRegion!,
      target,
      this.losslessWorkflow || this.croppedOutput || this.wholeDocumentOutput
        ? undefined
        : this.captured!.mask,
    );
  }
  private async writeBatch(client: ComfyClient, label: string) {
    const batch = this.batch!;
    while (batch.index < batch.assets.length) {
      await this.checkpoint();
      const asset = batch.assets[batch.index];
      this.job.output = asset;
      if (!this.result) {
        this.state(
          "downloading",
          `正在读取第 ${batch.index + 1} / ${batch.assets.length} 张结果…`,
        );
        const bytes = await client.download(asset);
        await this.checkpoint();
        await this.cache?.write(
          bytes,
          `comfdex-${this.job.id}-result-${batch.index + 1}.png`,
        );
        this.result = this.alignResult(decodePng(bytes));
      }
      await this.checkpoint();
      this.state(
        "writing",
        `正在回写第 ${batch.index + 1} / ${batch.assets.length} 张结果…`,
      );
      try {
        const colorOptions = (batch.colorOptions ??=
          await this.colorWriteOptions());
        const layerId = await writeResult(
          this.photoshop,
          this.sessionId,
          this.captured!.document,
          this.target!,
          this.result,
          `Comfdex · ${label} · ${batch.index + 1}`,
          {
            ...colorOptions,
            colorReference: batch.colorReference,
            onColorReference: (reference) => {
              batch.colorReference = reference;
            },
            onNaturalColor: (result) => this.recordNaturalColor(result),
          },
        );
        batch.layerIds.push(layerId);
        this.job.layerIds = [...batch.layerIds];
        this.job.layerId = layerId;
        batch.index++;
        this.result = undefined;
      } catch (error) {
        this.state(
          "write-pending",
          `${readableError(error)} 已保留第 ${batch.index + 1} 张结果，重试不会重复已写入的图层。`,
        );
        if (error instanceof AppError && error.code === "PS_ROLLBACK")
          this.job.canRetry = false;
        return;
      }
    }
    this.state(
      "completed",
      `已回传 ${batch.layerIds.length} 张。${naturalColorSummary(this.job.naturalColorResults)}`,
    );
    this.captured = undefined;
    this.batch = undefined;
    this.retryAction = undefined;
  }
  private async writeLayerStack(label: string, groupName?: string) {
    await this.checkpoint();
    const layers = this.preparedLayers;
    if (!layers?.length)
      throw new AppError("PS_WRITE", "没有可回写的图层数据。");
    this.state(
      "writing",
      groupName
        ? `正在回写图层组「${groupName}」（共 ${layers.length} 层）…`
        : `正在回写 ${layers.length} 个图层…`,
    );
    try {
      const written = await writeResultLayers(
        this.photoshop,
        this.sessionId,
        this.captured!.document,
        this.target!,
        layers,
        groupName,
      );
      this.job.layerIds = written.layerIds;
      this.job.layerId =
        written.groupId ?? written.layerIds[written.layerIds.length - 1];
      this.state(
        "completed",
        groupName
          ? `已回传图层组「${groupName}」（共 ${written.layerIds.length} 层）。`
          : `已回传 ${written.layerIds.length} 个图层（${label}）。`,
      );
      this.preparedLayers = undefined;
      this.captured = undefined;
      this.retryAction = undefined;
    } catch (error) {
      this.state("write-pending", readableError(error));
      if (error instanceof AppError && error.code === "PS_ROLLBACK")
        this.job.canRetry = false;
    }
  }
  private async write(
    label: string,
    layerOverride?: {
      name?: string;
      blendMode?: PsBlendMode;
      opacity?: number;
    },
  ) {
    await this.checkpoint();
    this.state("writing", "正在写入原位置的新图层…");
    try {
      const nonNormalBlend =
        Boolean(layerOverride?.blendMode) && layerOverride?.blendMode !== "normal";
      const colorOptions = nonNormalBlend
        ? { naturalColor: false }
        : await this.colorWriteOptions();
      let image = this.result!;
      let outpaintOptions: ResultWriteOptions = {};
      if (this.job.toolId === "outpaint" && colorOptions.naturalColor) {
        const probe = this.outpaintCalibration;
        if (!probe) {
          outpaintOptions = {
            colorReference: {
              reason:
                "扩图真实校色参考未加载，请重启 ComfyUI 加载新版 Comfdex 扩展；本次保留工作流原色",
            },
          };
        } else {
          if (!probe.raw || !probe.options) {
            if (!probe.rawAsset || !probe.pairAsset)
              throw new AppError(
                "OUTPAINT_COLOR",
                "扩图校色参考尚未返回，结果已保留，请重试回写。",
              );
            this.state("writing", "正在匹配扩图颜色…");
            const [rawBytes, pairBytes] = await Promise.all([
              this.client!.download(probe.rawAsset),
              this.client!.download(probe.pairAsset),
            ]);
            await this.checkpoint();
            const raw = decodePng(rawBytes),
              pair = decodePng(pairBytes);
            const width = pair.width / 2,
              height = pair.height;
            if (
              !Number.isInteger(width) ||
              width < 1 ||
              width > 360 ||
              height > 360 ||
              raw.width !== this.target!.width ||
              raw.height !== this.target!.height
            )
              throw new AppError(
                "OUTPAINT_COLOR",
                "扩图校色参考尺寸不正确，已停止回写。",
              );
            const reference = new Uint8Array(width * height * 4);
            const target = new Uint8Array(reference.length);
            for (let y = 0; y < height; y++) {
              reference.set(
                pair.pixels.subarray(
                  y * pair.width * 4,
                  (y * pair.width + width) * 4,
                ),
                y * width * 4,
              );
              target.set(
                pair.pixels.subarray(
                  (y * pair.width + width) * 4,
                  (y + 1) * pair.width * 4,
                ),
                y * width * 4,
              );
            }
            probe.raw = raw;
            probe.options = {
              colorReference: {
                sample: { data: reference, width, height, components: 4 },
              },
              colorAnalysisTarget: {
                data: target,
                width,
                height,
                components: 4,
              },
            };
          }
          image = probe.raw;
          outpaintOptions = {
            ...probe.options,
            colorFallbackImage: this.result!,
          };
        }
      }
      let color: NaturalColorResult | undefined;
      this.job.layerId = await writeResult(
        this.photoshop,
        this.sessionId,
        this.captured!.document,
        this.target!,
        image,
        layerOverride?.name ?? `Comfdex · ${label}`,
        {
          ...colorOptions,
          ...outpaintOptions,
          ...(layerOverride?.blendMode
            ? { blendMode: layerOverride.blendMode }
            : {}),
          ...(layerOverride?.opacity !== undefined
            ? { opacity: layerOverride.opacity }
            : {}),
          onNaturalColor: (result) => {
            color = result;
            this.recordNaturalColor(result);
          },
        },
      );
      this.state(
        "completed",
        `已回传，${naturalColorMessage(color) || "已完成。"}`,
      );
      this.result = undefined;
      this.captured = undefined;
      this.retryAction = undefined;
    } catch (error) {
      this.state("write-pending", readableError(error));
      if (error instanceof AppError && error.code === "PS_ROLLBACK")
        this.job.canRetry = false;
    }
  }
}
