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
  const outbound = new Request(request, { headers });
  const door = itxHost().egress;
  if (from.signFor && !door) throw new Error("egress: this host signs no request for another mind");
  return door ? door(outbound, { path: from.path, signFor: from.signFor }) : fetch(outbound);
}

// Past the loop limit a read of a repo still goes out: git's fetch from Artifacts, where the mind's
// repos are, changes nothing there. Any other request may act, whatever its method.
function readsRepo(request: Request): boolean {
  const url = new URL(request.url);
  if (!url.hostname.endsWith(".artifacts.cloudflare.net")) return false;
  if (request.method === "GET")
    return url.pathname.endsWith("/info/refs") && url.search === "?service=git-upload-pack";
  return request.method === "POST" && url.pathname.endsWith("/git-upload-pack");
}
