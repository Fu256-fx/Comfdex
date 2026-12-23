import { AppError, readableError } from "../core/errors";
import { createUuid } from "../core/id";
import { crc32 } from "../core/image-input";
import type { ChatStopSignal } from "../core/prompt-chat";
import type { BasicJob, CloudJob, ReferenceImage } from "../types";
import type { CloudSource } from "../core/cloud-source";
import type { ApiDiscoveryAdapter } from "../services/api-center";
import type { GrsTask } from "../services/grsai";
import type { ImageCache } from "./image-cache";
import { decodeBase64, encodeBase64 } from "../core/base64";
import { imageServiceError } from "../services/image-errors";
import { withPhotoshop } from "./photoshop-queue";
import { writeCloudSelection } from "./write-cloud-selection";
import type { CloudWriteReceipt } from "./write-cloud-selection";
import type { ResultWriteOptions } from "../core/natural-color";

export interface CloudRequest {
  requestId: string;
  serviceId: string;
  modelId: string;
  prompt: string;
  aspectRatio: string;
  imageSize: string;
  images?: string[];
}
export type { CloudJob } from "../types";
export interface CloudOutput {
  write(
    bytes: Uint8Array,
    mime: string,
    source: CloudSource | null,
    color: boolean | ResultWriteOptions,
  ): Promise<CloudWriteReceipt>;
  open(file: any): Promise<void>;
}
export type CloudStartResult = CloudJob & { sourceImage?: ReferenceImage };

type AdapterFor = (id: string) => Promise<ApiDiscoveryAdapter>;

export class CloudJobs {
  private entries = new Map<string, CloudEntry>();
  private pending: CloudEntry[] = [];
  private running = new Set<CloudEntry>();
  private completionOrder = 0;
  private restored = false;

  constructor(
    private photoshop: any,
    private cache: ImageCache,
    private adapterFor: AdapterFor,
    private output?: CloudOutput,
    private concurrency = 4,
    private fetcher: typeof fetch = (url, init) => fetch(url, init),
  ) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1)
      throw new RangeError("Invalid cloud concurrency");
  }
  private create() {
    return new CloudEntry(
      this.photoshop,
      this.cache,
      this.adapterFor,
      this.output,
      this.fetcher,
    );
  }
  private entry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new AppError("GRS_TASK", "云端任务不存在或已清理。");
    return entry;
  }
  list() {
    return Array.from(this.entries.values(), (entry) => entry.get()!);
  }
  get() {
    return (
      this.running.values().next().value?.get() ??
      this.pending[0]?.get() ??
      this.list().pop() ??
      null
    );
  }
  hasActive() {
    return (
      !!this.running.size ||
      [...this.entries.values()].some((entry) => !entry.finished())
    );
  }
  clearFailed() {
    for (const [id, entry] of this.entries)
      if (entry.finished() && entry.get()?.status === "failed") this.entries.delete(id);
  }
  private trimHistory(keep: number) {
    // Keep history metadata separate from the in-memory original image budget.
    let remaining = 32 * 1024 * 1024;
    let slots = 2;
    const newest = [...this.entries.values()].sort((a, b) => b.completedAtOrder - a.completedAtOrder);
    for (const entry of newest) {
      if (this.running.has(entry)) continue;
      if (!entry.get()?.hasImage) continue;
      remaining -= entry.retainBytes(slots-- > 0 ? remaining : 0);
    }
    const done = newest.filter(entry =>
      !this.running.has(entry) && entry.finished() && entry.get()?.status !== "failed",
    );
    for (const entry of done.slice(keep)) this.entries.delete(entry.get()!.id);
  }
  clearResult() {
    if (this.hasActive())
      throw new AppError("TASK_BUSY", "请等待云端任务完成。");
    for (const entry of this.entries.values()) entry.clearResult();
  }
  async restoreLatest() {
    if (this.entries.size || this.restored) return this.get();
    const entry = this.create();
    const job = await entry.restoreLatest();
    if (!this.entries.size && !this.restored && job) {
      this.restored = true;
      this.entries.set(job.id, entry);
      entry.completedAtOrder = ++this.completionOrder;
      this.trimHistory(20);
    }
    return this.get();
  }
  accepted(requestId: string) {
    for (const entry of this.entries.values()) {
      const previous = entry.accepted(requestId);
      if (previous) return previous;
    }
  }
  start(
    request: CloudRequest,
    source?: CloudSource | null,
    sourceImage?: ReferenceImage,
  ): CloudStartResult {
    const previous = this.accepted(request.requestId);
    if (previous) return previous;
    const entry = this.create();
    const job = entry.prepare(request, source, sourceImage);
    this.restored = true;
    this.entries.set(job.id, entry);
    this.pending.push(entry);
    this.drain();
    return { ...entry.get()!, sourceImage };
  }
  private drain() {
    while (this.running.size < this.concurrency && this.pending.length) {
      const entry = this.pending.shift()!;
      this.running.add(entry);
      void entry.execute().finally(() => {
        this.running.delete(entry);
        entry.completedAtOrder = ++this.completionOrder;
        this.trimHistory(20);
        this.drain();
      });
    }
    this.pending.forEach((entry, i) => entry.wait(i + 1));
  }
  async retry(id: string) {
    const entry = this.entry(id);
    entry.prepareRetry(id);
    this.pending.push(entry);
    this.drain();
    return entry.get();
  }
  end(id: string) {
    const entry = this.entry(id);
    const result = entry.end(id);
    if (!this.running.has(entry)) entry.completedAtOrder = ++this.completionOrder;
    this.pending = this.pending.filter((item) => item !== entry);
    this.trimHistory(20);
    this.drain();
    return result;
  }
  preview(id: string) {
    return this.entry(id).preview(id);
  }
  image(id: string) {
    return this.entry(id).image(id);
  }
  async open(id: string) {
    try {
      return await this.entry(id).open(id);
    } finally {
      this.trimHistory(20);
    }
  }
  async writeSelection(
    id: string,
    requestId: string,
    sessionId: string,
    naturalColor: boolean | ResultWriteOptions = false,
    signal?: ChatStopSignal,
  ) {
    try {
      return await this.entry(id).writeSelection(
        id,
        requestId,
        sessionId,
        naturalColor,
        signal,
      );
    } finally {
      this.trimHistory(20);
    }
  }
}

