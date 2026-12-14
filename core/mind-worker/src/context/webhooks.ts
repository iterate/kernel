import {
  contextAt,
  refuseNonPlatformWrites,
  signClaims,
  verifyClaims,
  type ItxHostRootContext,
} from "core-itx";
import type { WebhookEndpoint, WebhookEndpointOptions } from "iterate/api";
import { keySortedForPrint } from "iterate/expression";
import { codedError, errorCode } from "iterate/lib";
import { mindApiUrlOf } from "iterate/mind-api";
import { Webhook } from "standardwebhooks";
import * as v from "valibot";
import { readStreamUpTo, toHex } from "../bytes.ts";

export const WEBHOOKS_PATH = "/api/webhooks";

export const WEBHOOKS_ROOT_DESCRIPTION =
  'signed inbound webhook endpoints for this context: `webhooks.endpoint({ type, key, payload?, headers? })` -> `{ url, secret }`; verified Standard Webhooks POSTs to `url` append an ordinary event of `type` with `{ ...payload, ...headers, body }` onto this context (never a platform-only event type)';

const WEBHOOK_BODY_MAX_BYTES = 1024 * 1024;
const MAX_FIELD_COUNT = 32;

const EndpointInput = v.object({
  type: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(1024)),
  payload: v.optional(v.record(v.pipe(v.string(), v.minLength(1)), v.unknown())),
  headers: v.optional(v.record(v.pipe(v.string(), v.minLength(1)), v.pipe(v.string(), v.minLength(1)))),
});

const WebhookClaims = v.object({
  kind: v.literal("webhook"),
  path: v.pipe(v.string(), v.startsWith("/")),
  type: v.pipe(v.string(), v.minLength(1)),
  key: v.pipe(v.string(), v.minLength(1)),
  payload: v.optional(v.record(v.string(), v.unknown())),
  headers: v.optional(v.record(v.string(), v.string())),
});

type VerifiedClaims = v.InferOutput<typeof WebhookClaims>;

export function webhooksRoot(
  scope: Pick<ItxHostRootContext, "path">,
  config: { controlPlaneHostname: string; signingKey: { exposeSecret(): string } },
) {
  return {
    endpoint: async (raw: WebhookEndpointOptions): Promise<WebhookEndpoint> => {
      const parsed = v.safeParse(EndpointInput, raw);
      if (!parsed.success)
        throw codedError("INVALID_INPUT", `webhooks.endpoint: ${v.summarize(parsed.issues)}`);
      const { type, key, payload, headers } = parsed.output;
      if (payload && Object.keys(payload).length > MAX_FIELD_COUNT)
        throw codedError("INVALID_INPUT", "webhooks.endpoint: too many payload fields");
      if (headers && Object.keys(headers).length > MAX_FIELD_COUNT)
        throw codedError("INVALID_INPUT", "webhooks.endpoint: too many header mappings");
      if ((payload && "body" in payload) || (headers && "body" in headers))
        throw codedError("INVALID_INPUT", 'webhooks.endpoint: "body" is reserved for the delivery body');
      refuseNonPlatformWrites([{ type, payload: {} }], { principal: null });
      const claims: VerifiedClaims = JSON.parse(
        JSON.stringify(
          {
            kind: "webhook" as const,
            path: scope.path,
            type,
            key,
            ...(payload && Object.keys(payload).length > 0 && { payload }),
            ...(headers && Object.keys(headers).length > 0 && { headers }),
          },
          keySortedForPrint,
        ),
      );
      const signingKey = config.signingKey.exposeSecret();
      const token = await signClaims(claims, signingKey);
      const url = `${mindApiUrlOf(config.controlPlaneHostname)}/webhooks?${new URLSearchParams({ token })}`;
      const secret = await webhookSecretOf(signingKey, claims);
      return { url, secret };
    },
  };
}

export async function serveWebhook(
  request: Request,
  signingKey: string,
  append: (
    path: string,
    event: { type: string; idempotencyKey: string; payload: Record<string, unknown> },
  ) => Promise<unknown> = (path, event) =>
    contextAt(path).invoke(["itx", "builtins", ["append", event]], [], { principal: null }),
): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = new URL(request.url).searchParams.get("token");
  if (!token) return Response.json({ error: "Unknown webhook." }, { status: 404 });
  const parsed = v.safeParse(WebhookClaims, await verifyClaims(token, signingKey));
  if (!parsed.success) return Response.json({ error: "Unknown webhook." }, { status: 404 });
  const claims = parsed.output;
  try {
    refuseNonPlatformWrites([{ type: claims.type, payload: {} }], { principal: null });
  } catch {
    return Response.json({ error: "Forbidden webhook event type." }, { status: 403 });
  }
  const raw = await bodyWithin(request, WEBHOOK_BODY_MAX_BYTES);
  if (!raw) return Response.json({ error: "Payload too large." }, { status: 413 });
  let body: unknown;
  try {
    body = new Webhook(await webhookSecretOf(signingKey, claims)).verify(
      new TextDecoder().decode(raw),
      Object.fromEntries(request.headers),
    );
  } catch {
    return Response.json({ error: "Invalid webhook signature." }, { status: 401 });
  }
  const verification = v.safeParse(
    v.object({ type: v.literal("verification"), challenge: v.string() }),
    body,
  );
  if (verification.success) return Response.json({ challenge: verification.output.challenge });
  const copiedHeaders: Record<string, string | null> = {};
  for (const [field, headerName] of Object.entries(claims.headers ?? {})) {
    copiedHeaders[field] = request.headers.get(headerName);
  }
  const eventPayload: Record<string, unknown> = {
    ...(claims.payload ?? {}),
    ...copiedHeaders,
    body,
  };
  try {
    await append(claims.path, {
      type: claims.type,
      idempotencyKey: `webhook:${JSON.stringify([claims.type, claims.key, request.headers.get("webhook-id")])}`,
      payload: eventPayload,
    });
  } catch (error) {
    if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
  }
  return Response.json({ ok: true });
}

const webhookSecretOf = async (
  signingKey: string,
  target: Pick<VerifiedClaims, "path" | "type" | "key">,
) =>
  `whsec_${btoa(
    await hmacSha256Hex(
      signingKey,
      `webhook-secret:${JSON.stringify([target.path, target.type, target.key])}`,
    ),
  )}`;

const TOO_LARGE = Symbol("too-large");

async function bodyWithin(request: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") || 0) > limit) return null;
  if (!request.body) return new Uint8Array();
  try {
    return await readStreamUpTo(request.body, limit, () => {
      throw TOO_LARGE;
    });
  } catch (error) {
    if (error === TOO_LARGE) return null;
    throw error;
  }
}

async function hmacSha256Hex(key: string, payload: string) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(payload));
  return toHex(new Uint8Array(signature));
}
