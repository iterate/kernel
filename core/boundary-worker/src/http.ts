import { runApprovedActs } from "iterate/acts";
import { recordFacts as recorded, withFacts } from "iterate/facts";
import {
  controlPlaneRouteOf,
  MIND_EGRESS_GATEWAY_PATH,
  MIND_PROVIDE_EXTERNAL_MIND_HEADER,
} from "iterate/mind-api";
import { isControlPlaneHostname } from "iterate/mind-config";
import { MIND_IDENTITY_PATH } from "iterate/mind-identity-log";
import { ANONYMOUS_SESSION_PATH, BIRTH_STATUS_PATH, SDK_MODULE_PATH, TICKET_REDEEM_PATH } from "iterate/mind-ingress";
import { ITERATE_CAUSE_HEADER, ITX_OWN_HEADER, matchesIfNoneMatch } from "iterate/lib";
import { SECRET_PATH, VAULT_EXCHANGE_PATH, vaultClientUrl, withoutOutsidePlaceholders } from "iterate/secret-placeholder";
import type { MindTarget } from "iterate/workers";
import { boundaryConfigOf } from "./config.ts";
import { controlPlaneApiResponse } from "./control-plane-api.ts";
import type { DoorEnv } from "./env.ts";
import { mindHostResponse } from "./host-session.ts";
import { identityIntakeAnswer } from "./identity-delivery.ts";
import { appCookiesOf } from "./session-cookies.ts";
import { confinedAnswer, isWebSocketUpgrade, stampedRequest } from "./stamp.ts";

export type MindTransport = Pick<
  MindTarget,
  | "fetch"
  | "append"
  | "runAct"
  | "arriveEmail"
  | "emailForwardRequest"
  | "api"
  | "verifyTicketSession"
  | "verifyAnonymousSession"
> & {
  link?(dial: Request): Promise<Response>;
  appendOrKeep?(path: string, fact: PlatformFact): Promise<void>;
  linked?(after: number): Promise<void>;
};

