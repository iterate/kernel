// http.ts — THE MIND'S ANSWER TO A REQUEST. Every request comes from the boundary, which has
// stamped who asks. A request on the control-plane hostname is for the platform's own paths (a signed
// file URL, a webhook, MCP). A request on any other hostname goes to the mind's own
// host, which is the config's worker.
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
import { BIRTH_STATUS_PATH, CLIENT_MODULE_PATH } from "iterate/mind-ingress";
import { isControlPlaneHostname, controlPlaneOriginOf } from "iterate/mind-config";
import { stampedCallerOf } from "iterate/principal";
import { BIRTH_EVENT_TYPES, birthStatusResponse, type BirthSource } from "./birth-stream.ts";
import { mindWorkerConfigOf } from "./config.ts";
import { FILES_PATH, serveMindFileRequest } from "./context/file-urls.ts";
import type { Env } from "./env.ts";
import { MCP_WEBHOOK_PATH, serveMcpWebhook } from "./integrations/mcp.ts";
import { serveWebhook, WEBHOOKS_PATH } from "./integrations/webhooks.ts";
import { appendAsPlatform } from "./platform-append.ts";

// THE MIND'S MCP SERVER IS LOADED WITH THE FIRST REQUEST THAT IS FOR IT, not with the Worker. A
// WebSocket upgrade is answered by a new isolate nearly every time (Cloudflare, 4 Dec 2026: 20 of
// 23 sampled `/itx` upgrades at one colo), and a new isolate evaluates all that the Worker imports
// before it answers: the MCP SDK's server was about 60 ms of that, for a request that is no MCP.
const mcp = () => import("./mcp.ts");

let clientVersion: string | undefined;

/** `/.iterate/client.js` IS A SMALL MODULE THAT RE-EXPORTS THE CLIENT AT ITS CONTENT ADDRESS,
 *  `/.iterate/client.js?v=<12 hex of its SHA-256>`, which is kept for good: a deploy that changes the
 *  client changes that address. The small module keeps the address that pages import (stdlib
 *  ui/live/facet.js) for five minutes, as the client was. Any other `?v` gets the client as before. */
export async function clientModuleResponse(request: Request): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD" } });
  const { default: code } = await import("./generated/client-module.js");
  if (!clientVersion) {
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code)));
    clientVersion = [...hash.slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  const asked = new URL(request.url).searchParams.get("v");
  const body =
    asked === null ? `export * from "${CLIENT_MODULE_PATH}?v=${clientVersion}";\n` : code;
  return new Response(request.method === "HEAD" ? null : body, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control":
        asked === clientVersion ? "public, max-age=31536000, immutable" : "public, max-age=300",
      "access-control-allow-origin": "*",
    },
  });
}

