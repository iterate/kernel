// http.ts — THE BOUNDARY'S REQUEST POLICY, for every topology: which Worker of the stack a
// request goes to, what is stamped on it, and what an answer may record in the mind's log. It has
// ONE RULE (`isControlPlaneRequest`): a request on the mind's control-plane hostname is the control
// plane's, and a request on any other hostname goes to the mind, for its config worker. The
// topologies differ only in how the mind is reached (`MindTransport`, ./mind-transport.ts).
import { runApprovedActs } from "iterate/acts";
import { recordFacts as recorded, withFacts } from "iterate/facts";
import {
  controlPlaneRouteOf,
  MIND_EGRESS_GATEWAY_PATH,
  MIND_PROVIDE_EXTERNAL_MIND_HEADER,
} from "iterate/mind-api";
import { isControlPlaneHostname, type MindConfig } from "iterate/mind-config";
import { MIND_IDENTITY_PATH } from "iterate/mind-identity-log";
import { ITERATE_CAUSE_HEADER, ITX_OWN_HEADER } from "iterate/lib";
import { withoutOutsidePlaceholders } from "iterate/secret-placeholder";
import type { MindTarget } from "iterate/workers";
import { boundaryConfigOf } from "./config.ts";
import { controlPlaneApiResponse, isWebSocketUpgrade } from "./control-plane-api.ts";
import type { DoorEnv } from "./env.ts";
import { mindHostResponse } from "./host-session.ts";
import { identityIntakeAnswer } from "./identity-delivery.ts";
import { confinedAnswer, httpsRedirect, stampedRequest } from "./stamp.ts";

/** The mind, as the boundary reaches it. */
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
  /** Only where the mind is a Worker of the stack: told that a socket is on its way to the host
   *  at `origin`, so that Worker starts while the auth Worker says who asks (iterate/lib
   *  `ITX_SOCKET_AHEAD_HEADER`). It answers nothing that anyone reads. */
  socketAhead?(origin: string): Promise<unknown>;
  /** Only where the mind runs elsewhere: the answer to its dial, a session of the API that ends
   *  in the object which holds the mind's link (./provided-mind.ts). */
  link?(dial: Request): Promise<Response>;
  /** Only where the mind runs elsewhere: one platform fact, appended now, or kept and appended
   *  when the mind is back (./provided-mind.ts `appendOrKeep`). */
  appendOrKeep?(path: string, fact: PlatformFact): Promise<void>;
  /** Only where the mind runs elsewhere: answers when a mind is handed in after hand-in number
   *  `after` (./provided-mind.ts `linked`). */
  linked?(after: number): Promise<void>;
};

/** One platform fact for the mind's log, with the key that makes it one. */
export type PlatformFact = {
  type: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
};

/** THE BOUNDARY'S ONE RULE: a request on the mind's control-plane hostname is the control plane's
 *  (sign-in, the secrets pages, the API, the MCP server). A request on any other
 *  hostname is the mind's: its config worker answers it, and what happens there is userland's
 *  decision. */
export const isControlPlaneRequest = (
  request: Pick<Request, "url">,
  config: Pick<MindConfig, "controlPlaneHostname">,
) => isControlPlaneHostname(config, new URL(request.url).hostname);

/** A REQUEST WHOSE HOSTNAME ENDS WITH A DOT IS REFUSED, before anything else. `example.com.` is
 *  the same DNS name as `example.com`, but another origin to a browser and another string to
 *  every comparison after this one: its cookies, its tokens' resource and its place on one side
 *  of the boundary's rule would each need the same care. 421: this server does not answer for
 *  that authority (RFC 9110 §15.5.20). */
function dottedHostnameRefusal(request: Pick<Request, "url">): Response | undefined {
  if (!new URL(request.url).hostname.endsWith(".")) return undefined;
  return new Response("This hostname ends with a dot. Ask again without it.\n", { status: 421 });
}