class CloudEntry {
  completedAtOrder = 0;
  private job: CloudJob | null = null;
  private request?: CloudRequest;
  private baseUrl = "";
  private bytes?: Uint8Array;
  private checksum?: number;
  private reading?: Promise<Uint8Array>;
  retainBytes(budget: number) {
    if (this.bytes && this.bytes.length > budget) {
      this.checksum = crc32(this.bytes);
      this.bytes = undefined;
    }
    return this.bytes?.length ?? 0;
  }
  private mime = "";
  private file: any;
  private remote?: GrsTask;
  private runActive = false;
  private stopDownload?: () => void;
  private ending = false;
  private writePromise?: Promise<CloudWriteReceipt>;
  private writeRequestId = "";
  private writeReceipt?: CloudWriteReceipt;
  private opening = false;
  private source?: CloudSource | null;
  private sourceImage?: ReferenceImage;
  constructor(
    private photoshop: any,
    private cache: ImageCache,
    private adapterFor: AdapterFor,
    private output: CloudOutput | undefined,
    private fetcher: typeof fetch,
  ) {}
  finished() {
    return (
      !this.writePromise &&
      !this.opening &&
      !!this.job &&
      ["completed", "failed", "cancelled"].includes(this.job.status)
    );
  }
  wait(position: number) {
    this.job!.queuePosition = position;
    this.state("queued", "排队中（第 " + position + " 位）");
  }
  private ended(): boolean {
    return this.ending || this.job?.status === "cancelled";
  }
  private finishRun() {
    this.runActive = false;
    if (!this.job?.hasImage) this.bytes = undefined;
    if (this.request) this.request.images = undefined;
    if (this.ending || this.job?.status === "failed") {
      this.source = undefined;
      this.sourceImage = undefined;
    }
    if (this.ending && this.job) {
      this.bytes = undefined;
      this.file = undefined;
      const unsubmitted = !!this.job.queuePosition && !this.remote;
      this.remote = undefined;
      Object.assign(this.job, {
        status: "cancelled",
        hasImage: false,
        canRetry: false,
        message: unsubmitted
          ? "已取消排队。"
          : "已结束本机跟踪，已提交的云端任务可能继续处理，可在服务商控制台查看。",
      });
    }
  }
  get(): CloudJob | null {
    return this.job ? { ...this.job } : null;
  }
  async restoreLatest(): Promise<CloudJob | null> {
    if (this.job) return this.get();
    const pattern = /^comfdex-([0-9a-f-]{36})-cloud\.(png|jpg|webp|gif)$/i;
    const entries = (await (await this.cache.folder()).getEntries()).filter(
      (entry: any) => entry.isFile && pattern.test(entry.name),
    );
    const ordered: { name: string; modified: number; index: number }[] = [];
    for (let index = 0; index < entries.length; index++) {
      try {
        const metadata = await entries[index].getMetadata();
        ordered.push({
          name: entries[index].name,
          modified:
            new Date(
              metadata.dateModified ?? metadata.modificationTime ?? 0,
            ).getTime() || 0,
          index,
        });
      } catch {
        /* Ignore inaccessible cache files. */
      }
    }
    ordered.sort((a, b) => b.modified - a.modified || b.index - a.index);
    for (const entry of ordered) {
      try {
        const { file, bytes } = await this.cache.read(entry.name);
        if (this.job) return this.get();
        const png = bytes[0] === 137 && bytes[1] === 80;
        const jpg = bytes[0] === 255 && bytes[1] === 216;
        const gif =
          bytes[0] === 71 &&
          bytes[1] === 73 &&
          bytes[2] === 70 &&
          bytes[3] === 56;
        const webp =
          bytes[0] === 82 &&
          bytes[1] === 73 &&
          bytes[8] === 87 &&
          bytes[9] === 69;
        if (!png && !jpg && !gif && !webp) continue;
        this.bytes = bytes;
        this.source = null;
        this.file = file;
        this.mime = png
          ? "image/png"
          : jpg
            ? "image/jpeg"
            : gif
              ? "image/gif"
              : "image/webp";
        this.job = {
          id: pattern.exec(entry.name)![1],
          engine: "cloud",
          label: "云端缓存",
          createdAt: entry.modified,
          toolId: "cloud",
          status: "completed",
          hasImage: true,
          canRetry: false,
          progress: 100,
          message: "已恢复最近的云端缓存结果。",
        };
        return this.get();
      } catch {
        /* Try the next cached result if this file is incomplete or unreadable. */
      }
    }
    return this.get();
  }
  clearResult() {
    if (this.writePromise)
      throw new AppError("TASK_BUSY", "正在回传图片，请稍后清理缓存。");
    this.bytes = undefined;
    this.file = undefined;
    this.remote = undefined;
    this.writeReceipt = undefined;
    this.writeRequestId = "";
    this.source = undefined;
    this.sourceImage = undefined;
    if (this.job) {
      this.job.hasImage = false;
      if (this.job.status === "completed")
        this.job.message = "云端图片缓存已清理。";
    }
  }
  private state(status: BasicJob["status"], message: string) {
    if (this.job && !this.ended()) Object.assign(this.job, { status, message });
  }
  accepted(requestId: string): CloudStartResult | undefined {
    if (requestId && this.request?.requestId === requestId && this.job)
      return { ...this.get()!, sourceImage: this.sourceImage };
  }
  prepare(
    request: CloudRequest,
    source?: CloudSource | null,
    sourceImage?: ReferenceImage,
  ): CloudStartResult {
    if (!request.requestId || !request.serviceId)
      throw new AppError("CLOUD_INPUT", "请先选择服务与模型。");
    this.request = { ...request, images: request.images?.slice() };
    this.source = source;
    this.sourceImage = sourceImage;
    this.job = {
      id: createUuid(),
      requestId: request.requestId,
      engine: "cloud",
      createdAt: Date.now(),
      label: request.modelId,
      documentName: source?.document.name,
      toolId: "cloud",
      status: "validating",
      message: "正在连接图像服务…",
      hasImage: false,
      hasPhotoshopSource: !!source,
      serviceId: request.serviceId,
      modelId: request.modelId,
      canRetry: false,
    };
    return { ...this.job, sourceImage };
  }
  async execute() {
    delete this.job!.queuePosition;
    this.runActive = true;
    try {
      if (this.remote) {
        this.state("downloading", "正在获取原云端任务…");
        await this.collect();
      } else {
        this.state("validating", "正在连接图像服务…");
        await this.run();
      }
    } catch (error) {
      this.state("failed", readableError(error));
      this.job!.errorCode =
        error instanceof AppError ? error.code : "CLOUD_ERROR";
    } finally {
      this.finishRun();
    }
  }
  private async run() {
    const adapter = await this.adapterFor(this.request!.serviceId);
    if (this.ended()) return;
    this.baseUrl = adapter.baseUrl;
    this.state("running", "图像模型正在生成…");
    try {
      this.remote = await adapter.startImage(this.request!);
      this.request!.images = undefined;
      if (this.ended()) return;
    } catch (error) {
      if (
        error instanceof AppError &&
        ["API_TIMEOUT", "API_NETWORK"].includes(error.code)
      ) {
        this.state(
          "write-pending",
          `${readableError(error)} 提交结果尚未确认，请先检查服务商记录，避免重复提交。`,
        );
        return;
      }
      throw error;
    }
    if (!this.remote?.id)
      throw new AppError(
        "CLOUD_RESPONSE",
        "图像服务未返回有效结果或任务 ID，请检查服务商记录。",
      );
    this.job!.promptId = this.remote.id;
    this.job!.canRetry = true;
    await this.collect();
  }
  private async collect() {
    const deadline = Date.now() + 45 * 60 * 1000;
    try {
      while (this.remote?.status !== "succeeded") {
        if (this.ended()) return;
        if (["failed", "violation"].includes(this.remote?.status ?? ""))
          throw (
            imageServiceError(this.remote) ??
            new AppError(
              "GRS_FAILED",
              "图像服务返回生成失败，请检查服务商任务记录。",
            )
          );
        if (this.remote?.status !== "running")
          throw new AppError(
            "GRS_RESPONSE",
            "图像服务返回了未知任务状态，请检查服务商记录。",
          );
        if (Date.now() > deadline)
          throw new AppError(
            "GRS_WAIT",
            "等待超过 45 分钟，可重试读取原任务。",
          );
        this.state(
          "running",
          `正在生成${typeof this.remote?.progress === "number" ? ` ${this.remote.progress}%` : ""}…`,
        );
        if (typeof this.remote?.progress === "number")
          this.job!.progress = Math.max(
            this.job!.progress ?? 0,
            Math.min(90, this.remote.progress * 0.9),
          );
        await new Promise((resolve) => setTimeout(resolve, 3000));
        if (this.ended()) return;
        const adapter = await this.adapterFor(this.request!.serviceId);
        if (this.ended()) return;
        if (adapter.baseUrl !== this.baseUrl)
          throw new AppError(
            "API_CHANGED",
            "任务服务地址已变化，请恢复原地址后重试获取结果。",
          );
        this.remote = await adapter.imageStatus(this.job!.promptId!);
      }
      if (this.ended()) return;
      const source = this.remote.results?.[0];
      if (!source?.url && !source?.dataUrl)
        throw new AppError("CLOUD_IMAGE", "任务成功但未返回图片。");
      this.state("downloading", "正在保存生成结果到图片缓存…");
      this.job!.progress = 94;
      if (source.dataUrl) {
        const match = source.dataUrl.match(
          /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/=]+)$/,
        );
        if (!match)
          throw new AppError(
            "CLOUD_IMAGE_FORMAT",
            "图像接口返回的图片格式不正确。",
          );
        this.bytes = decodeBase64(match[1]);
      } else {
        const target = new URL(source.url!);
        if (target.protocol !== "https:" || target.username || target.password)
          throw new AppError("GRS_IMAGE_URL", "图像服务返回的图片地址不合法。");
        let timer: ReturnType<typeof setTimeout>;
        const controller =
          typeof AbortController === "undefined"
            ? undefined
            : new AbortController();
        try {
          this.bytes = await Promise.race([
            (async () => {
              const response = await this.fetcher(target.toString(), {
                redirect: "error",
                signal: controller?.signal,
              }).catch((error) => {
                if (
                  error instanceof AppError &&
                  ["PROXY_FAILED", "PROXY_INVALID"].includes(error.code)
                )
                  throw error;
                throw new AppError(
                  "CLOUD_DOWNLOAD_NETWORK",
                  "生成已完成，但图片下载连接失败，请检查网络后重试获取原结果。",
                  true,
                );
              });
              if (!response.ok)
                throw new AppError(
                  "GRS_DOWNLOAD",
                  `图片下载失败（HTTP ${response.status}）。`,
                );
              if (this.ended()) throw new AppError("TASK_CANCELLED", "已停止下载。");
              if (Number(response.headers?.get("content-length")) > 100 * 1024 * 1024) {
                controller?.abort();
                throw new AppError("OUTPUT_SIZE", "图片超过 100 MB。");
              }
              const bytes = new Uint8Array(await response.arrayBuffer());
              if (bytes.length > 100 * 1024 * 1024)
                throw new AppError("OUTPUT_SIZE", "图片超过 100 MB。");
              return bytes;
            })(),
            new Promise<never>((_, reject) => {
              // Some UXP fetch implementations ignore AbortSignal. Stop waiting
              // as well, so a late response can never revive the cancelled job.
              this.stopDownload = () => {
                reject(new AppError("TASK_CANCELLED", "已停止下载。"));
                controller?.abort();
              };
              timer = setTimeout(() => {
                reject(
                  new AppError(
                    "GRS_DOWNLOAD",
                    "图片下载超时，可重试获取已有结果。",
                  ),
                );
                controller?.abort();
              }, 60000);
            }),
          ]);
        } finally {
          clearTimeout(timer!);
          this.stopDownload = undefined;
        }
      }
      if (this.ended()) {
        this.bytes = undefined;
        return;
      }
      const png = this.bytes[0] === 137 && this.bytes[1] === 80;
      const jpg = this.bytes[0] === 255 && this.bytes[1] === 216;
      const webp = this.bytes[0] === 82 && this.bytes[8] === 87;
      const gif =
        this.bytes[0] === 71 &&
        this.bytes[1] === 73 &&
        this.bytes[2] === 70 &&
        this.bytes[3] === 56;
      if (!png && !jpg && !webp && !gif)
        throw new AppError(
          "GRS_IMAGE_FORMAT",
          "返回文件不是 PNG、JPEG、WebP 或 GIF 图片。",
        );
      this.mime = png
        ? "image/png"
        : jpg
          ? "image/jpeg"
          : gif
            ? "image/gif"
            : "image/webp";
      this.file = await this.cache.write(
        this.bytes,
        `comfdex-${this.job!.id}-cloud.${png ? "png" : jpg ? "jpg" : gif ? "gif" : "webp"}`,
      );
      if (this.ended()) {
        this.bytes = undefined;
        return;
      }
      this.job!.hasImage = true;
      this.job!.canRetry = false;
      this.remote = undefined;
      this.job!.progress = 100;
      this.state("completed", "图片生成完成，结果已保存到缓存。");
    } catch (error) {
      this.state(
        ["failed", "violation"].includes(this.remote?.status ?? "")
          ? "failed"
          : "write-pending",
        `${readableError(error)}${this.remote?.status === "failed" || this.remote?.status === "violation" ? "" : " 可重试获取原任务。"}`,
      );
      if (this.job) {
        this.job.errorCode =
          error instanceof AppError ? error.code : "CLOUD_DOWNLOAD";
        this.job.canRetry =
          this.job.status === "write-pending" && !!this.remote?.id;
      }
    }
  }
  prepareRetry(id: string) {
    if (
      !this.job ||
      this.job.id !== id ||
      this.job.status !== "write-pending" ||
      !this.remote?.id
    )
      throw new AppError(
        "GRS_RETRY",
        "当前没有可重试的云端任务 ID，请检查服务商控制台。",
      );
    delete this.job.errorCode;
    this.job.canRetry = false;
  }
  end(id: string) {
    if (
      !this.job ||
      this.job.id !== id ||
      ["completed", "failed", "cancelled"].includes(this.job.status)
    )
      throw new AppError("GRS_TASK", "当前任务状态无法结束跟踪。");
    this.state(
      this.runActive ? "cancelling" : "cancelled",
      "正在结束本机跟踪，已提交的云端任务可能继续处理。",
    );
    this.ending = true;
    this.stopDownload?.();
    if (!this.runActive) this.finishRun();
    delete this.job.queuePosition;
    return this.get();
  }
  async preview(id: string) {
    const { bytes, mime } = await this.image(id);
    return {
      dataUrl: "data:" + mime + ";base64," + encodeBase64(bytes),
    };
  }
  private async reload(file: any) {
    let bytes: Uint8Array;
    try {
      bytes = await this.cache.readFile(file);
    } catch {
      throw new AppError("CACHE_MISSING", "无法读取原缓存图片，请检查文件是否已移动或删除。");
    }
    if (file !== this.file || !this.job?.hasImage)
      throw new AppError("CACHE_MISSING", "缓存图片已清理。");
    if (crc32(bytes) !== this.checksum)
      throw new AppError("CACHE_CHANGED", "缓存图片已更改，无法使用原任务结果。");
    return bytes;
  }
  async image(id: string) {
    if (!this.job?.hasImage || this.job.id !== id || !this.file)
      throw new AppError("CLOUD_IMAGE", "当前没有可保存的结果。");
    if (this.bytes) return { bytes: this.bytes, mime: this.mime };
    this.reading ??= this.reload(this.file).finally(() => { this.reading = undefined; });
    return { bytes: await this.reading, mime: this.mime };
  }
  async writeSelection(
    id: string,
    requestId: string,
    sessionId: string,
    naturalColor: boolean | ResultWriteOptions = false,
    signal?: ChatStopSignal,
  ): Promise<CloudWriteReceipt> {
    if (
      !this.job ||
      this.job.id !== id ||
      !this.job.hasImage ||
      !this.file
    )
      throw new AppError(
        "CLOUD_IMAGE",
        "生成结果已清理或不再可用，请重新生成图片。",
      );
    if (
      typeof requestId !== "string" ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId)
    )
      throw new AppError("CLOUD_WRITE_ID", "回传标识无效，请重载插件后重试。");
    if (this.writePromise) {
      if (this.writeRequestId === requestId) return this.writePromise;
      throw new AppError("TASK_BUSY", "正在回传这张图片，请等待完成。");
    }
    if (this.writeRequestId === requestId && this.writeReceipt)
      return { ...this.writeReceipt, bounds: { ...this.writeReceipt.bounds } };
    this.writeRequestId = requestId;
    this.writeReceipt = undefined;
    this.job.writing = true;
    this.writePromise = withPhotoshop(this.photoshop, async () => {
      const { bytes } = await this.image(id);
      if (signal?.aborted) throw new AppError("CHAT_STOPPED", "已停止回复。");
      return this.output
        ? this.output.write(
            bytes,
            this.mime,
            this.source ?? null,
            naturalColor,
          )
        : writeCloudSelection(
            this.photoshop,
            sessionId,
            this.cache,
            bytes,
            this.mime,
            naturalColor,
            this.source,
          );
    });
    try {
      const receipt = await this.writePromise;
      this.writeReceipt = receipt;
      this.job.returned = true;
      return { ...receipt, bounds: { ...receipt.bounds } };
    } finally {
      this.job.writing = false;
      this.writePromise = undefined;
    }
  }
  async open(id: string) {
    if (this.writePromise || this.opening)
      throw new AppError("TASK_BUSY", "正在打开或回传图片，请等待完成。");
    if (!this.job || this.job.id !== id || !this.file)
      throw new AppError("GRS_IMAGE", "当前没有可打开结果。");
    this.opening = true;
    try {
      await withPhotoshop(this.photoshop, () =>
        this.output
          ? this.output.open(this.file)
          : this.photoshop.core.executeAsModal(
              () => this.photoshop.app.open(this.file),
              { commandName: "Comfdex 打开云端生成图片" },
            ),
      );
    } finally {
      this.opening = false;
    }
    return { opened: true };
  }
}
