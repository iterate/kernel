import { ITERATE_CAUSE_HEADER } from "iterate/lib";
import { parseCause, causeHeader, refuseActPastLimit, type Cause } from "../cause.ts";
import { itxHost } from "../host.ts";
import { FETCH_UPGRADE_RESUMABLE_HEADER } from "./fetch-upgrade.ts";
import { stampCallerHeaders } from "./rpc-stubs.ts";

export function egress(
  request: Request,
  from: {
    cause: Cause | undefined;
    path: string;
    signFor?: string;
  },
): Promise<Response> {
  const cause = from.cause || parseCause(request.headers.get(ITERATE_CAUSE_HEADER));
  if (!readsRepo(request)) refuseActPastLimit(cause, `egress to ${new URL(request.url).host}`);
  const headers = new Headers(request.headers);
  stampCallerHeaders(headers, null);
  for (const name of Object.keys(itxHost().loadedCodeRequestHeaders?.() || {}))
    headers.delete(name);
  if (cause) headers.set(ITERATE_CAUSE_HEADER, causeHeader(cause, new URL(request.url).hostname));
  headers.delete(FETCH_UPGRADE_RESUMABLE_HEADER);
  if (!headers.has("user-agent")) headers.set("user-agent", "iterate");
  const outbound = withOneCacheOption(request, headers);
  const door = itxHost().egress;
  if (from.signFor && !door) throw new Error("egress: this host signs no request for another mind");
  return door ? door(outbound, { path: from.path, signFor: from.signFor }) : fetch(outbound);
}

// workerd writes a Request's cache mode, and a cf.cacheTtl, into cf at each fetch() hop as a
// cacheTtl beside a cacheControl that says the same; a Request then made with that cf, as a JS
// RPC call makes one, refuses the pair. So what leaves egress says it in cacheControl alone,
// which crosses each hop as it is.
const CACHE_MODE_CF: Record<string, Record<string, unknown>> = {
  "no-store": { cacheLevel: "bypass", cacheControl: "no-store" },
  "no-cache": { cacheForceRevalidate: true, cacheControl: "no-cache" },
};

function withOneCacheOption(request: Request, headers: Headers): Request {
  const { cacheTtl, ...cf } = (request.cf || {}) as Record<string, unknown>;
  const mode = request.cache ? CACHE_MODE_CF[request.cache] : undefined;
  if (cacheTtl === undefined && !mode) return new Request(request, { headers });
  if (typeof cacheTtl === "number" && cf.cacheControl === undefined)
    cf.cacheControl = cacheTtl < 0 ? "no-store" : `max-age=${cacheTtl}`;
  const init = { headers, cf: { ...cf, ...mode } };
  if (!mode) return new Request(request, init);
  // A cache mode stays on a Request made from it: only a new one is without.
  const { method, body, redirect, signal } = request;
  return new Request(request.url, { ...init, method, body, redirect, signal });
}

// Past the loop limit a read of the mind's own repos still goes out: git's fetch changes nothing
// there. Any other request is refused past it, whatever its method: a read of another's repos too.
function readsRepo(request: Request): boolean {
  const own = itxHost().reposRemote;
  const url = new URL(request.url);
  if (!own || !url.href.startsWith(own)) return false;
  if (request.method === "GET")
    return url.pathname.endsWith("/info/refs") && url.search === "?service=git-upload-pack";
  return request.method === "POST" && url.pathname.endsWith("/git-upload-pack");
}
