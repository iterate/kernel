import { z } from "zod";
import {
  type Caller,
  causeOfOwnRequest,
  contextAt,
  fetchUpgradeLegResponse,
  serveHostRequest,
  withRequestTrace,
} from "core-itx";
import { ITERATE_CAUSE_HEADER, releasedAnswer } from "iterate/lib";
import { controlPlaneRouteOf } from "iterate/mind-api";
import {
  BIRTH_STATUS_PATH,
  CAPNWEB_SCRIPT_PATH,
  SDK_MODULE_PATH,
  TICKET_REDEEM_PATH,
} from "iterate/mind-ingress";
import { isControlPlaneHostname, controlPlaneOriginOf } from "iterate/mind-config";
import { stampedCallerOf } from "iterate/principal";
import { BIRTH_EVENT_TYPES, birthStatusResponse, type BirthSource } from "./birth-stream.ts";
import { mindWorkerConfigOf } from "./config.ts";
import { FILES_PATH, serveMindFileRequest } from "./context/file-urls.ts";
import { serveTicketRedeem } from "./context/tickets.ts";
import { WEBHOOKS_PATH, serveWebhook } from "./context/webhooks.ts";
import type { Env } from "./env.ts";
import { appendAsPlatform } from "./platform-append.ts";

let sdkVersion: string | undefined;

/** `/sdk.js` serves the minimal kernel Layer-0 browser SDK (`globalThis.iterate`, Cap'n Web,
 *  Clerk-style OAuth PKCE, uniform `mountFrame`), re-exporting its immutable `?v=<hash>` address. */
export async function sdkModuleResponse(request: Request): Promise<Response> {
  const { default: code } = await import("./generated/sdk-module.js");
  if (!sdkVersion) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)));
    sdkVersion = [...hash.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  const asked = new URL(request.url).searchParams.get("v");
  const body = asked === null ? `export * from "${SDK_MODULE_PATH}?v=${sdkVersion}";\n` : code;
  return platformScript(request, body, asked === sdkVersion);
}

/** `/capnweb.js` serves the SDK's Cap'n Web as a classic script (`globalThis.__capnweb`). */
export async function capnwebScriptResponse(request: Request): Promise<Response> {
  const { default: code } = await import("./generated/capnweb-script.js");
  return platformScript(request, code, false);
}

function platformScript(request: Request, body: string, immutable: boolean): Response {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}

export async function mindResponse(request: Request, env: Env, ctx: ExecutionContext) {
  const leg = fetchUpgradeLegResponse(request);
  if (leg) return leg;
  const config = mindWorkerConfigOf(env);
  const url = new URL(request.url);
  if (!isControlPlaneHostname(config, url.hostname)) {
    const host = hostRequestOf(request);
    return serveHostRequest({
      ctx,
      request: host.request,
      caller: { ...stampedCallerOf(request), cause: withRequestTrace(host.cause) },
      birthFailure: async () =>
        z
          .string()
          .nullable()
          .parse(
            await contextAt("/").invoke(
              ["itx", "builtins", "facets", ["get", "mind"], ["birthFailure"]],
              [],
              { principal: null, platform: true },
            ),
          ),
    });
  }
  // Control-plane served platform assets (`/sdk.js`, `/capnweb.js`, `/birth`) with CORS `*`.
  if (url.pathname === SDK_MODULE_PATH) return sdkModuleResponse(request);
  if (url.pathname === CAPNWEB_SCRIPT_PATH) return capnwebScriptResponse(request);
  if (url.pathname === BIRTH_STATUS_PATH) return birthStatusResponse(request, birthSource);
  const route = controlPlaneRouteOf(url);
  if (route === "api" && url.pathname.startsWith(FILES_PATH))
    return serveMindFileRequest({
      bucket: env.FILES,
      secret: config.signingKey.exposeSecret(),
      recordUpload: (payload, context) =>
        contextAt(context).invoke(
          ["itx", "builtins", ["append", { type: "events.iterate.com/itx/file-set", payload }]],
          [],
          { principal: null, platform: true },
        ),
      request,
    });
  if (route === "api" && url.pathname === WEBHOOKS_PATH)
    return serveWebhook(request, config.signingKey.exposeSecret());
  if (route === "api" && url.pathname === TICKET_REDEEM_PATH)
    return serveTicketRedeem(request, { signingKey: config.signingKey, kv: env.MIND_KV });
  if (route === "api") {
    if (request.method === "GET" && url.pathname === "/api/_skeleton") {
      if (!stampedCallerOf(request).principal)
        return new Response("Sign in\n", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer realm="iterate"' },
        });
      return Response.json(await skeletonChecks(request, env, controlPlaneOriginOf(config)));
    }
    return new Response("Not found\n", { status: 404 });
  }
  if (route === "mcp" || route === "page-events") {
    const caller = stampedCallerOf(request);
    if (route === "mcp" && !caller.principal) return new Response("Sign in\n", { status: 401 });
    const host = hostRequestOf(request);
    return serveHostRequest({
      ctx,
      request: host.request,
      caller: { ...caller, cause: withRequestTrace(host.cause) },
      ...(route === "mcp" ? { memberRequest: true } : { ingressOnly: true }),
    });
  }
  return new Response("Not found\n", { status: 404 });
}

const asThePlatform = { principal: null, platform: true } as const;
const birthSource: BirthSource = {
  start: () => contextAt("/").read(0, 1),
  creation: async () =>
    (await contextAt("/").invoke(
      ["itx", "builtins", "facets", ["get", "mind"], ["creation"]],
      [],
      asThePlatform,
    )) as Awaited<ReturnType<BirthSource["creation"]>>,
  next: async (afterOffset) =>
    (await contextAt("/").invoke(
      [
        "itx",
        "builtins",
        ["waitForEvent", { type: BIRTH_EVENT_TYPES, afterOffset, timeoutMs: 120_000 }],
      ],
      [],
      asThePlatform,
    )) as Awaited<ReturnType<BirthSource["next"]>>,
};

export function hostRequestOf(request: Request): { request: Request; cause: Caller["cause"] } {
  const cause = causeOfOwnRequest(request.headers, new URL(request.url).hostname);
  if (cause || !request.headers.has(ITERATE_CAUSE_HEADER)) return { request, cause };
  const headers = new Headers(request.headers);
  headers.delete(ITERATE_CAUSE_HEADER);
  return { request: new Request(request, { headers }), cause: undefined };
}

async function skeletonChecks(request: Request, env: Env, controlPlaneOrigin: string) {
  const door = env.DOOR;
  return {
    principal: stampedCallerOf(request).principal,
    cookieReached: request.headers.has("cookie"),
    egressFetchStatus: (await door.fetch(new Request("https://example.com/"))).status,
    authThroughEgressStatus: (
      await door.fetch(new Request(`${controlPlaneOrigin}/.well-known/oauth-authorization-server`))
    ).status,
    secretsEventCount:
      (await releasedAnswer(door.secret("/secrets/skeleton", "describe", undefined))).path ===
      "/secrets/skeleton"
        ? 1
        : 0,
    emailEventCount: (await contextAt("/integrations/email").read()).events.length,
    platformFactOffset: (
      await appendAsPlatform("/skeleton/platform-fact", [
        { type: "events.iterate.com/webhook/received", payload: { skeleton: true } },
      ])
    )[0]?.offset,
  };
}
