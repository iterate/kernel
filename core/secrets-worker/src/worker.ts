import type { Env } from "./env.ts";

// Durable Object bindings and ctx.exports require main-module exports.
export { ActsGate } from "./acts-gate.ts";
export { ApprovalsIndex } from "./approvals-index.ts";
export { Secrets, SecretUse } from "./rpc.ts";
export { SecretDurableObject } from "./secret/durable-object.ts";
export { PinnedOutbound } from "./secret/exchange-jail.ts";

export default {
  fetch: () => new Response("Not found", { status: 404 }),
} satisfies ExportedHandler<Env>;
