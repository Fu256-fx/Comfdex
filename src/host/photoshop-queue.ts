import { AppError } from "../core/errors";

// Share one modal lane per host across captures, local returns and cloud returns.
// A failed rollback must also stop writes already waiting for their turn.
const tails = new WeakMap<object, Promise<void>>();
const blocked = new WeakSet<object>();

export function checkRollback(photoshop: object) {
  if (blocked.has(photoshop))
    throw new AppError("PS_ROLLBACK", "请先检查回写图层并重载 Comfdex。");
}

export function withPhotoshop<T>(
  photoshop: object,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(photoshop);
  async function run() {
    checkRollback(photoshop);
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AppError && error.code === "PS_ROLLBACK")
        blocked.add(photoshop);
      throw error;
    }
  }
  const work = previous ? previous.then(run) : run();
  function release() {
    if (tails.get(photoshop) === tail) tails.delete(photoshop);
  }
  const tail = work.then(release, release);
  tails.set(photoshop, tail);
  return work;
}
