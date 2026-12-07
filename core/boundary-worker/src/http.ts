import { runApprovedActs } from "iterate/acts";
import { recordFacts as recorded, withFacts } from "iterate/facts";
import {
  controlPlaneRouteOf,
  MIND_EGRESS_GATEWAY_PATH,
  MIND_PROVIDE_EXTERNAL_MIND_HEADER,
} from "iterate/mind-api";
import { isControlPlaneHostname } from "iterate/mind-config";
import { MIND_IDENTITY_PATH } from "iterate/mind-identity-log";
import { ITERATE_CAUSE_HEADER, ITX_OWN_HEADER, matchesIfNoneMatch } from "iterate/lib";
import { withoutOutsidePlaceholders } from "iterate/secret-placeholder";
import type { MindTarget } from "iterate/workers";
import { boundaryConfigOf } from "./config.ts";
import { controlPlaneApiResponse } from "./control-plane-api.ts";
import type { DoorEnv } from "./env.ts";
import { mindHostResponse } from "./host-session.ts";
import { identityIntakeAnswer } from "./identity-delivery.ts";
import { isWebSocketUpgrade } from "./mind-host-sign-in.ts";
import { confinedAnswer, stampedRequest } from "./stamp.ts";

export type MindTransport = Pick<
  MindTarget,
  | "fetch"
  | "append"
  | "runAct"
  | "receiveEmail"
  | "emailForwardRequest"
  | "emailForwardClaim"
  | "api"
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
  if (!isControlPlaneHostname(config, url.hostname))
    return edgeCachedPublicImmutable(request, url, ctx, own === true, () =>
      mindHostResponse(request, { auth: env.AUTH, config, recordFacts }, (forwarded) =>
        mind.fetch(own ? ownStamped(forwarded, request) : forwarded),
      ),
    );
  const route = controlPlaneRouteOf(url);
  if (route === "api" && url.pathname === "/api") {
    if (!isWebSocketUpgrade(request) || !request.headers.has(MIND_PROVIDE_EXTERNAL_MIND_HEADER))
      return controlPlaneApiResponse(request, {
        auth: env.AUTH,
        config,
        mind,
        egressGatewayProviders: env.EGRESS_GATEWAY_PROVIDERS,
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

// Cache API ignores Vary, so reject any Vary other than Accept-Encoding.
function isPublicImmutable(response: Response): boolean {
  if (response.status !== 200 || response.headers.has("set-cookie")) return false;
  const cc = (response.headers.get("cache-control") ?? "").toLowerCase();
  if (!/\bpublic\b/.test(cc) || !/\bimmutable\b/.test(cc) || /\b(?:private|no-store)\b/.test(cc))
    return false;
  const vary = (response.headers.get("vary") ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0 && h !== "accept-encoding");
  return vary.length === 0;
}

// Bump to orphan all previously cached immutable entries in one deploy.
const EDGE_CACHE_GENERATION = "2";
const EDGE_CACHE_HEADER = "x-iterate-edge-cache";

const edgeCacheKeyOf = (url: URL) =>
  new Request(
    `${url.origin}/.iterate/edge-cache/${EDGE_CACHE_GENERATION}?url=${encodeURIComponent(url.href)}`,
  );

// Cache lookup runs before auth so public immutable responses are served without hitting auth/mind;
// `own` requests read the cache but never populate it.
async function edgeCachedPublicImmutable(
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
  if (url.pathname.startsWith("/.iterate/") || url.pathname.startsWith("/.well-known/"))
    return fetchOrigin();
  const cacheKey = edgeCacheKeyOf(url);
  const hit = await cache.match(cacheKey).catch(() => undefined);
  if (hit && !isPublicImmutable(hit)) {
    ctx.waitUntil(cache.delete(cacheKey).catch(() => undefined));
  } else if (hit) {
    console.info({ event: "boundary.edge-cache-hit", host: url.host, path: url.pathname });
    const headers = new Headers(hit.headers);
    headers.set(EDGE_CACHE_HEADER, "hit");
    const etag = hit.headers.get("etag");
    if (etag && matchesIfNoneMatch(request.headers.get("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    if (request.method === "HEAD") return new Response(null, { status: 200, headers });
    return new Response(hit.body, { status: 200, headers });
  }
  const answer = await fetchOrigin();
  if (request.method === "GET" && !own && isPublicImmutable(answer))
    ctx.waitUntil(cache.put(cacheKey, answer.clone()).catch(() => undefined));
  return answer;
}
