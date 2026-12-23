import React, { useState } from "react";
import type { BasicJob, CloudJob, TaskList, TaskStatus } from "../types";
import { requestHost } from "../services/bridge";
import { naturalColorMessage } from "../core/natural-color";
import type { CloudWriteReceipt } from "../host/write-cloud-selection";

const labels: Record<TaskStatus, string> = {
  created: "已创建",
  validating: "校验中",
  uploading: "上传中",
  queued: "提交中",
  running: "运行中",
  downloading: "下载中",
  writing: "回写中",
  cancelling: "打断中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  "write-pending": "待处理",
};
export const inTaskQueue = (job: BasicJob) =>
  job.status !== "completed" && job.status !== "cancelled";
const finished = (job: BasicJob) =>
  ["completed", "failed", "cancelled"].includes(job.status);
const running = (job: BasicJob) =>
  !job.queuePosition && !finished(job) && job.status !== "write-pending";

export function taskStatus(job: BasicJob) {
  if (job.queuePosition) return "排队 " + job.queuePosition;
  if (job.cancelFailed) return "打断失败";
  if ("writing" in job && job.writing) return "回贴中";
  if ("returned" in job && job.returned) return "已回贴";
  return labels[job.status];
}

export function TaskProgress({
  tasks,
  error,
  notify,
  refresh,
  writing,
  viewCloud,
  writeCloud,
}: {
  tasks: TaskList;
  error: string;
  notify: (message: string) => void;
  refresh: () => Promise<void>;
  writing: string[];
  viewCloud: (id: string) => void;
  writeCloud: (job: CloudJob) => Promise<CloudWriteReceipt>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<string[]>([]);
  const items = [...tasks.local, ...tasks.cloud].filter(inTaskQueue);
  const local = tasks.local.filter(running);
  const cloud = tasks.cloud.filter(running);
  const waiting = (jobs: BasicJob[]) =>
    jobs.filter((job) => job.queuePosition && !finished(job)).length;
  const active = local[0] ?? cloud[0];
  const pending = items.filter((job) => job.status === "write-pending");
  const failures = items.filter((job) => job.status === "failed");
  const progress = Math.max(
    0,
    Math.min(100, Math.round(active?.progress ?? 0)),
  );
  const unknown = active?.progress === undefined;
  async function control(id: string, action: () => Promise<unknown>) {
    setBusy((ids) => [...ids, id]);
    try {
      await action();
      await refresh();
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : "任务控制未完成。");
    } finally {
      setBusy((ids) => ids.filter((value) => value !== id));
    }
  }
  function rank(job: BasicJob) {
    return running(job)
      ? 0
      : job.status === "write-pending"
        ? 1
        : job.queuePosition
          ? 2
          : 3;
  }
  items.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.queuePosition ?? 0) - (b.queuePosition ?? 0) ||
      (finished(a)
        ? (b.createdAt ?? 0) - (a.createdAt ?? 0)
        : (a.createdAt ?? 0) - (b.createdAt ?? 0)),
  );
  const current = active ?? items[0];
  return (
    <div className={"task-monitor " + (active ? "is-active" : "is-terminal")}>
      <button
        className="queue-toggle"
        aria-expanded={expanded}
        aria-controls={expanded ? "task-drawer" : undefined}
        onClick={() => setExpanded(!expanded)}
      >
        <strong>任务队列 {expanded ? "▾" : "▴"}</strong>
        {!!items.length && (
          <>
            <span>
              本地 {local.length} · 排队 {waiting(tasks.local)}
            </span>
            <span>
              云端 {cloud.length} 并行
              {waiting(tasks.cloud) ? " · 排队 " + waiting(tasks.cloud) : ""}
            </span>
            {!!failures.length && (
              <span className="queue-warning">{failures.length} 失败</span>
            )}
            {!!pending.length && (
              <span className="queue-warning">{pending.length} 待处理</span>
            )}
          </>
        )}
      </button>
      {expanded && (
        <section id="task-drawer" aria-label="任务队列">
          <div className="queue-toolbar">
            <span>
              {items.length ? "共 " + items.length + " 个任务" : "暂无任务"}
            </span>
            <button
              className="text-button"
              disabled={busy.includes("clear") || !failures.length}
              aria-label="清理日志"
              title="清理本地和云端的失败日志，保留缓存文件"
              onClick={() =>
                void control("clear", () => requestHost("tasks.clear"))
              }
            >
              清理日志
            </button>
          </div>
          <div className="queue-scroll">
            {items.map((item) => {
              const { id, engine: kind, status } = item;
              const image = kind === "cloud" ? (item as CloudJob) : undefined;
              const locked =
                busy.includes(id) || writing.includes(id) || image?.writing;
              return (
                <article key={id} className="queue-row">
                  <div className="queue-line">
                    <span className={"queue-engine " + kind}>
                      {image ? "云端" : "本地"}
                    </span>
                    <strong title={item.documentName}>
                      {[item.label || item.toolId, item.documentName]
                        .filter(Boolean)
                        .join(" · ")}
                    </strong>
                    <span className={"queue-status " + status}>
                      {taskStatus(item)}{" "}
                      {running(item) &&
                        item.progress !== undefined &&
                        Math.round(item.progress) + "%"}
                    </span>
                  </div>
                  <div className="queue-detail">
                    <span title={item.message}>{item.message}</span>
                    {status === "write-pending" && item.canRetry !== false && (
                      <button
                        className="text-button"
                        disabled={locked}
                        onClick={() =>
                          void control(id, () =>
                            requestHost("tasks.retry", { kind, id }),
                          )
                        }
                      >
                        重试
                      </button>
                    )}
                    {!finished(item) && status !== "writing" && (
                      <button
                        className="interrupt-button"
                        disabled={
                          locked ||
                          (status === "cancelling" && !item.cancelFailed)
                        }
                        title={
                          image
                            ? "结束本机跟踪，已提交的云端任务可能继续处理"
                            : "仅停止此任务"
                        }
                        onClick={() =>
                          void control(id, async () => {
                            const result = await requestHost<BasicJob>("tasks.cancel", { kind, id }, 60000);
                            if (!image && result?.message) notify(result.message);
                          })
                        }
                      >
                        {item.cancelFailed
                          ? "重试打断"
                          : item.queuePosition || status === "write-pending"
                            ? "取消"
                            : image
                              ? "结束跟踪"
                              : "打断"}
                      </button>
                    )}
                    {image?.hasImage && (
                      <>
                        <button
                          className="text-button"
                          onClick={() => {
                            setExpanded(false);
                            viewCloud(id);
                          }}
                        >
                          查看
                        </button>
                        <button
                          className="text-button"
                          disabled={locked || image.returned}
                          onClick={() =>
                            void control(id, async () => {
                              const receipt = await writeCloud(image);
                              notify(
                                "已回贴到新图层。" +
                                  naturalColorMessage(receipt.naturalColor),
                              );
                            })
                          }
                        >
                          {image.returned
                            ? "已回贴"
                            : locked
                              ? "回贴中"
                              : "回贴"}
                        </button>
                      </>
                    )}
                  </div>
                  {!image && item.canDetach && (
                    <div className="queue-detail">
                      <span>后端可能继续运行。结束跟踪后不再回写此任务。</span>
                      <button
                        className="text-button"
                        disabled={locked}
                        onClick={() => void control(id, async () => {
                          const result = await requestHost<BasicJob>("tasks.detach", { kind, id });
                          notify(result.message);
                        })}
                      >
                        结束跟踪并释放队列
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        </section>
      )}
      {(error || current) && (
        <div
          className="queue-caption"
          role="status"
          title={error || current?.message}
        >
          {error || current?.message}
        </div>
      )}
      {active && (
        <div className={"task-meter" + (unknown ? " is-indeterminate" : "")}>
          <div
            className="task-meter-track"
            role="progressbar"
            aria-label="生成进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={unknown ? undefined : progress}
          >
            <div
              className="task-meter-fill"
              style={{ width: progress + "%" }}
            />
          </div>
          <div className="task-meter-caption">
            <span>{unknown ? "生成中…" : progress + "%"}</span>
          </div>
        </div>
      )}
    </div>
  );
}
