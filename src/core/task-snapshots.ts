import type { BasicJob, TaskList } from "../types";

export type TaskSnapshot = (TaskList & { revision: string }) | { unchanged: true };

// The job pools return new top-level records and replace nested results when they
// change. Avoid stringifying potentially large SDPPP outputs on each idle poll.
function sameJobs(previous: BasicJob[], next: BasicJob[]) {
  return previous.length === next.length && next.every((job, index) => {
    const old = previous[index];
    const keys = Object.keys(job) as (keyof BasicJob)[];
    return keys.length === Object.keys(old).length &&
      keys.every(key => Object.prototype.hasOwnProperty.call(old, key) && Object.is(old[key], job[key]));
  });
}

export function taskSnapshots(sessionId: string) {
  let previous: TaskList | undefined;
  let sequence = 0;
  return (list: TaskList, knownRevision?: string): TaskSnapshot => {
    if (!previous || !sameJobs(previous.local, list.local) || !sameJobs(previous.cloud, list.cloud)) {
      sequence++;
      previous = list;
    }
    const revision = sessionId + "-" + sequence;
    return knownRevision === revision ? { unchanged: true } : { ...list, revision };
  };
}

export function taskPollDelay(list: TaskList) {
  const active = [...list.local, ...list.cloud].some(job =>
    !["cancelled", "failed", "completed", "write-pending"].includes(job.status) ||
    ("writing" in job && job.writing));
  return active ? 1000 : 4000;
}
