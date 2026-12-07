import { z } from "zod";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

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

export const traceRows: Record<string, CloudflareEventRow> = {
  "iterate.trace-failed": (body) => {
    const parsed = FailedTrace.safeParse(body);
    if (!parsed.success) return null;
    const { type: _type, id, ...payload } = parsed.data;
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