export async function boundaryResponse(
  incoming: Request,
  env: DoorEnv,
  ctx: ExecutionContext,
  mind: MindTransport,
  // the Door's alone (./rpc.ts), for every request of the mind's to a hostname of its zones; the
  // stamp is set only on the forward to the mind's hosts (`ownStamped`)
  { own }: { own?: true } = {},
): Promise<Response> {
  const request = withoutOutsidePlaceholders(incoming);
  const dotted = dottedHostnameRefusal(request);
  if (dotted) return dotted;
  const secure = httpsRedirect(request);
  if (secure) return secure;
  const config = boundaryConfigOf(env);
  // `fromAuth`: only the auth Worker's answer names the signer of an event (the key it verified)
  const recordFacts = (response: Response, fromAuth = false) => {
    const { answer, recorded: appended } = recorded(response, (path, events) =>
      mind.append(path, events, fromAuth),
    );
    ctx.waitUntil(appended);
    return answer;
  };
  if (!isControlPlaneRequest(request, config))
    return edgeCachedPublicImmutable(request, ctx, () =>
      mindHostResponse(
        request,
        {
          auth: env.AUTH,
          config,
          recordFacts,
          // never waited for, and a failure of it fails nothing: the socket's own request follows
          socketAhead:
            mind.socketAhead &&
            ((origin) => ctx.waitUntil(mind.socketAhead!(origin).catch(() => undefined))),
        },
        (forwarded) => mind.fetch(own ? ownStamped(forwarded, request) : forwarded),
      ),
    );
  const url = new URL(request.url);
  const route = controlPlaneRouteOf(url);
  // THE API IS A SESSION THAT ENDS HERE (./control-plane-api.ts), and the mind gets none of its
  // socket. Under `/api/` the rest is the mind's, as before (a signed file URL, a webhook).
  if (route === "api" && url.pathname === "/api") {
    // WHERE THE SESSION ENDS is the dial's to say, and nothing about who it is: a mind that hands
    // itself in says so (iterate/mind-api `MIND_PROVIDE_EXTERNAL_MIND_HEADER`), and its socket
    // ends in the object that holds its link. A stack whose mind is a Worker takes none.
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
  // THE EGRESS GATEWAY'S PATH FOR THE SOCKET THAT CARRIES ITS BYTES (iterate/mind-api
  // `MIND_EGRESS_GATEWAY_PATH`): this exact path, as a WebSocket upgrade alone, goes to the
  // gateway's entrypoint for its providers, which checks the dial's ticket and accepts the
  // socket. Nobody is asked here: the ticket came from `provideEgressGateway`, which asked
  // (./control-plane-api.ts). A mind's own request to this path comes here as anyone's dial
  // does, and needs a ticket as anyone's. The dial goes on without a caller's stamps, which only
  // the boundary writes, and without a browser's cookie. A stack with no egress gateway has no
  // such path.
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
  // A RECORD OF THE MIND'S IDENTITY, posted to the auth Worker's intake: the answer is the auth
  // Worker's own, at once, and the facts that its rows owe the mind's log are delivered to `/`
  // after it, as well as that goes (./identity-delivery.ts). The facts come by RPC, so this answer's
  // facts header, which the intake does not set, is dropped unread.
  if (route === "auth" && forwarded.method === "POST" && url.pathname === MIND_IDENTITY_PATH)
    return identityIntakeAnswer(
      withFacts(await env.AUTH.fetch(forwarded), []),
      env.AUTH,
      (events) => mind.append("/", events),
      (work) => ctx.waitUntil(work),
    );
  if (route === "auth") return recordFacts(await env.AUTH.fetch(forwarded), true);
  if (route === "secrets") {
    // an approval of an act whose caller stopped waiting: the mind does the act now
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

/** The mind's own request, stamped so after `stampedRequest` stripped every `x-itx-*` header and
 *  every mark: only the mind's hosts get it, with the mark that the code's egress wrote, which
 *  resumes its chain there (core/itx/src/cause.ts). */
function ownStamped(forwarded: Request, own: Request): Request {
  const headers = new Headers(forwarded.headers);
  headers.set(ITX_OWN_HEADER, "1");
  const mark = own.headers.get(ITERATE_CAUSE_HEADER);
  if (mark) headers.set(ITERATE_CAUSE_HEADER, mark);
  return new Request(forwarded, { headers });
}

function isPublicImmutableCacheable(response: Response): boolean {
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

/** Edge-cache responses that explicitly declare BOTH `public` AND `immutable` (e.g. `esm.iterate.com`
 *  pinned modules and content-hashed public assets). Served straight from Cloudflare's PoP cache
 *  without touching `env.AUTH`, DOs, or dynamic workers.
 *
 *  Trust boundary: only unauthenticated `GET` requests (no `Cookie` or `Authorization`) may populate
 *  the shared PoP cache, and any cached entry that fails the `public` + `immutable` + `Vary` check
 *  (e.g. stale pre-fix entries) is evicted on hit and fetched fresh from origin. */
async function edgeCachedPublicImmutable(
  request: Request,
  ctx: ExecutionContext,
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
  const url = new URL(request.url);
  if (url.pathname.startsWith("/.iterate/") || url.pathname.startsWith("/.well-known/"))
    return fetchOrigin();
  // Cloudflare's Cache API only stores GET entries; HEAD requests share the GET cache key.
  const cacheKey = new Request(url.href, { method: "GET" });
  const hit = await cache.match(cacheKey).catch(() => undefined);
  if (hit) {
    if (!isPublicImmutableCacheable(hit)) {
      ctx.waitUntil(cache.delete(cacheKey).catch(() => undefined));
    } else {
      const etag = hit.headers.get("etag");
      if (etag && request.headers.get("if-none-match") === etag)
        return new Response(null, { status: 304, headers: hit.headers });
      if (request.method === "HEAD")
        return new Response(null, { status: hit.status, headers: hit.headers });
      return hit;
    }
  }
  const answer = await fetchOrigin();
  if (
    request.method === "GET" &&
    !request.headers.has("cookie") &&
    !request.headers.has("authorization") &&
    isPublicImmutableCacheable(answer)
  ) {
    ctx.waitUntil(cache.put(cacheKey, answer.clone()).catch(() => undefined));
  }
  return answer;
}
