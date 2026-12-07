import { ITERATE_CAUSE_HEADER } from "iterate/lib";
import { ITERATE_SERVE_TOKEN_HEADER } from "iterate/mind-ingress";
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
  refuseActPastLimit(cause, `egress to ${new URL(request.url).host}`);
  const headers = new Headers(request.headers);
  stampCallerHeaders(headers, null);
  for (const name of Object.keys(itxHost().loadedCodeRequestHeaders?.() || {}))
    headers.delete(name);
  headers.delete(ITERATE_SERVE_TOKEN_HEADER);
  if (cause) headers.set(ITERATE_CAUSE_HEADER, causeHeader(cause, new URL(request.url).hostname));
  headers.delete(FETCH_UPGRADE_RESUMABLE_HEADER);
  if (!headers.has("user-agent")) headers.set("user-agent", "iterate");
  const outbound = new Request(request, { headers });
  const door = itxHost().egress;
  if (from.signFor && !door) throw new Error("egress: this host signs no request for another mind");
  return door ? door(outbound, { path: from.path, signFor: from.signFor }) : fetch(outbound);
}
