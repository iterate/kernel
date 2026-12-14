import * as v from "valibot";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

const finiteNumber = v.pipe(v.number(), v.finite());

const FailedTrace = v.object({
  type: v.literal("iterate.trace-failed"),
  id: v.pipe(v.string(), v.minLength(1)),
  scriptName: v.string(),
  entrypoint: v.optional(v.string()),
  outcome: v.string(),
  eventTimestamp: v.nullable(finiteNumber),
  method: v.optional(v.string()),
  url: v.optional(v.string()),
  status: v.optional(finiteNumber),
  rpcMethod: v.optional(v.string()),
  requestId: v.optional(v.string()),
  exceptions: v.array(v.object({ name: v.string(), message: v.string() })),
  logs: v.array(v.object({ level: v.string(), message: v.string() })),
  omitted: finiteNumber,
});

export const traceRows: Record<string, CloudflareEventRow> = {
  "iterate.trace-failed": (body) => {
    const parsed = v.safeParse(FailedTrace, body);
    if (!parsed.success) return null;
    const { type: _type, id, ...payload } = parsed.output;
    return {
      path: "/exceptions/runtime",
      event: {
        type: "events.iterate.com/runtime/trace-failed",
        idempotencyKey: `runtime/trace-failed:${id}`,
        payload,
      },
    };
  },
};