export type PlatformFact = {
  type: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

export async function boundaryResponse(
  incoming: Request,
  env: DoorEnv,
  ctx: ExecutionContext,
  mind: MindTransport,
  { own }: { own?: true } = {},
): Promise<Response> {
  const request = withoutOutsidePlaceholders(incoming);
  const url = new URL(request.url);
  // Trailing dot is a distinct browser origin and string, so refuse before cookies/routing.
  if (url.hostname.endsWith("."))
    return new Response("This hostname ends with a dot. Ask again without it.\n", { status: 421 });
  if (url.protocol === "http:") {
    url.protocol = "https:";
    return Response.redirect(url.href, 308);
  }
  const config = boundaryConfigOf(env);
  const recordFacts = (response: Response, fromAuth = false) => {
    const { answer, recorded: appended } = recorded(response, (path, events) =>
      mind.append(path, events, fromAuth),
    );
    ctx.waitUntil(appended);
    return answer;
  };
  if (!isControlPlaneHostname(config, url.hostname)) {
    // An app can register its own callback URL. Only the control plane has
    // the host-only state cookie. Keep the code out of app handlers and caches.
    if (request.method === "GET" && url.pathname.endsWith("/callback")) {
      const state = /^itx-vault:([a-f0-9-]{36}):(.+)$/.exec(url.searchParams.get("state") ?? "");
      if (state && SECRET_PATH.test("/secrets/" + state[2])) {
        const to = new URL(vaultClientUrl(config.controlPlaneHostname, "/secrets/" + state[2]) + "/callback");
        to.searchParams.set("state", state[1]!);
        const code = url.searchParams.get("code");
        if (code && !url.searchParams.has("error")) to.searchParams.set("code", code);
        else to.searchParams.set("error", "access_denied");
        return new Response(null, { status: 303, headers: {
          location: to.href, "cache-control": "no-store", "referrer-policy": "no-referrer",
        } });
      }
    }
    return edgeCachedPublic(request, url, ctx, own === true, () =>
      mindHostResponse(request, { auth: env.AUTH, config }, (forwarded) =>
        mind.fetch(own ? ownStamped(forwarded, request) : forwarded),
      ),
    );
  }
  // Never route the token request or the issuer response through the application.
  if (url.pathname.startsWith(VAULT_EXCHANGE_PATH + "/"))
    return env.SECRETS.exchange(request, (policy) => mind.fetch(policy));
  const route = controlPlaneRouteOf(url);
  if (route === "api" && url.pathname === "/api") {
    if (!isWebSocketUpgrade(request) || !request.headers.has(MIND_PROVIDE_EXTERNAL_MIND_HEADER))
      return controlPlaneApiResponse(request, {
        auth: env.AUTH,
        telemetry: env.TELEMETRY,
        config,
        mind,
        egressGatewayProviders: env.EGRESS_GATEWAY_PROVIDERS,
        waitUntil: (work) => ctx.waitUntil(work),
      });
    if (!mind.link)
      return new Response("This stack's mind is a Worker of the stack: it takes no mind.\n", {
        status: 403,
      });
    return mind.link(request);
  }
  if (route === "api" && url.pathname === MIND_EGRESS_GATEWAY_PATH) {
    if (!env.EGRESS_GATEWAY_PROVIDERS)
      return new Response("This stack has no egress gateway.\n", { status: 404 });
    if (!isWebSocketUpgrade(request))
      return new Response("The egress gateway takes a WebSocket here, with a ticket.\n", {
        status: 426,
        headers: { upgrade: "websocket" },
      });
    const headers = new Headers(
      [...request.headers].filter(([name]) => !name.startsWith("x-itx-") && name !== "cookie"),
    );
    return env.EGRESS_GATEWAY_PROVIDERS.fetch(new Request(request, { headers }));
  }
  // Platform-served assets & ticket redemption live on the control plane (`iterate.<domain>`)
  // with CORS `*` rather than shadowing non-control-plane hosts. No userland code runs here.
  if (
    url.pathname === SDK_MODULE_PATH ||
    url.pathname === BIRTH_STATUS_PATH ||
    url.pathname === TICKET_REDEEM_PATH ||
    url.pathname === ANONYMOUS_SESSION_PATH
  ) {
    const headers = new Headers(
      [...request.headers].filter(
        ([name]) => !name.startsWith("x-itx-") && name !== "cookie" && name !== "authorization",
      ),
    );
    const answer = await mind.fetch(new Request(request, { headers }));
    const outHeaders = new Headers(answer.headers);
    outHeaders.delete("set-cookie");
    outHeaders.set("x-content-type-options", "nosniff");
    return new Response(answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: outHeaders,
    });
  }
  const { forwarded, answer } = await stampedRequest(request, {
    auth: env.AUTH,
    route,
    config,
  });
  if (answer) return answer;
  if (route === "auth" && forwarded.method === "POST" && url.pathname === MIND_IDENTITY_PATH)
    return identityIntakeAnswer(
      withFacts(await env.AUTH.fetch(forwarded), []),
      env.AUTH,
      (events) => mind.append("/", events),
      (work) => ctx.waitUntil(work),
    );
  if (route === "auth") return recordFacts(await env.AUTH.fetch(forwarded), true);
  if (route === "secrets") {
    const { answer: answered, ran } = runApprovedActs(
      await env.SECRETS.fetch(forwarded),
      async (digest) => {
        const held = await env.SECRETS.approvedAct(digest);
        if (held) await mind.runAct(held);
      },
    );
    ctx.waitUntil(ran);
    return recordFacts(answered);
  }
  return confinedAnswer(await mind.fetch(forwarded));
}

function ownStamped(forwarded: Request, own: Request): Request {
  const headers = new Headers(forwarded.headers);
  headers.set(ITX_OWN_HEADER, "1");
  const mark = own.headers.get(ITERATE_CAUSE_HEADER);
  if (mark) headers.set(ITERATE_CAUSE_HEADER, mark);
  return new Request(forwarded, { headers });
}

function varyNames(response: Response): string[] {
  return (response.headers.get("vary") ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0 && h !== "accept-encoding");
}

function publicCacheKind(response: Response): "immutable" | "timed" | null {
  if (response.status !== 200 || response.headers.has("set-cookie")) return null;
  const cc = (response.headers.get("cache-control") ?? "").toLowerCase();
  if (!/\bpublic\b/.test(cc) || /\b(?:private|no-store|no-cache)\b/.test(cc)) return null;
  const vary = varyNames(response);
  if (/\bimmutable\b/.test(cc)) return vary.length === 0 ? "immutable" : null;
  const maxAge = /\b(?:s-maxage|max-age)=(\d+)\b/.exec(cc);
  if (!maxAge || Number(maxAge[1]) <= 0) return null;
  return vary.every((h) => h === "cookie") ? "timed" : null;
}

