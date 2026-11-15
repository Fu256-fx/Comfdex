import type { ComfdexTask, DocumentRef, TaskStatus } from "../types";
import { AppError } from "../core/errors";
const transitions: Record<TaskStatus, TaskStatus[]> = {
  created: ["validating", "cancelled"],
  validating: ["uploading", "failed", "cancelling", "cancelled"],
  uploading: ["queued", "failed", "cancelling", "cancelled"],
  queued: ["running", "downloading", "failed", "cancelling", "cancelled"],
  running: ["downloading", "failed", "cancelling", "cancelled"],
  cancelling: ["cancelled", "failed", "write-pending"],
  downloading: ["writing", "failed", "write-pending", "cancelling", "cancelled"],
  writing: ["completed", "write-pending", "failed"],
  "write-pending": ["writing", "cancelling", "cancelled"],
  failed: [],
  completed: [],
  cancelled: [],
};
export function transitionTask(
  task: ComfdexTask,
  status: TaskStatus,
): ComfdexTask {
  if (!transitions[task.status].includes(status))
    throw new AppError("TASK_TRANSITION", "任务状态转换不合法。");
  return { ...task, status, updatedAt: new Date().toISOString() };
}
export function canWriteToDocument(
  expected: DocumentRef | undefined,
  current: DocumentRef | null,
): boolean {
  return (
    !!expected &&
    !!current &&
    expected.id === current.id &&
    expected.sessionId === current.sessionId &&
    expected.name === current.name &&
    expected.width === current.width &&
    expected.height === current.height &&
    expected.layerIds.every((id) => current.layerIds.includes(id))
  );
}
export function stopWaiting(task: ComfdexTask): ComfdexTask {
  // No server interrupt or queue mutation. Submitted work may continue on the shared server.
  return transitionTask(task, "cancelled");
}
