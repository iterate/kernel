import type { LendEnd } from "../api.ts";

/** Renew each lost pager once on the same authenticated connection.
 * A failed renewal ends the watch. */
export function watchRegistration<T extends { lendEnded(): PromiseLike<LendEnd>; [Symbol.dispose](): void }>(
  handle: T,
  options: { ended(reason: LendEnd, error?: unknown): void; renew?(): Promise<T> },
): () => void {
  let stopped = false;
  let current: T | undefined = handle;
  function release() {
    const old = current;
    current = undefined;
    try { old?.[Symbol.dispose](); } catch { /* Transport already gone. */ }
  }
  function stop() {
    stopped = true;
    release();
  }
  async function watch() {
    if (stopped) return;
    let reason: LendEnd = "disconnected";
    try {
      while (current) {
        reason = "disconnected";
        reason = await current.lendEnded();
        if (stopped || reason !== "lost" || !options.renew) break;
        release();
        current = await options.renew();
        if (stopped) return release();
      }
    } catch (error) {
      if (stopped) return;
      stop();
      options.ended(reason, error);
      return;
    }
    if (stopped) return;
    stop();
    options.ended(reason);
  }
  queueMicrotask(() => void watch());
  return stop;
}