export async function mindResponse(request: Request, env: Env, ctx: ExecutionContext) {
  // the leg of a lent stub's upgrade, which the boundary dials for a session that ends there
  const leg = fetchUpgradeLegResponse(request);
  if (leg) return leg;
  const config = mindWorkerConfigOf(env);
  const url = new URL(request.url);
  /** A signed file URL of this mind, read here: what a `run` shows its caller as images. */
  const readSignedFile = (signedUrl: string) =>
    serveMindFileRequest({
      bucket: env.FILES,
      secret: config.signingKey.exposeSecret(),
      // a read: nothing is uploaded
      recordUpload: () => Promise.resolve(),
      request: new Request(signedUrl),
    });
  if (!isControlPlaneHostname(config, url.hostname)) {
    if (url.pathname === CLIENT_MODULE_PATH) return clientModuleResponse(request);
    if (url.pathname === BIRTH_STATUS_PATH) return birthStatusResponse(request, birthSource);
    const host = hostRequestOf(request);
    return serveHostRequest({
      ctx,
      request: host.request,
      caller: { ...stampedCallerOf(request), cause: withRequestTrace(host.cause) },
      itxSessions: true,
      // asked only for the page of a mind with no site, which says why the mind is not born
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
      mcpRun: async (message, caller) =>
        (await mcp()).serveMcpRun(message, caller, readSignedFile),
      mcpServer: async (asked, caller, server, call) =>
        (await mcp()).serveAppMcp(asked, caller, {
          ...server,
          controlPlaneOrigin: controlPlaneOriginOf(config),
          config: call,
        }),
    });
  }
  // Of the control plane, the boundary sends the mind the API and MCP alone.
  const route = controlPlaneRouteOf(url);
  // The signature is the permission, so a signed file URL is answered before any bearer check.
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
  // a webhook's signature is the permission
  if (route === "api" && url.pathname.startsWith(WEBHOOKS_PATH)) return serveWebhook(request);
  if (route === "api" && url.pathname === MCP_WEBHOOK_PATH)
    return serveMcpWebhook(request, config.signingKey.exposeSecret());
  if (route === "api") {
    if (request.method === "GET" && url.pathname === "/api/_skeleton") {
      // a member alone: each run writes a fact and sends requests out
      if (!stampedCallerOf(request).principal)
        return new Response("Sign in\n", {
          status: 401,
          headers: { "WWW-Authenticate": 'Bearer realm="iterate"' },
        });
      return Response.json(await skeletonChecks(request, env, controlPlaneOriginOf(config)));
    }
    // the API itself is a session that the boundary ends: `Mind.api` (./rpc.ts) is the mind's part
    return new Response("Not found\n", { status: 404 });
  }
  if (route === "mcp") {
    // THE MIND'S PART OF ITS OWN SERVER: the method of the config's class that the deploy's config
    // names (`mcpTarget`), called as the member who asks. Absent: the defaults.
    const { mcpTarget } = config;
    const caller = stampedCallerOf(request);
    return (await mcp()).serveMcp(
      request,
      readSignedFile,
      mcpTarget
        ? (client, method, args) =>
            contextAt("/").invoke(
              ["itx", "config", ["mcpCall", mcpTarget, [client], method, args]],
              [],
              // the platform's MCP server asks: the one caller that reaches `mcpCall`
              { ...caller, mcpServer: true },
            )
        : undefined,
    );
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

/** A request to one of the mind's hosts, and its cause. The mind's own request resumes its chain;
 *  any other begins one, and its mark goes no further (core/itx/src/cause.ts). */
export function hostRequestOf(request: Request): { request: Request; cause: Caller["cause"] } {
  const cause = causeOfOwnRequest(request.headers, new URL(request.url).hostname);
  if (cause || !request.headers.has(ITERATE_CAUSE_HEADER)) return { request, cause };
  const headers = new Headers(request.headers);
  headers.delete(ITERATE_CAUSE_HEADER);
  return { request: new Request(request, { headers }), cause: undefined };
}

/** No secret material: core/alchemy/scripts/smoke.ts reads these. */
async function skeletonChecks(request: Request, env: Env, controlPlaneOrigin: string) {
  const door = env.DOOR;
  return {
    principal: stampedCallerOf(request).principal,
    /** The boundary removes a cookie on the control-plane hostname. */
    cookieReached: request.headers.has("cookie"),
    egressFetchStatus: (await door.fetch(new Request("https://example.com/"))).status,
    // the issuer's own document: its `/` redirects to the mind's home URL
    authThroughEgressStatus: (
      await door.fetch(new Request(`${controlPlaneOrigin}/.well-known/oauth-authorization-server`))
    ).status,
    secretsEventCount:
      (await releasedAnswer(door.secret("/secrets/skeleton", "describe", undefined))).path ===
      "/secrets/skeleton"
        ? 1
        : 0,
    emailEventCount: (await contextAt("/integrations/email").read()).events.length,
    /** Of a type only the platform may append, which the default config's cases pass over. */
    platformFactOffset: (
      await appendAsPlatform("/skeleton/platform-fact", [
        { type: "events.iterate.com/mcp/webhook-received", payload: { skeleton: true } },
      ])
    )[0]?.offset,
  };
}
