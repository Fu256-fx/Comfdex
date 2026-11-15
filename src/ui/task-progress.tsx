import { useState } from "react";
import type { BasicJob } from "../types";

export function TaskProgress({
  job,
  error,
  interrupt,
  retry,
  notify,
}: {
  job: BasicJob | null;
  error: string;
  interrupt: () => Promise<void>;
  retry: () => Promise<void>;
  notify: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const terminal =
    !job || ["completed", "failed", "cancelled"].includes(job.status);
  const progress = Math.max(
    0,
    Math.min(100, job?.progress ?? (job?.status === "completed" ? 100 : 0)),
  );
  const indeterminate =
    job?.toolId === "cloud" && !terminal && job.progress === undefined;
  async function control(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      notify(error instanceof Error ? error.message : "任务控制未完成。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={`task-monitor ${terminal ? "is-terminal" : "is-active"}`}>
      <div className="task-monitor-heading">
        <span role="status" title={error || job?.message || "无进行中的任务"}>
          {error || job?.message || "无进行中的任务"}
        </span>
        {!terminal && (
          <button
            className="interrupt-button"
            disabled={
              busy ||
              job?.status === "writing" ||
              (job?.status === "cancelling" && !job.cancelFailed)
            }
            title={
              job?.toolId === "cloud"
                ? "结束本机跟踪，已提交的云端任务可能继续处理"
                : "打断当前 Comfdex 任务"
            }
            onClick={() => void control(interrupt)}
          >
            <span className="stop-square" />
            {job?.cancelFailed
              ? "重试打断"
              : job?.status === "cancelling"
                ? "打断中"
                : "打断"}
          </button>
        )}
      </div>
      {job && !["failed", "cancelled"].includes(job.status) && (
        <div
          className={`task-meter ${indeterminate ? "is-indeterminate" : ""}`}
        >
          <div
            className="task-meter-track"
            role="progressbar"
            aria-label="生成进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={indeterminate ? undefined : Math.round(progress)}
            aria-valuetext={
              indeterminate
                ? "生成中，服务未提供实时进度"
                : `${Math.round(progress)}%，${job.progressPhase ?? job.message}`
            }
          >
            <div
              className="task-meter-fill"
              style={{ width: `${progress}%` }}
            />
          </div>
          <div className="task-meter-caption">
            <span>
              {indeterminate ? (
                "生成中…"
              ) : (
                <>
                  {Math.round(progress)}
                  <small>%</small>
                </>
              )}
            </span>
          </div>
        </div>
      )}
      {job?.status === "write-pending" && (
        <button
          className="secondary-button"
          disabled={busy || (job.toolId === "cloud" && job.canRetry === false)}
          onClick={() => void control(retry)}
        >
          重试获取 / 回写
        </button>
      )}
    </div>
  );
}
