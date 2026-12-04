// A FAILED TRACE OF A WORKER OF THE STACK, AS AN EVENT ON THE MIND'S LOG. The telemetry Worker's
// tail puts one message on the stack's queue for each (core/telemetry-worker/src/tail.ts, which
// says what a failed trace is and how many it sends), and this row makes the event: so a mind
// reacts to a fault when it happens, with a subscription on the path, and asks no log on a timer.
// Pure (binds nothing, calls nobody), like ./mail-outcomes.ts.
import { z } from "zod";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

/** Where every failed trace of the stack's own Workers lands. */
export const RUNTIME_EXCEPTIONS_PATH = "/exceptions/runtime";

/** The message, as the tail wrote it: this Worker and that one are deployed together. */
const FailedTrace = z.object({
  type: z.literal("iterate.trace-failed"),
  id: z.string().min(1),
  scriptName: z.string(),
  entrypoint: z.string().optional(),
  outcome: z.string(),
  eventTimestamp: z.number().nullable(),
  method: z.string().optional(),
  url: z.string().optional(),
  status: z.number().optional(),
  rpcMethod: z.string().optional(),
  requestId: z.string().optional(),
  exceptions: z.array(z.object({ name: z.string(), message: z.string() })),
  logs: z.array(z.object({ level: z.string(), message: z.string() })),
  omitted: z.number(),
});

/** `events.iterate.com/runtime/trace-failed` { scriptName, entrypoint?, outcome, eventTimestamp,
 *  method?, url?, status?, rpcMethod?, requestId?, exceptions: [{ name, message }],
 *  logs: [{ level, message }], omitted }, keyed by the message's id. */
const traceFailed: CloudflareEventRow = (body) => {
  const parsed = FailedTrace.safeParse(body);
  if (!parsed.success) return null;
  const { type: _type, id, ...payload } = parsed.data;
  return {
    path: RUNTIME_EXCEPTIONS_PATH,
    event: {
      type: "events.iterate.com/runtime/trace-failed",
      idempotencyKey: `runtime/trace-failed:${id}`,
      payload,
    },
  };
};

export const traceRows: Record<string, CloudflareEventRow> = {
  "iterate.trace-failed": traceFailed,
};
