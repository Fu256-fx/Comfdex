import React, { useEffect, useRef, useState } from "react";
import type { BasicJob, StoredState, ReferenceImage } from "../types";
import type { CloudJob } from "../host/cloud-jobs";
import type { CloudWriteReceipt } from "../host/write-cloud-selection";
import { naturalColorMessage } from "../core/natural-color";
import { ApiCenter } from "../services/api-center";
import { imageOptions } from "../services/image-api";
import { isPhotoshopHost, requestHost } from "../services/bridge";
import { createUuid } from "../core/id";
import { readableError } from "../core/errors";
import { Field } from "./fields";
import { Icon } from "./icons";

export function CloudPanel({
  active,
  state,
  prompt,
  setPrompt,
  job,
  onJob,
  openSettings,
  saveSelection,
}: {
  active: boolean;
  state: StoredState;
  prompt: string;
  setPrompt: (value: string) => void;
  job: BasicJob | null;
  onJob: (value: BasicJob | null) => void;
  openSettings: (serviceId?: string) => void;
  saveSelection: (key: string) => Promise<void>;
}) {
  const models = new ApiCenter(state.apiServices).modelsFor("image-generate");
  for (const item of new ApiCenter(state.apiServices).modelsFor("image-edit"))
    if (
      !models.some(
        (entry) =>
          entry.service.id === item.service.id &&
          entry.model.id === item.model.id,
      )
    )
      models.push(item);
  const imageServices = state.apiServices.filter((service) =>
    models.some((item) => item.service.id === service.id),
  );
  const [modelKey, setModelKey] = useState(state.config.cloudModelKey ?? "");
  const [credentials, setCredentials] = useState<Record<string, boolean>>({});
  const [checking, setChecking] = useState(true);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const [aspect, setAspect] = useState("auto");
  const [imageSize, setImageSize] = useState("auto");
  const [starting, setStarting] = useState(false);
  const [opening, setOpening] = useState(false);
  const [returning, setReturning] = useState(false);
  const [returnFeedback, setReturnFeedback] = useState<{
    text: string;
    error?: boolean;
  }>();
  const returnToken = useRef("");
  const resultAction = useRef(false);
  const [preview, setPreview] = useState("");
  const [useSelection, setUseSelection] = useState(true);
  const [sourceImage, setSourceImage] = useState<ReferenceImage>();
  const [references, setReferences] = useState<ReferenceImage[]>([]);
  const [imageBusy, setImageBusy] = useState(false);
  const preparedSource = useRef<string>();
  const requestId = useRef("");
  const native = isPhotoshopHost();
  useEffect(() => {
    const clear = () => {
      setSourceImage(undefined);
      setReferences([]);
      setPreview("");
      preparedSource.current = undefined;
      requestId.current = "";
      returnToken.current = "";
      setReturnFeedback(undefined);
    };
    window.addEventListener("comfdex-cache-changed", clear);
    return () => window.removeEventListener("comfdex-cache-changed", clear);
  }, []);
  const selected =
    models.find(
      ({ service, model }) => `${service.id}:${model.id}` === modelKey,
    ) ??
    models.find(({ service }) => credentials[service.id]) ??
    models[0];
  const options = selected
    ? imageOptions(selected.service, selected.model.id)
    : { pixels: false, ratios: ["auto"], sizes: ["auto"], gifOnly: false };
  const aspectRatio = options.ratios.includes(aspect)
    ? aspect
    : options.ratios[0];
  const resolution = options.sizes.includes(imageSize)
    ? imageSize
    : options.sizes[0];
  const configured = !!selected && credentials[selected.service.id] === true;
  const running =
    !!job && !["completed", "failed", "cancelled"].includes(job.status);
  const cloud = job?.toolId === "cloud" ? (job as CloudJob) : null;
  useEffect(() => {
    let alive = true;
    if (active && native && !running && !cloud?.hasImage)
      void requestHost<CloudJob | null>("cloud.restore", undefined, 20000)
        .then((restored) => {
          if (alive && restored?.hasImage) onJob(restored);
        })
        .catch(() => {});
    return () => {
      alive = false;
    };
  }, [active, native, running, cloud?.hasImage]);
  useEffect(() => {
    returnToken.current = "";
    setReturnFeedback(undefined);
  }, [cloud?.id]);
  async function returnToSelection() {
    if (!cloud?.hasImage || resultAction.current) return;
    resultAction.current = true;
    setReturning(true);
    setReturnFeedback(undefined);
    returnToken.current ||= createUuid();
    try {
      const receipt = await requestHost<CloudWriteReceipt>(
        "cloud.writeSelection",
        { id: cloud.id, requestId: returnToken.current },
        120000,
      );
      returnToken.current = "";
      setReturnFeedback({
        text: `已回传到选区。${naturalColorMessage(receipt.naturalColor)}`,
      });
    } catch (error) {
      setReturnFeedback({
        text: `回传失败：${readableError(error)}`,
        error: true,
      });
    } finally {
      setReturning(false);
      resultAction.current = false;
    }
  }
  useEffect(() => {
    if (cloud?.id) {
      requestId.current = "";
      preparedSource.current = undefined;
    }
  }, [cloud?.id]);
  useEffect(() => {
    let alive = true;
    if (!active) return;
    if (!native) {
      setChecking(false);
      return;
    }
    setChecking(true);
    void Promise.all(
      state.apiServices
        .filter((service) =>
          service.models.some(
            (model) =>
              model.capabilities.includes("image-generate") ||
              model.capabilities.includes("image-edit"),
          ),
        )
        .map(async (service) => {
          try {
            return [
              service.id,
              (
                await requestHost<{ configured: boolean }>("api.key.status", {
                  id: service.id,
                })
              ).configured,
            ] as const;
          } catch {
            return [service.id, false] as const;
          }
        }),
    ).then((entries) => {
      if (alive) {
        setCredentials(Object.fromEntries(entries));
        setChecking(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [active, state.apiServices, native]);
  useEffect(() => {
    let alive = true;
    if (active && native && useSelection)
      void requestHost<ReferenceImage>("reference.capture", undefined, 45000)
        .then((image) => {
          if (alive) setSourceImage(image);
        })
        .catch(() => {});
    return () => {
      alive = false;
    };
  }, [active, native, useSelection]);
  async function imageAction(pick: boolean, source = false) {
    setImageBusy(true);
    setFeedback(undefined);
    try {
      if (source)
        setSourceImage(
          await requestHost<ReferenceImage>(
            "reference.capture",
            undefined,
            45000,
          ),
        );
      else {
        const images = pick
          ? await requestHost<ReferenceImage[]>(
              "reference.pick",
              undefined,
              300000,
            )
          : [
              await requestHost<ReferenceImage>(
                "reference.capture",
                undefined,
                45000,
              ),
            ];
        if (references.length + images.length + (useSelection ? 1 : 0) > 6)
          throw new Error("本次最多使用 6 张图片，请先移除多余参考图。");
        setReferences((previous) => [...previous, ...images]);
      }
    } catch (error) {
      setFeedback({ text: readableError(error), error: true });
    } finally {
      setImageBusy(false);
    }
  }
  useEffect(() => {
    let alive = true;
    setPreview("");
    if (cloud?.hasImage)
      void requestHost<{ dataUrl: string }>(
        "cloud.preview",
        { id: cloud.id },
        20000,
      )
        .then((result) => {
          if (alive) setPreview(result.dataUrl);
        })
        .catch((error) => {
          if (alive) setFeedback({ text: readableError(error), error: true });
        });
    return () => {
      alive = false;
    };
  }, [cloud?.id, cloud?.hasImage]);
  function select(key: string) {
    requestId.current = "";
    preparedSource.current = undefined;
    setModelKey(key);
    setFeedback(undefined);
    setAspect("auto");
    setImageSize("auto");
    void saveSelection(key).catch((error) =>
      setFeedback({ text: readableError(error), error: true }),
    );
  }
  return (
    <div className="cloud-studio">
      <div className="cloud-compose">
        <div className="cloud-connection-fields">
          <Field label="服务">
            <select
              aria-label="云端服务"
              value={selected?.service.id ?? ""}
              disabled={!imageServices.length || starting || running}
              onChange={(event) => {
                const model = models.find(
                  (item) => item.service.id === event.target.value,
                );
                if (model) select(`${model.service.id}:${model.model.id}`);
              }}
            >
              {!imageServices.length && (
                <option value="">先添加图像服务</option>
              )}
              {imageServices.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="图像模型">
            <select
              aria-label="云端图像模型"
              value={selected?.model.id ?? ""}
              disabled={!selected || starting || running}
              onChange={(event) => {
                if (selected)
                  select(`${selected.service.id}:${event.target.value}`);
              }}
            >
              {!selected && <option value="">先添加生图模型</option>}
              {models
                .filter((item) => item.service.id === selected?.service.id)
                .map(({ model }) => (
                  <option key={model.id} value={model.id}>
                    {model.label}
                  </option>
                ))}
            </select>
          </Field>
          <button
            className="icon-button"
            aria-label="配置所选图像服务"
            title="配置所选图像服务"
            onClick={() => openSettings(selected?.service.id)}
          >
            <Icon name="settings" size={17} />
          </button>
        </div>
        {(!selected || !configured || state.config.localOnly || !native) && (
          <div className="cloud-connection-note" role="status">
            <span>
              {!native
                ? "在 Photoshop 插件中配置连接后生成。"
                : !selected
                  ? "在设置中导入或添加一个图像模型。"
                  : checking
                    ? "正在检查所选服务的凭据…"
                    : !configured
                      ? `尚未为「${selected.service.name}」保存有效 Key。`
                      : "云端请求已暂停，请在设置中启用连接。"}
            </span>
            <button
              className="text-button"
              onClick={() => openSettings(selected?.service.id)}
            >
              {!selected ? "添加连接" : "配置此服务"}
              <Icon name="arrow" size={12} />
            </button>
          </div>
        )}
        <div className="cloud-input-images">
          <div className="cloud-input-heading">
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label="使用 PS 当前选区"
                checked={useSelection}
                disabled={
                  starting ||
                  running ||
                  imageBusy ||
                  (!useSelection && references.length > 5)
                }
                onChange={(event) => setUseSelection(event.target.checked)}
              />
              使用 PS 当前选区
            </label>
            {useSelection && (
              <button
                className="text-button"
                disabled={!native || imageBusy || starting || running}
                onClick={() => void imageAction(false, true)}
              >
                刷新选区
              </button>
            )}
          </div>
          {useSelection && (
            <div className="cloud-source-image">
              {sourceImage ? (
                <>
                  <img src={sourceImage.previewDataUrl} alt="PS 输入图片" />
                  <div>
                    <span>{sourceImage.label}</span>
                    <small>
                      {sourceImage.width} × {sourceImage.height}
                      {sourceImage.noSelection ? " · 无选区，使用整幅画布" : ""}
                    </small>
                  </div>
                </>
              ) : (
                <span>生成时自动读取当前 PS 选区；无选区时使用整幅画布。</span>
              )}
            </div>
          )}
          <div className="cloud-reference-toolbar">
            <span>参考图 {references.length}</span>
            <button
              className="text-button"
              disabled={
                !native ||
                imageBusy ||
                starting ||
                running ||
                references.length + (useSelection ? 1 : 0) >= 6
              }
              onClick={() => void imageAction(true)}
            >
              上传参考图
            </button>
            <button
              className="text-button"
              disabled={
                !native ||
                imageBusy ||
                starting ||
                running ||
                references.length + (useSelection ? 1 : 0) >= 6
              }
              onClick={() => void imageAction(false)}
            >
              从选区添加
            </button>
          </div>
          {!!references.length && (
            <div className="cloud-reference-list">
              {references.map((image, index) => (
                <div className="cloud-reference-card" key={image.name}>
                  <img src={image.previewDataUrl} alt={`参考图 ${index + 1}`} />
                  <span title={image.label}>{image.label}</span>
                  <button
                    className="icon-button"
                    aria-label={`移除参考图 ${index + 1}`}
                    disabled={starting || running || imageBusy}
                    onClick={() =>
                      setReferences((previous) =>
                        previous.filter((item) => item.name !== image.name),
                      )
                    }
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}
          <p className="cloud-request-note">
            {imageBusy
              ? "正在读取图片…"
              : useSelection
                ? "生成时会重新读取最新选区。图片只在点击生成后发送给所选服务。"
                : "使用上传的参考图进行图生图，请至少添加一张。"}
          </p>
        </div>
        <Field label="提示词">
          <textarea
            aria-label="云端提示词"
            rows={5}
            maxLength={20000}
            value={prompt}
            placeholder="描述如何修改输入图片，以及需要保留的内容…"
            onChange={(event) => setPrompt(event.target.value)}
          />
        </Field>
        <div className="cloud-size-fields">
          <Field label={options.pixels ? "图片尺寸" : "画面比例"}>
            <select
              aria-label="云端画面比例"
              value={aspectRatio}
              onChange={(event) => setAspect(event.target.value)}
            >
              {options.ratios.map((ratio) => (
                <option key={ratio} value={ratio}>
                  {ratio === "auto" ? "AUTO · 模型默认" : ratio}
                </option>
              ))}
            </select>
          </Field>
          {!options.pixels && (
            <Field label="输出大小">
              <select
                aria-label="云端清晰度"
                value={resolution}
                onChange={(event) => setImageSize(event.target.value)}
              >
                {options.sizes.map((size) => (
                  <option key={size} value={size}>
                    {size === "auto" ? "AUTO · 模型默认" : size}
                  </option>
                ))}
              </select>
            </Field>
          )}
        </div>
        {options.gifOnly && (
          <p className="cloud-request-note">
            此模型当前仅返回 GIF，生成结果将按 GIF 缓存并打开。
          </p>
        )}
        {feedback && (
          <p
            className={`cloud-feedback ${feedback.error ? "is-error" : ""}`}
            role={feedback.error ? "alert" : "status"}
          >
            {feedback.text}
          </p>
        )}
        <button
          className="primary-button full"
          disabled={
            starting ||
            returning ||
            opening ||
            imageBusy ||
            (!useSelection && !references.length) ||
            running ||
            !selected ||
            !prompt.trim() ||
            !native ||
            !configured ||
            checking ||
            state.config.localOnly
          }
          onClick={async () => {
            if (!selected) return;
            setStarting(true);
            setFeedback(undefined);
            try {
              if (useSelection && !preparedSource.current) {
                const image = await requestHost<ReferenceImage>(
                  "reference.capture",
                  undefined,
                  45000,
                );
                setSourceImage(image);
                preparedSource.current = image.name;
              }
              requestId.current ||= createUuid();
              onJob(
                await requestHost<CloudJob>(
                  "cloud.start",
                  {
                    requestId: requestId.current,
                    serviceId: selected.service.id,
                    modelId: selected.model.id,
                    prompt,
                    aspectRatio,
                    imageSize: resolution,
                    useSelection,
                    sourceImage: useSelection
                      ? preparedSource.current
                      : undefined,
                    referenceImages: references.map((image) => image.name),
                  },
                  45000,
                ),
              );
              requestId.current = "";
              preparedSource.current = undefined;
            } catch (error) {
              setFeedback({ text: readableError(error), error: true });
            } finally {
              setStarting(false);
            }
          }}
        >
          <Icon name="spark" size={16} />
          {starting ? "正在启动…" : running && cloud ? "正在生成…" : "生成图片"}
        </button>
        <p className="cloud-request-note">
          {selected
            ? `输入图片与提示词发送给 ${selected.service.name}，费用以该服务账单为准。`
            : "支持 OpenAI 兼容图像接口、Google 原生及 GRS。"}
        </p>
      </div>
      {cloud?.hasImage && (
        <div className="cloud-result">
          <div className="cloud-result-heading">
            <span>生成结果</span>
            <button
              className="text-button"
              disabled={opening || returning}
              onClick={async () => {
                if (resultAction.current) return;
                resultAction.current = true;
                setOpening(true);
                setFeedback(undefined);
                try {
                  await requestHost("cloud.open", { id: cloud.id }, 45000);
                  setFeedback({ text: "结果已在 Photoshop 新文档中打开。" });
                } catch (error) {
                  setFeedback({
                    text: `回传到 Photoshop 失败：${readableError(error)}`,
                    error: true,
                  });
                } finally {
                  setOpening(false);
                  resultAction.current = false;
                }
              }}
            >
              <Icon name="layers" size={14} />
              {opening ? "正在打开…" : "在 PS 中打开"}
            </button>
          </div>
          {returnFeedback && (
            <p
              className={`cloud-return-feedback ${returnFeedback.error ? "is-error" : ""}`}
              role={returnFeedback.error ? "alert" : "status"}
            >
              {returnFeedback.text}
            </p>
          )}
          {preview ? (
            <button
              className="cloud-result-action"
              aria-label="将生成结果回传到当前选区"
              title="点击图片，回传到 PS 当前选区（新图层）"
              disabled={returning || opening || !native}
              aria-busy={returning}
              onClick={() => void returnToSelection()}
            >
              <img
                className="cloud-result-image"
                src={preview}
                alt="云端生成结果"
              />
              <span className="cloud-return-hint">
                {returning ? "正在回传到选区…" : "点击图片，回传到当前选区"}
              </span>
            </button>
          ) : (
            <p className="cloud-request-note">正在读取图片…</p>
          )}
        </div>
      )}
    </div>
  );
}