function isAnonymousRequest(request: Request): boolean {
  if (request.headers.has("authorization") || request.headers.has("iterate-auth-statement"))
    return false;
  const appCookies = appCookiesOf(request.headers.get("cookie"));
  return !appCookies || appCookies.split(";").every((part) => part.trim() === "iterate-member=1");
}

function wantsFresh(request: Request): boolean {
  const cc = (request.headers.get("cache-control") ?? "").toLowerCase();
  return (
    /\b(?:no-cache|no-store|max-age=0)\b/.test(cc) ||
    (request.headers.get("pragma") ?? "").toLowerCase().includes("no-cache")
  );
}

const wantsJson = (request: Request) =>
  (request.headers.get("accept") ?? "").toLowerCase().includes("application/json");

// Bump to orphan all previously cached entries in one deploy.
const EDGE_CACHE_GENERATION = "4";
const EDGE_CACHE_HEADER = "x-iterate-edge-cache";
const EDGE_VARY_HEADER = "x-iterate-edge-vary";
const EDGE_CACHE_CONTROL_HEADER = "x-iterate-edge-cache-control";
const EDGE_ETAG_HEADER = "x-iterate-edge-etag";

const edgeCacheKeyOf = (url: URL) =>
  new Request(
    `${url.origin}/.iterate/edge-cache/${EDGE_CACHE_GENERATION}?url=${encodeURIComponent(url.href)}`,
  );

// Cache lookup runs before auth so public responses skip auth/mind; timed public pages only hit
// or populate for anonymous non-JSON requests and never store private or Set-Cookie answers.
async function edgeCachedPublic(
  request: Request,
  url: URL,
  ctx: ExecutionContext,
  own: boolean,
  fetchOrigin: () => Promise<Response>,
): Promise<Response> {
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    request.headers.has("range") ||
    isWebSocketUpgrade(request)
  )
    return fetchOrigin();
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  if (!cache) return fetchOrigin();
  if (url.pathname.startsWith("/.iterate/edge-cache/") || url.pathname.startsWith("/.well-known/"))
    return fetchOrigin();
  const anonymous = isAnonymousRequest(request);
  const canUseTimed = anonymous && !wantsFresh(request) && !wantsJson(request);
  const cacheKey = edgeCacheKeyOf(url);
  const hit = await cache.match(cacheKey).catch(() => undefined);
  const hitKind = hit ? publicCacheKind(hit) : null;
  if (hit && !hitKind) {
    ctx.waitUntil(cache.delete(cacheKey).catch(() => undefined));
  } else if (hit && (hitKind === "immutable" || canUseTimed)) {
    console.info({ event: "boundary.edge-cache-hit", host: url.host, path: url.pathname });
    const headers = new Headers(hit.headers);
    const restoredVary = headers.get(EDGE_VARY_HEADER);
    headers.delete(EDGE_VARY_HEADER);
    if (restoredVary) headers.set("vary", restoredVary);
    const restoredCc = headers.get(EDGE_CACHE_CONTROL_HEADER);
    headers.delete(EDGE_CACHE_CONTROL_HEADER);
    if (hitKind === "timed") headers.set("cache-control", restoredCc ?? "no-cache");
    const restoredEtag = headers.get(EDGE_ETAG_HEADER);
    headers.delete(EDGE_ETAG_HEADER);
    if (!headers.has("etag") && restoredEtag) headers.set("etag", restoredEtag);
    headers.set(EDGE_CACHE_HEADER, "hit");
    const etag = headers.get("etag");
    if (etag && matchesIfNoneMatch(request.headers.get("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    if (request.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(hit.body, { status: 200, headers });
  }
  const answer = await fetchOrigin();
  const kind = publicCacheKind(answer);
  if (request.method === "GET" && !own && (kind === "immutable" || (kind === "timed" && anonymous && !wantsJson(request)))) {
    const clone = answer.clone();
    let toStore = clone;
    if (kind === "timed") {
      const headers = new Headers(clone.headers);
      const cc = headers.get("cache-control");
      if (cc) headers.set(EDGE_CACHE_CONTROL_HEADER, cc);
      const etag = headers.get("etag");
      if (etag) headers.set(EDGE_ETAG_HEADER, etag);
      if (varyNames(clone).includes("cookie")) {
        headers.set(EDGE_VARY_HEADER, headers.get("vary")!);
        headers.delete("vary");
      }
      toStore = new Response(clone.body, { status: clone.status, headers });
    }
    ctx.waitUntil(cache.put(cacheKey, toStore).catch(() => undefined));
  }
  return answer;
}
