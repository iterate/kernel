import { metricPathIndex } from "iterate/workers";

export function metrics(
  dataset: Pick<AnalyticsEngineDataset, "writeDataPoint"> | undefined,
  path: string,
) {
  const index = metricPathIndex(path);
  return (name: string, value: number | number[], label = ""): void => {
    try {
      dataset?.writeDataPoint({
        indexes: [index],
        blobs: [name, path, label],
        doubles: Array.isArray(value) ? value : [value],
      });
    } catch (error) {
      if (droppedDataPointWarned) return;
      droppedDataPointWarned = true;
      console.warn({
        event: "metrics.data-point-dropped",
        message: "a data point was dropped (at most 250 per invocation); later drops say nothing",
        name,
        error: String(error),
      });
    }
  };
}

export type Metrics = ReturnType<typeof metrics>;

let droppedDataPointWarned = false;

// The caller and the context have separate clocks. Keep their raw marks
// (including skew) for analysis only. Never use these times for deadlines.
export function measureAppendReceipt(
  write: Metrics,
  { submittedAt, enteredAt }: { submittedAt: number; enteredAt: number },
  fresh: readonly { type: string; offset: number; ephemeral?: boolean; createdAt: string }[],
  incarnation: number,
): void {
  const seen = new Set<number>();
  for (const event of fresh) {
    if (event.ephemeral || event.type.startsWith("events.iterate.com/itx/") || seen.has(event.offset))
      continue;
    const at = Date.parse(event.createdAt);
    write("context.append_receipt_ms", [
      at - submittedAt, event.offset, enteredAt - submittedAt, at - enteredAt, submittedAt, at, incarnation,
    ]);
    seen.add(event.offset);
    if (seen.size === 16) break;
  }
}

// A wake event can be deferred or never written. Observe a completed
// constructor before its first caller can be canceled. No second read of
// the log or write to storage, even if it is an alarm that woke us.
export function measureContextReady(
  write: Metrics,
  build: string,
  timing: {
    entered: number;
    setup: number;
    restoring: number;
    restoreMs: number;
    ready: number;
    incarnation: number;
    through: number;
    reset: number;
    queued: number;
    isolateSince: number;
  },
): void {
  const elapsed = timing.ready - timing.entered;
  if (!timing.reset && !timing.queued && elapsed < 100) return;
  write("context.ready_ms", [
    elapsed,
    timing.setup - timing.entered,
    timing.restoring - timing.setup,
    timing.restoreMs,
    timing.entered,
    timing.incarnation,
    timing.through,
    timing.reset,
    timing.queued,
    timing.entered - timing.isolateSince,
  ], build);
}

// Published code can emit a live sample and a synchronous Analytics Engine point in one
// append. Keep the path host-owned and the namespace separate from platform counters.
export function measureEvent(
  write: Metrics,
  event: {
    type: string;
    ephemeral?: boolean;
    source?: { config?: true };
    payload?: Record<string, unknown>;
  },
): void {
  if (event.type !== "events.iterate.com/metric/measured" || !event.ephemeral || !event.source?.config)
    return;
  const { name, values, label = "" } = event.payload ?? {};
  if (
    typeof name !== "string" ||
    !/^[a-z][a-z0-9_.-]{0,95}$/.test(name) ||
    typeof label !== "string" ||
    label.length > 128 ||
    !Array.isArray(values) ||
    values.length < 1 ||
    values.length > 20 ||
    !values.every((n) => Number.isFinite(n))
  )
    return;
  write(`app.${name}`, values, label);
}
