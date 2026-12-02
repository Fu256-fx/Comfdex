import React, { useEffect, useRef, useState } from "react";
import type { BasicJob, StoredState, ReferenceImage } from "../types";
import type { CloudJob, CloudStartResult } from "../host/cloud-jobs";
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
  const [returned, setReturned] = useState(false);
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
  const requestId = useRef("");
  const native = isPhotoshopHost();
  const desktop = window.comfdexDesktop === true;
  useEffect(() => {
    const clear = () => {
      setSourceImage(undefined);
      setReferences([]);
      setPreview("");
      requestId.current = "";
      returnToken.current = "";
      setReturned(false);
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
    setReturned(false);
    setReturnFeedback(undefined);
  }, [cloud?.id]);
  async function returnToPhotoshop() {
    if (!cloud?.hasImage || returned || resultAction.current) return;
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
      setReturned(true);
      setReturnFeedback({
        text: `已回贴到新图层。${naturalColorMessage(receipt.naturalColor)}`,
      });
    } catch (error) {
      setReturnFeedback({
        text: `回贴失败。${readableError(error)}`,
        error: true,
      });
    } finally {
      setReturning(false);
      resultAction.current = false;
    }
  }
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
  async function imageAction(pick: boolean, localSource = false) {
    setImageBusy(true);
    setFeedback(undefined);
    try {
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
      if (
        references.length +
          images.length +
          (useSelection && !localSource ? 1 : 0) >
        6
      )
        throw new Error("本次最多使用 6 张图片，请先移除多余参考图。");
      if (localSource && images.length) setUseSelection(false);
      setReferences((previous) => [...previous, ...images]);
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
                ? "需在 Photoshop 中配置后生成"
                : !selected
                  ? "未配置图像模型"
                  : checking
                    ? "检查凭据中…"
                    : !configured
                      ? `未填写「${selected.service.name}」Key`
                      : "已暂停云端请求"}
            </span>
            <button
              className="text-button"
              onClick={() => openSettings(selected?.service.id)}
            >
              {!selected ? "添加连接" : "配置"}
              <Icon name="arrow" size={12} />
            </button>
          </div>
        )}
        <div className="cloud-input-images">
          <div className="cloud-input-heading">
            <label className="checkbox-row">
              <input
                type="checkbox"
                aria-label="从 Photoshop 取图"
                checked={useSelection}
                disabled={
                  starting ||
                  running ||
                  imageBusy ||
                  (!useSelection && references.length > 5)
                }
                onChange={(event) => setUseSelection(event.target.checked)}
              />
              从 Photoshop 取图
            </label>
            {desktop ? (
              <button
                className="text-button"
                disabled={
                  imageBusy || starting || running || references.length >= 6
                }
                onClick={() => void imageAction(true, true)}
              >
                打开本地图片
              </button>
            ) : (
              useSelection && <span>当前选区或整幅画布</span>
            )}
          </div>
          {useSelection && sourceImage && (
            <div className="cloud-source-image">
              <img src={sourceImage.previewDataUrl} alt="PS 输入图片" />
              <div>
                <span>{sourceImage.label}</span>
                <small>
                  {sourceImage.width} × {sourceImage.height}
                  {sourceImage.noSelection ? " · 整幅画布" : ""}
                </small>
              </div>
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
          {(imageBusy || (!useSelection && !references.length)) && (
            <p className="cloud-request-note">
              {imageBusy ? "正在读取图片…" : "请至少添加一张参考图"}
            </p>
          )}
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
          <p className="cloud-request-note">此模型仅输出 GIF</p>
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
              requestId.current ||= createUuid();
              const { sourceImage, ...started } =
                await requestHost<CloudStartResult>(
                  "cloud.start",
                  {
                    requestId: requestId.current,
                    serviceId: selected.service.id,
                    modelId: selected.model.id,
                    prompt,
                    aspectRatio,
                    imageSize: resolution,
                    useSelection,
                    referenceImages: references.map((image) => image.name),
                  },
                  120000,
                );
              onJob(started);
              setSourceImage(sourceImage);
              requestId.current = "";
            } catch (error) {
              if (
                !(
                  error instanceof Error &&
                  "code" in error &&
                  error.code === "HOST_TIMEOUT"
                )
              )
                requestId.current = "";
              setFeedback({ text: readableError(error), error: true });
            } finally {
              setStarting(false);
            }
          }}
        >
          <Icon name="spark" size={16} />
          {starting ? "正在启动…" : running && cloud ? "正在生成…" : "生成图片"}
        </button>
      </div>
      {cloud?.hasImage && (
        <div className="cloud-result">
          <div className="cloud-result-heading">
            <span>生成结果</span>
            <button
              className="text-button"
              disabled={opening || returning || starting || running}
              onClick={async () => {
                if (resultAction.current) return;
                resultAction.current = true;
                setOpening(true);
                setFeedback(undefined);
                try {
                  if (desktop) {
                    const { saved } = await requestHost<{ saved: boolean }>(
                      "cloud.save",
                      { id: cloud.id },
                      300000,
                    );
                    if (saved) setReturnFeedback({ text: "图片已保存。" });
                  } else {
                    await requestHost("cloud.open", { id: cloud.id }, 45000);
                    setReturnFeedback({
                      text: "结果已在 Photoshop 新文档中打开。",
                    });
                  }
                } catch (error) {
                  setReturnFeedback({
                    text: readableError(error),
                    error: true,
                  });
                } finally {
                  setOpening(false);
                  resultAction.current = false;
                }
              }}
            >
              <Icon name="layers" size={14} />
              {desktop
                ? opening
                  ? "正在保存…"
                  : "保存图片"
                : opening
                  ? "正在打开…"
                  : "在 PS 中打开"}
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
            <>
              <img
                className="cloud-result-image"
                src={preview}
                alt="云端生成结果"
              />
              <div className="cloud-result-actions">
                <button
                  className="primary-button full"
                  disabled={
                    returned ||
                    returning ||
                    opening ||
                    starting ||
                    running ||
                    !native
                  }
                  aria-busy={returning}
                  onClick={() => void returnToPhotoshop()}
                >
                  <Icon name="layers" size={16} />
                  {returning
                    ? "正在回贴…"
                    : returned
                      ? "已回贴到新图层"
                      : cloud.hasPhotoshopSource
                        ? "回贴到 PS 新图层"
                        : "回贴到 PS 当前文档"}
                </button>
              </div>
            </>
          ) : (
            <p className="cloud-request-note">正在读取图片…</p>
          )}
        </div>
      )}
    </div>
  );
}
