import { requestWithOwnedBody } from "core-itx/request-body";
import type { Env } from "./env.ts";
import { boundaryResponse } from "./http.ts";
import { receivedMail } from "./mail.ts";
import { artifactsRows } from "./artifacts-events.ts";
import { cloudflareEvents } from "./cloudflare-events.ts";
import { mailRows } from "./mail-outcomes.ts";
import { mindTransportOf } from "./mind-transport.ts";
import { traceRows } from "./trace-events.ts";

export { ProvidedMind } from "./provided-mind.ts";
export { Door } from "./rpc.ts";

export default {
  // Body goes on to the mind or auth Worker, which may answer unread: own it here.
  fetch: (request, env, ctx) =>
    boundaryResponse(requestWithOwnedBody(request, "boundary"), env, ctx, mindTransportOf(env)),
  email: (message, env) => receivedMail(message, env, mindTransportOf(env)),
  queue: (batch, env) =>
    cloudflareEvents(batch, mindTransportOf(env), { ...mailRows, ...artifactsRows, ...traceRows }),
} satisfies ExportedHandler<Env>;
