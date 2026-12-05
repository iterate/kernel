// loaded-tail.ts — THE TAIL OF EVERY LOADED WORKER (./worker-loader.ts hands it to the Worker
// Loader as `tails`). A loaded isolate is not this Worker's invocation, so Workers Logs has none of
// its console lines, exceptions or CPU: this writes them to the mind Worker's own log, each with
// `loaded` naming the code it came from. A line that the loaded code logged as one object keeps its
// fields, so `event="issue"` finds a loaded facet's `reportIssue` as it finds the host's.
import { WorkerEntrypoint } from "cloudflare:workers";

export type LoadedTailProps = {
  where: string;
  loaderId: string;
  // The context whose load started the isolate: a loader id that `cacheKey`, `keyScope` or a module
  // identity names is shared, and its other contexts are not named.
  loadedBy: string;
};

// a cheap call is not logged on its own: its lines and exceptions are
const CPU_MS_LOGGED = 10;

const LEVELS = new Set(["debug", "info", "log", "warn", "error"]);

export class LoadedWorkerTail extends WorkerEntrypoint<unknown, LoadedTailProps> {
  tail(items: TraceItem[]): void {
    for (const item of items) forward(item, this.ctx.props);
  }
}

export function forward(item: TraceItem, props: LoadedTailProps): void {
  const method =
    item.event && "rpcMethod" in item.event ? (item.event.rpcMethod as string) : undefined;
  const loaded = (at: number | null) => ({
    ...props,
    entrypoint: item.entrypoint,
    ...(method && { method }),
    ...(at !== null && { at: new Date(at).toISOString() }),
  });
  for (const line of item.logs) {
    const args: unknown[] = Array.isArray(line.message) ? line.message : [line.message];
    const [only] = args;
    const level = (LEVELS.has(line.level) ? line.level : "log") as "log";
    console[level](
      args.length === 1 && isPlainObject(only)
        ? { ...only, loaded: loaded(line.timestamp) }
        : {
            event: "loaded-worker.console",
            message: args.length === 1 ? only : args,
            loaded: loaded(line.timestamp),
          },
    );
  }
  for (const exception of item.exceptions)
    console.error({
      event: "loaded-worker.exception",
      name: exception.name,
      message: exception.message,
      ...(exception.stack && { stack: exception.stack }),
      loaded: loaded(exception.timestamp),
    });
  if (item.outcome !== "ok" || item.cpuTime >= CPU_MS_LOGGED)
    console[item.outcome === "ok" ? "info" : "warn"]({
      event: "loaded-worker.invocation",
      outcome: item.outcome,
      cpuTime: item.cpuTime,
      wallTime: item.wallTime,
      ...(item.truncated && { truncated: true }),
      loaded: loaded(item.eventTimestamp),
    });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
