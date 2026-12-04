// tail.ts — THE STACK'S TAIL: Cloudflare calls `tail` with the traces of the stack's other Workers
// when each invocation ends (core/alchemy/src/stack.ts names this Worker as their tail consumer).
// A trace that failed becomes one message on the stack's queue of Cloudflare events, which the
// boundary turns into one event on the mind's log (core/boundary-worker/src/trace-events.ts). So a
// mind hears of a fault when it happens, and nothing has to ask the logs on a timer.
// The event is a signal, not the store: it is cut short, and at most FAILED_PER_MINUTE of a
// Worker's are sent in a minute. The whole of each trace is in Cloudflare's logs (`./query.ts`).
// NOTHING HERE MAY FEED ITSELF. This Worker has no tail consumer. A trace of the boundary's own
// queue invocation is skipped: it fails when the mind does not take a message, and its message
// would be one more that the mind does not take. The limit bounds what is left: a mind whose
// appends fail makes a failed trace for each message.

/** The message's `type` on the queue, which names its row at the boundary. */
export const TRACE_FAILED = "iterate.trace-failed";

export const FAILED_PER_MINUTE = 30;
const TEXT_MAX = 500;
const LINES_MAX = 10;
/** A queue takes a hundred messages in one send. */
const BATCH_MAX = 100;

/** An outcome that is the client's doing, and no fault. */
const NO_FAULT = new Set(["ok", "canceled", "responseStreamDisconnected"]);

/** The kernel's own word for a platform fault that it healed, in a warning's `event`. */
const PLATFORM_FAILURE = /\.platform-failure-/;

export type FailedTrace = {
  type: typeof TRACE_FAILED;
  /** Made here, once for each trace: a message delivered twice is one event. */
  id: string;
  scriptName: string;
  entrypoint?: string;
  outcome: string;
  eventTimestamp: number | null;
  /** A request's method, its URL without the query, and the status of its answer. */
  method?: string;
  url?: string;
  status?: number;
  rpcMethod?: string;
  /** Cloudflare's id of the request (`cf-ray`), which its logs carry too. */
  requestId?: string;
  exceptions: { name: string; message: string }[];
  /** The lines that make the trace a failed one: each `error` line and each platform-failure warning. */
  logs: { level: string; message: string }[];
  /** How many such lines and exceptions were left out. */
  omitted: number;
};

/** WHAT A FAILED TRACE IS: an outcome that is a fault, an exception, a request answered 5xx, an
 *  `error` line, or a warning whose `event` names a platform failure. Null for any other trace. */
export function failedTraceOf(
  trace: TraceItem,
  options: { queueName: string; id: () => string },
): FailedTrace | null {
  const { event } = trace;
  if (!trace.scriptName) return null;
  if (event && "consumedEvents" in event) return null;
  if (event && "queue" in event && event.queue === options.queueName) return null;
  const status = event && "request" in event ? event.response?.status : undefined;
  const lines = trace.logs.filter(
    (line) =>
      line.level === "error" || (line.level === "warn" && PLATFORM_FAILURE.test(eventOf(line))),
  );
  const failed =
    !NO_FAULT.has(trace.outcome) ||
    trace.exceptions.length > 0 ||
    lines.length > 0 ||
    (status !== undefined && status >= 500);
  if (!failed) return null;
  const exceptions = trace.exceptions.slice(0, LINES_MAX);
  const logs = lines.slice(0, LINES_MAX);
  return {
    type: TRACE_FAILED,
    id: options.id(),
    scriptName: trace.scriptName,
    ...(trace.entrypoint && { entrypoint: trace.entrypoint }),
    outcome: trace.outcome,
    eventTimestamp: trace.eventTimestamp,
    ...(event && "request" in event && requestOf(event)),
    ...(status !== undefined && { status }),
    ...(event && "rpcMethod" in event && { rpcMethod: cut(event.rpcMethod) }),
    exceptions: exceptions.map(({ name, message }) => ({ name: cut(name), message: cut(message) })),
    logs: logs.map((line) => ({ level: line.level, message: cut(textOf(line.message)) })),
    omitted: trace.exceptions.length - exceptions.length + (lines.length - logs.length),
  };
}

/** THE TAIL HANDLER: each failed trace of the batch goes on the queue, while its Worker is under
 *  the limit. What is over it is counted in one line of this Worker's own log. */
export async function tailed(
  traces: readonly TraceItem[],
  deps: {
    queueName: string;
    queue: { sendBatch(messages: Iterable<{ body: FailedTrace }>): Promise<unknown> };
    limit: { limit(options: { key: string }): Promise<{ success: boolean }> };
    id?: () => string;
  },
): Promise<void> {
  const id = deps.id || (() => crypto.randomUUID());
  const send: FailedTrace[] = [];
  let over = 0;
  for (const trace of traces) {
    const failed = failedTraceOf(trace, { queueName: deps.queueName, id });
    if (!failed) continue;
    const { success } = await deps.limit.limit({ key: failed.scriptName });
    if (success && send.length < BATCH_MAX) send.push(failed);
    else over += 1;
  }
  if (over)
    console.warn({
      event: "tail.failed-traces-not-sent",
      namespace: "telemetry",
      message: `more failed traces than ${FAILED_PER_MINUTE} a minute of one Worker: the rest are in the logs alone`,
      count: over,
    });
  if (send.length) await deps.queue.sendBatch(send.map((body) => ({ body })));
}

function requestOf(event: TraceItemFetchEventInfo) {
  const { method, url, headers } = event.request;
  const requestId = headers["cf-ray"];
  return { method, url: cut(url.split(/[?#]/)[0]!), ...(requestId && { requestId }) };
}

/** A structured line's `event`: `console.warn({ event, ... })` arrives as a one-element array. */
function eventOf(line: TraceLog): string {
  const [first] = Array.isArray(line.message) ? line.message : [line.message];
  const event = first && typeof first === "object" ? (first as { event?: unknown }).event : null;
  return typeof event === "string" ? event : "";
}

function textOf(message: unknown): string {
  const parts = Array.isArray(message) ? message : [message];
  return parts.map((part) => (typeof part === "string" ? part : JSON.stringify(part))).join(" ");
}

const cut = (text: string) => (text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text);
