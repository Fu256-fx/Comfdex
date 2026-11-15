import { SDPPP_RUNTIME_CHANNEL } from "../core/sdppp-runtime";
import type { SdpppSnapshot, SdpppWidget } from "../core/sdppp-runtime";
import { connectSdppp } from "../services/sdppp-connection";
// @ts-ignore ComfyUI supplies its frontend transport at runtime.
import { api } from "../../scripts/api.js";

type Adapter = {
  formatter: (node: any) => any;
  setter?: (node: any, index: number, value: any) => boolean;
};

// Runs only inside Comfdex's own ComfyUI frame, never in a user's editor tab.
export function installSdpppRuntime(app: any) {
  const token = new URLSearchParams(location.search).get("comfdex_sdppp");
  if (!token || window.parent === window) return;
  const adapters: [string, Adapter][] = [];
  let loaded = false;
  let serial = Promise.resolve();
  let revision = 0;
  let queued:
    | {
        accept: (response: any) => void;
        reject: (error: Error) => void;
        finished: Promise<void>;
      }
    | undefined;
  const blockedQueue = async () => {
    throw new Error("请从 Comfdex 的运行按钮提交工作流。");
  };
  api.queuePrompt = blockedQueue;
  let prepared:
    | { prompt: any; canvasText: string; workflowCanvasText: string }
    | undefined;
  let disconnect: (() => void) | undefined;
  let parentOrigin = "*";
  const nativeCalls = new Map<
    string,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  function native(
    op: "sdppp.inspect" | "sdppp.call",
    payload?: unknown,
    timeout = 60000,
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        nativeCalls.delete(id);
        reject(new Error("Photoshop 的 SDPPP 操作超时。"));
      }, timeout);
      nativeCalls.set(id, { resolve, reject, timer });
      window.parent.postMessage(
        {
          channel: SDPPP_RUNTIME_CHANNEL,
          token,
          id,
          nativeRequest: true,
          op,
          payload,
        },
        parentOrigin,
      );
    });
  }
  const title = (node: any) => (globalThis as any).sdpppX.getNodeTitle(node);
  const find = (node: any) =>
    adapters.find(([pattern]) =>
      new RegExp(
        `^${pattern
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*")
          .replace(/\?/g, ".")}$`,
      ).test(node.type),
    )?.[1];
  const fallback = () =>
    adapters.find(([pattern]) => pattern === "__DEFAULT__")?.[1];

  async function loadAdapters() {
    if (loaded) return;
    const deadline = Date.now() + 45000;
    while (!app.graph || !(globalThis as any).sdpppX?.getNodeTitle) {
      if (Date.now() > deadline)
        throw new Error("ComfyUI 或 SDPPP 前端尚未就绪，请重新读取。");
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const paths: string[] = await (await fetch("/extensions")).json();
    const source = paths.find((path) =>
      /\/sdppp-custom\.js(?:\?|$)/.test(path),
    );
    if (!source || !(globalThis as any).sdpppX?.getNodeTitle)
      throw new Error("请在 ComfyUI 安装并启用 SDPPP 声明扩展，然后重新连接。");
    const module = await import(/* @vite-ignore */ source);
    module.default(
      {
        widgetable: {
          add(pattern: string, adapter: Adapter | Adapter["formatter"]) {
            adapters.push([
              pattern,
              typeof adapter === "function" ? { formatter: adapter } : adapter,
            ]);
          },
        },
      },
      2,
    );
    loaded = true;
  }

  function snapshot(): SdpppSnapshot {
    // Conditional image titles are recomputed by the original formatter.
    for (const node of app.graph.nodes ?? app.graph._nodes) {
      if (node.type === "PrimitiveBoolean") find(node)?.formatter(node);
    }
    const errors: string[] = [];
    const nodes: SdpppSnapshot["nodes"] = [];
    for (const node of app.graph.nodes ?? app.graph._nodes) {
      if (
        node.mode !== 0 ||
        !node.widgets?.length ||
        title(node).startsWith(".")
      )
        continue;
      try {
        const adapter = find(node);
        let formatted = adapter?.formatter(node);
        if (!formatted && title(node).startsWith("#"))
          formatted = fallback()?.formatter(node);
        if (!formatted) continue;
        const widgets: SdpppWidget[] = formatted.widgets.map(
          (widget: any, index: number) => {
            let values = widget.options?.values;
            if (typeof values === "function") values = values();
            if (values && !Array.isArray(values)) values = Object.keys(values);
            if (
              widget.value !== null &&
              !["string", "number", "boolean"].includes(typeof widget.value)
            )
              throw new Error(
                `控件 ${widget.name ?? index} 的类型 ${widget.outputType} 尚未接入`,
              );
            return JSON.parse(
              JSON.stringify({
                ...widget,
                index,
                options: {
                  ...widget.options,
                  values,
                  ...(node.type === "LoadImageMask"
                    ? {
                        comfdex_mask_channel:
                          node.widgets.find(
                            (item: any) => item.name === "channel",
                          )?.value ?? "alpha",
                      }
                    : {}),
                },
              }),
            );
          },
        );
        nodes.push({
          id: String(node.id),
          type: node.type,
          title: formatted.title,
          hint: node.properties?.["#sdppp_label"],
          widgets,
        });
      } catch (error) {
        errors.push(
          `${title(node)}：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    nodes.sort((a, b) =>
      a.title.replace(/^#\s*/, "").localeCompare(b.title.replace(/^#\s*/, "")),
    );
    const all = app.graph.nodes ?? app.graph._nodes;
    return {
      nodes,
      errors,
      imageNodes: all
        .filter(
          (n: any) =>
            n.mode === 0 &&
            ["LoadImage", "LoadImageMask"].includes(n.type) &&
            !title(n).startsWith("."),
        )
        .map((n: any) => ({
          id: String(n.id),
          title: title(n),
          mask: n.type === "LoadImageMask",
        })),
      outputs: all
        .filter(
          (n: any) =>
            n.mode === 0 && ["SaveImage", "PreviewImage"].includes(n.type),
        )
        .map((n: any) => ({ id: String(n.id), title: title(n), type: n.type })),
      canvasText: JSON.stringify(app.graph.serialize()),
    };
  }

  async function execute(action: string, payload: any) {
    if (action === "hello")
      return {
        ready: Boolean(app.graph && (globalThis as any).sdpppX?.getNodeTitle),
      };
    if (action === "connect") {
      disconnect ??= connectSdppp(location.origin, native, (error) =>
        window.parent.postMessage(
          { channel: SDPPP_RUNTIME_CHANNEL, token, errorNotice: error },
          parentOrigin,
        ),
      );
      return {};
    }
    await loadAdapters();
    if (action === "load") {
      if (queued) throw new Error("请等待当前任务提交确认后，再切换工作流。");
      const canvas = JSON.parse(payload.text);
      await app.loadGraphData(canvas);
      await new Promise((resolve) => setTimeout(resolve, 250));
      revision++;
      prepared = undefined;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { ...snapshot(), revision };
    }
    if (action === "snapshot") return { ...snapshot(), revision };
    if (action === "result") {
      for (const [id, output] of Object.entries(payload.outputs ?? {})) {
        app.graph.getNodeById(Number(id))?.onExecuted?.(output);
      }
      return { ...snapshot(), revision };
    }
    if (action === "set") {
      if (payload.revision !== revision)
        throw new Error("工作流已切换，请重新读取参数。");
      const node = app.graph.getNodeById(Number(payload.nodeId));
      const exposed = snapshot()
        .nodes.find((item) => item.id === payload.nodeId)
        ?.widgets.find((widget) => widget.index === payload.index);
      if (!node || !exposed) throw new Error("声明参数已变化，请重新读取。");
      const adapter = find(node) ?? fallback();
      if (!adapter?.setter?.(node, payload.index, payload.value)) {
        const widget = node.widgets[payload.index];
        if (!widget) throw new Error("原控件不存在，无法无损更新。");
        widget.value = payload.value;
        widget.callback?.(payload.value);
      }
      prepared = undefined;
      await new Promise((resolve) => setTimeout(resolve, 120));
      return { ...snapshot(), revision };
    }
    if (action === "prepare") {
      if (prepared) return prepared;
      const state = snapshot();
      if (state.errors.length) throw new Error(state.errors.join("\n"));
      let captured: any;
      let expose!: (value: any) => void;
      let fail!: (error: Error) => void;
      const ready = new Promise<any>((resolve, reject) => {
        expose = resolve;
        fail = reject;
      });
      let accept!: (value: any) => void;
      let reject!: (error: Error) => void;
      const acknowledgement = new Promise<any>((resolve, rejectOperation) => {
        accept = resolve;
        reject = rejectOperation;
      });
      // Let ComfyUI run every node's real queue hooks and serializer, but send
      // the prompt through Comfdex's owned task queue and Photoshop writeback.
      api.queuePrompt = async (_number: unknown, prompt: any) => {
        if (captured)
          throw new Error("该工作流一次提交了多个任务，无法无损接管。");
        captured = prompt;
        expose(prompt);
        return acknowledgement;
      };
      const finished = (async () => {
        try {
          await app.queuePrompt(0, 1);
          if (!captured)
            fail(new Error("ComfyUI 未能生成可执行任务，请检查节点依赖。"));
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)));
        } finally {
          api.queuePrompt = blockedQueue;
        }
      })();
      queued = { accept, reject, finished };
      try {
        await ready;
      } catch (error) {
        queued = undefined;
        throw error;
      }
      if (!captured?.output)
        throw new Error("ComfyUI 未能生成可执行工作流，请检查节点依赖。");
      prepared = {
        prompt: captured.output,
        canvasText: JSON.stringify(app.graph.serialize()),
        workflowCanvasText: JSON.stringify(
          captured.workflow ?? app.graph.serialize(),
        ),
      };
      return prepared;
    }
    if (action === "committed" || action === "rejected") {
      if (queued) {
        if (action === "committed")
          queued.accept({
            prompt_id: payload.promptId ?? crypto.randomUUID(),
            number: 0,
            node_errors: {},
          });
        else queued.reject(new Error("Comfdex 未提交此任务。"));
        await queued.finished;
        queued = undefined;
      }
      prepared = undefined;
      return { ...snapshot(), revision };
    }
    throw new Error("未知的工作流操作。");
  }
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (
      event.source !== window.parent ||
      data?.channel !== SDPPP_RUNTIME_CHANNEL ||
      data.token !== token ||
      typeof data.id !== "string"
    )
      return;
    parentOrigin = event.origin === "null" ? "*" : event.origin;
    if (data.nativeResult) {
      const operation = nativeCalls.get(data.id);
      if (operation) {
        clearTimeout(operation.timer);
        nativeCalls.delete(data.id);
        data.ok
          ? operation.resolve(data.result)
          : operation.reject(new Error(data.error));
      }
      return;
    }
    const respond = (value: unknown) =>
      window.parent.postMessage(
        {
          channel: SDPPP_RUNTIME_CHANNEL,
          token,
          id: data.id,
          ...(value as object),
        },
        event.origin === "null" ? "*" : event.origin,
      );
    serial = serial.then(async () => {
      try {
        respond({
          ok: true,
          result: await execute(data.action, data.payload ?? {}),
        });
      } catch (error) {
        respond({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  });
  window.addEventListener("beforeunload", () => disconnect?.());
}
