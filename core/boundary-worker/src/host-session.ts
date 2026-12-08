import type { MindConfig } from "iterate/mind-config";
import { MIND_IDENTITY_PATH, reservedPathOf } from "iterate/mind-identity-log";
import type { AuthService } from "iterate/workers";
import { setsSessionCookie } from "./session-cookies.ts";
import { socketAnswer, stampedRequest } from "./stamp.ts";

type HostDeps = {
  auth: AuthService;
  config: MindConfig;
};

// Every hostname but the control-plane hostname is the mind's, whose code may be hostile.
// There are NO `/.iterate/*` shadow paths on non-control-plane hosts: the boundary reserves only
// the mind's identity log (`/.well-known/iterate`) and stack key (`/.well-known/iterate-stack-key`)
// so userland code cannot spoof a mind's identity, stamps verified Bearer / Basic / signed-mind
// credentials, strips reserved `__Host-iterate-*` cookie names, and forwards every other path
// straight to the mind's config worker.
export async function mindHostResponse(
  request: Request,
  deps: HostDeps,
  forward: (forwarded: Request) => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  const reserved = reservedPathOf(url.pathname);
  if (reserved) {
    const readsTheLog =
      reserved.exact &&
      reserved.path === MIND_IDENTITY_PATH &&
      (request.method === "GET" || request.method === "HEAD");
    if (!readsTheLog) return new Response("Not found\n", { status: 404 });
    return deps.auth.identityLog(url.hostname, url.searchParams.get("after"));
  }
  const stamp = await stampedRequest(request, {
    auth: deps.auth,
    route: null,
    config: deps.config,
  });
  if (stamp.answer) return stamp.answer;
  return withoutSessionCookies(await forward(stamp.forwarded));
}

// The mind may not set reserved platform cookie names; a handshake's cookies are stripped too.
function withoutSessionCookies(answer: Response): Response {
  if (answer.webSocket) return socketAnswer(answer);
  const setCookies = answer.headers.getSetCookie();
  if (!setCookies.some(setsSessionCookie)) return answer;
  const headers = new Headers(answer.headers);
  headers.delete("set-cookie");
  for (const value of setCookies)
    if (!setsSessionCookie(value)) headers.append("set-cookie", value);
  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}
