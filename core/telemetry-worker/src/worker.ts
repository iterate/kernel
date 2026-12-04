// worker.ts — THE TELEMETRY WORKER. It composes the answer to Cloudflare's OpenTelemetry export
// (./http.ts), the entrypoint that the boundary calls (./rpc.ts) and the stack's tail (./tail.ts).
import { telemetryWorkerConfigOf } from "./config.ts";
import type { Env } from "./env.ts";
import { otlpResponse } from "./http.ts";
import { tailed } from "./tail.ts";

export { Telemetry } from "./rpc.ts";

export default {
  fetch: (request, env) => otlpResponse(request, env),
  tail: (traces, env) =>
    tailed(traces, {
      queueName: telemetryWorkerConfigOf(env).cloudflareEventsQueueName,
      queue: env.CLOUDFLARE_EVENTS,
      limit: env.FAILED_TRACES,
    }),
} satisfies ExportedHandler<Env>;
