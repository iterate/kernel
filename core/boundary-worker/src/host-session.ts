import { withFacts } from "iterate/facts";
import { cookieValueOf, isSameOriginBrowserRequest, sameOriginPath } from "iterate/lib";
import { authorizationCodeRequest, authorizationServer } from "iterate/oauth";
import { type MindConfig, controlPlaneOriginOf } from "iterate/mind-config";
import { MIND_IDENTITY_PATH, reservedPathOf } from "iterate/mind-identity-log";
import { BIRTH_STATUS_PATH, CLIENT_MODULE_PATH, ITX_SOCKET_PATH } from "iterate/mind-ingress";
import { standalonePage } from "iterate/standalone-page";
import {
  type AuthService,
  GUEST_SESSION_PATH,
  HOST_CODE_BEGIN_PATH,
  HOST_CODE_PATH,
  HOST_SESSION_PREFIX,
  ISSUER_HOST_CODE_PATH,
} from "iterate/workers";
import * as oauth from "oauth4webapi";
import { z } from "zod";
import { mindHostSignInAnswerOf } from "./mind-host-sign-in.ts";
import {
  cookie,
  FLOW_COOKIE,
  flowCookieOf,
  HOST_CODE_COOKIE,
  HOST_SESSION_COOKIE,
  sessionTokenOf,
  setsSessionCookie,
  SIGNED_OUT_COOKIE,
} from "./session-cookies.ts";
import { socketAnswer, stampedRequest } from "./stamp.ts";

const FLOW_SECONDS = 10 * 60;
const HOST_CODE_SECONDS = 2 * 60;
const CALLBACK_PATH = `${HOST_SESSION_PREFIX}callback`;
const SIGN_OUT_PATH = `${HOST_SESSION_PREFIX}sign-out`;
const SIGNED_OUT_PATH = `${HOST_SESSION_PREFIX}signed-out`;

// `clientId` is the one the sign-in found: the callback never asks for one, so a hand-made cookie
// there makes no client.
const Flow = z.object({
  state: z.string(),
  verifier: z.string(),
  next: z.string(),
  clientId: z.string(),
});

type HostDeps = {
  auth: AuthService;
  config: MindConfig;
  recordFacts: (response: Response) => Response | Promise<Response>;
};

// Every hostname but the control-plane hostname is the mind's, whose code may be hostile: the session cookie
// never reaches it, and the boundary answers `/.iterate/`, the identity log's path and the stack
// key's path itself. The page's itx, the client module and the birth's status alone go on from
// under `/.iterate/`, stamped as any request: the mind Worker answers them, and the mind's code
// never gets them.
export async function mindHostResponse(
  request: Request,
  deps: HostDeps,
  forward: (forwarded: Request) => Promise<Response>,
): Promise<Response> {
  const url = new URL(request.url);
  if (
    url.pathname.startsWith(HOST_SESSION_PREFIX) &&
    url.pathname !== ITX_SOCKET_PATH &&
    url.pathname !== CLIENT_MODULE_PATH &&
    url.pathname !== BIRTH_STATUS_PATH
  )
    return hostSessionPathResponse(request, deps);
  // A MIND'S CODE PUBLISHES NO IDENTITY AND NO KEY. A mind's identity log and its stack's key are
  // read at a hostname, by another mind (iterate/mind-identity-log `publishedMindOf`) and by
  // iterate Cloud: code that answered one of these paths could publish a log or a key as a mind
  // at any hostname of its zones. So the mind never gets these two paths, in any spelling that
  // `reservedPathOf` takes for one of them.
  // THE IDENTITY LOG is the auth Worker's answer, on every hostname that the log's last record
  // lists, so that a reader finds the mind at each name a root key gave it; on any other
  // hostname the auth Worker answers 404. A record is posted at the control-plane hostname alone.
  const reserved = reservedPathOf(url.pathname);
  if (reserved) {
    const readsTheLog =
      reserved.exact &&
      reserved.path === MIND_IDENTITY_PATH &&
      (request.method === "GET" || request.method === "HEAD");
    if (!readsTheLog) return new Response("Not found\n", { status: 404 });
    return deps.auth.identityLog(url.hostname, url.searchParams.get("after"));
  }
  // THE MIND IS NOT STARTED WHILE THE AUTH WORKER ANSWERS: that was tried and gained nothing.
  // Cloudflare answers a WebSocket upgrade with a new isolate of each Worker on its way (why is
  // not known). On 4 Dec 2026 the boundary sent the mind a request ahead of a credentialed
  // socket's own (pull 153): the ahead request started the isolate that then served the socket (79
  // of 80 upgrades), and the socket's own request took 208 ms in the mind, not 473. But the auth
  // Worker's answer then came only as the mind's start ended, so the whole upgrade took as long:
  // p50 690 ms of 80 with it, 628 ms of 139 without. What shortens it is a shorter start.
  const stamp = await stampedRequest(request, {
    auth: deps.auth,
    route: null,
    config: deps.config,
  });
  if (stamp.answer) return stamp.answer;
  const answer = withoutSessionCookies(await forward(stamp.forwarded));
  // a mind's request gets the app's answer as it is: no sign-in page is a mind's
  if (stamp.byMind) return answer;
  const decision = mindHostSignInAnswerOf({ answer, request, caller: stamp.caller });
  if (!decision) return answer;
  await answer.body?.cancel();
  if (decision === "not-a-member")
    return notMemberPage(deps.config.controlPlaneHostname, stamp.email || "");
  if (decision instanceof Response) return decision;
  if (decision === "app-refused")
    return appRefusedPage(url.host, stamp.email || "", answer.headers.get("www-authenticate"));
  return signInResponse(request, deps);
}

// The one path that may make the host's client.
async function signInResponse(request: Request, { auth, config }: HostDeps) {
  const url = new URL(request.url);
  const clientId = await auth.hostClient(url.host);
  const {
    url: location,
    state,
    verifier,
  } = await authorizationCodeRequest({
    issuer: controlPlaneOriginOf(config),
    clientId,
    redirectUri: `${url.origin}${CALLBACK_PATH}`,
    resources: [url.origin],
    scopes: ["identity"],
  });
  // OpenID Connect's `prompt`: the issuer says who is signed in there, and offers another account
  if (cookieValueOf(request.headers.get("cookie"), SIGNED_OUT_COOKIE) === "1")
    location.searchParams.set("prompt", "select_account");
  const flow = {
    state,
    verifier,
    next: sameOriginPath(url.pathname + url.search, url.origin),
    clientId,
  };
  return new Response(null, {
    status: 302,
    headers: {
      location: location.href,
      "set-cookie": cookie(FLOW_COOKIE, encodeURIComponent(JSON.stringify(flow)), FLOW_SECONDS),
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

async function hostSessionPathResponse(request: Request, deps: HostDeps) {
  const { pathname } = new URL(request.url);
  if (pathname === CALLBACK_PATH && request.method === "GET")
    return callbackResponse(request, deps);
  if (pathname === SIGN_OUT_PATH && request.method === "POST")
    return signOutResponse(request, deps);
  if (pathname === SIGNED_OUT_PATH && request.method === "GET") return signedOutPage(request);
  if (pathname === HOST_CODE_BEGIN_PATH && request.method === "POST")
    return hostCodeBeginResponse(request, deps);
  if (pathname === HOST_CODE_PATH && request.method === "POST")
    return hostCodeResponse(request, deps);
  if (pathname === GUEST_SESSION_PATH && request.method === "POST")
    return guestSessionResponse(request, deps);
  return new Response("Not found\n", { status: 404 });
}

const isOwnPagePost = (request: Request) =>
  isSameOriginBrowserRequest(request) && Boolean(request.headers.get("origin"));

const signedOutHere = (request: Request) =>
  cookieValueOf(request.headers.get("cookie"), SIGNED_OUT_COOKIE) === "1";

// A MEMBER'S SESSION HERE WITH NO NAVIGATION (iterate/workers `HOST_CODE_PATH`). The page's script
// begins here, asks the issuer for a code with the challenge, and posts the code back: the
// verifier stays in a cookie that no script reads, so the code opens a session only in the
// browser that began. A PERSON WHO SIGNED OUT OF THIS HOST gets none: their sign-out would be
// undone at the next page.
async function hostCodeBeginResponse(request: Request, { auth, config }: HostDeps) {
  if (!isOwnPagePost(request)) return new Response("Cross-site request refused\n", { status: 403 });
  const headers = new Headers({ "cache-control": "no-store" });
  const token = sessionTokenOf(request);
  // 204: this browser has a session here already
  if (token && (await auth.whoIs(token, new URL(request.url).origin)))
    return new Response(null, { status: 204, headers });
  if (signedOutHere(request)) return Response.json({ error: "signed_out" }, { status: 409, headers });
  const verifier = oauth.generateRandomCodeVerifier();
  headers.set("set-cookie", cookie(HOST_CODE_COOKIE, verifier, HOST_CODE_SECONDS));
  return Response.json(
    {
      ask: `${controlPlaneOriginOf(config)}${ISSUER_HOST_CODE_PATH}`,
      challenge: await oauth.calculatePKCECodeChallenge(verifier),
    },
    { headers },
  );
}

async function hostCodeResponse(request: Request, { auth }: HostDeps) {
  if (!isOwnPagePost(request)) return new Response("Cross-site request refused\n", { status: 403 });
  const headers = new Headers({ "cache-control": "no-store" });
  const verifier = cookieValueOf(request.headers.get("cookie"), HOST_CODE_COOKIE);
  const body = z
    .object({ code: z.string().min(1).max(4096) })
    .safeParse(await request.json().catch(() => null));
  const session =
    verifier && body.success && !signedOutHere(request)
      ? await auth.hostSession({
          code: body.data.code,
          verifier,
          origin: new URL(request.url).origin,
        })
      : null;
  // A REFUSAL LEAVES THE VERIFIER: of two tabs that began together the browser holds the second
  // one's, and the first tab's code, refused here, must not take it from the second.
  if (!session) return Response.json({ error: "refused" }, { status: 403, headers });
  headers.append("set-cookie", cookie(HOST_CODE_COOKIE, "", 0));
  headers.append("set-cookie", cookie(HOST_SESSION_COOKIE, session.token, session.expiresIn));
  return new Response(null, { status: 204, headers });
}

// A GUEST HERE WITH NO NAVIGATION AND NO NAME (iterate/workers `GUEST_SESSION_PATH`), for a host
// whose app names "guest". A browser with a live session here keeps it, whoever it is.
async function guestSessionResponse(request: Request, { auth, recordFacts }: HostDeps) {
  if (!isOwnPagePost(request)) return new Response("Cross-site request refused\n", { status: 403 });
  const headers = new Headers({ "cache-control": "no-store" });
  const origin = new URL(request.url).origin;
  const token = sessionTokenOf(request);
  if (token && (await auth.whoIs(token, origin)))
    return new Response(null, { status: 204, headers });
  const made = await auth.guestSession({
    origin,
    address: request.headers.get("cf-connecting-ip"),
  });
  if ("refused" in made) {
    if (made.refused === "host") return new Response("Not found\n", { status: 404, headers });
    headers.set("retry-after", "600");
    return recordFacts(
      withFacts(Response.json({ error: made.refused }, { status: 429, headers }), made.facts),
    );
  }
  headers.append("set-cookie", cookie(HOST_SESSION_COOKIE, made.token, made.expiresIn));
  return recordFacts(withFacts(new Response(null, { status: 204, headers }), made.facts));
}

async function callbackResponse(request: Request, deps: HostDeps) {
  const url = new URL(request.url);
  const flow = Flow.safeParse(flowCookieOf(request));
  // Each failure ends this flow, and its link starts a new one: the page the sign-in began at asks
  // for a sign-in again (an authorization code of the stack from before the move is one of these).
  const again = flow.success ? flow.data.next : "/";
  const failed = (message: string) =>
    plainPage(
      "You can't continue",
      message,
      400,
      cookie(FLOW_COOKIE, "", 0),
      `<p><a href="${htmlEscaped(again)}">Sign in again</a></p>`,
    );
  if (!flow.success)
    return failed("This sign-in expired or began in another browser. Sign in again.");
  const { as, options } = exchangeSetup(deps);
  const client = { client_id: flow.data.clientId };
  let callback: URLSearchParams;
  try {
    callback = oauth.validateAuthResponse(as, client, url.searchParams, flow.data.state);
  } catch (error) {
    if (error instanceof oauth.AuthorizationResponseError)
      return failed("The sign-in was declined. Sign in again.");
    return failed("This sign-in expired or began in another browser. Sign in again.");
  }
  const tokens = await oauth
    .authorizationCodeGrantRequest(
      as,
      client,
      oauth.None(),
      callback,
      `${url.origin}${CALLBACK_PATH}`,
      flow.data.verifier,
      { ...options, additionalParameters: { resource: url.origin } },
    )
    .then((response) => oauth.processAuthorizationCodeResponse(as, client, response))
    .catch((error: unknown) => {
      console.warn({
        event: "boundary.host-sign-in-failed",
        host: url.host,
        message: String(error),
      });
      return null;
    });
  if (!tokens) return failed("The sign-in could not complete. Sign in again.");
  const headers = new Headers({
    location: flow.data.next,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  headers.append(
    "set-cookie",
    cookie(HOST_SESSION_COOKIE, tokens.access_token, tokens.expires_in || 3600),
  );
  headers.append("set-cookie", cookie(FLOW_COOKIE, "", 0));
  headers.append("set-cookie", cookie(SIGNED_OUT_COOKIE, "", 0));
  return new Response(null, { status: 302, headers });
}

async function signOutResponse(request: Request, deps: HostDeps) {
  if (!isOwnPagePost(request))
    return new Response("Cross-site request refused\n", { status: 403 });
  const token = sessionTokenOf(request);
  const origin = new URL(request.url).origin;
  // a token that is live for this host proves its client exists: looking it up makes none
  if (token && (await deps.auth.whoIs(token, origin))) {
    const { as, options } = exchangeSetup(deps);
    const client = { client_id: await deps.auth.hostClient(new URL(origin).host) };
    await oauth
      .revocationRequest(as, client, oauth.None(), token, options)
      .then((response) => response.body?.cancel())
      .catch((error: unknown) =>
        console.warn({ event: "boundary.host-sign-out-not-revoked", message: String(error) }),
      );
  }
  const headers = new Headers({ location: SIGNED_OUT_PATH, "cache-control": "no-store" });
  headers.append("set-cookie", cookie(HOST_SESSION_COOKIE, "", 0));
  // The issuer's own session lives on: without this, the next sign-in here would bring the same
  // person back with no question. A day is long enough for "sign out, then sign in as another".
  headers.append("set-cookie", cookie(SIGNED_OUT_COOKIE, "1", 24 * 3600));
  return new Response(null, { status: 303, headers });
}

// The sign-out's redirects stay on this host: a page's CSP `form-action 'self'` covers every
// redirect after its form's POST, and the browser blocks one to the issuer, which leaves the page
// that shows the person signed in. This page is a new navigation, and `/` begins the sign-in.
function signedOutPage(request: Request) {
  const host = new URL(request.url).host.replace(
    /[&<>"']/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
  return new Response(
    standalonePage({
      title: "Signed out",
      head: '<meta http-equiv="refresh" content="0;url=/">',
      body: `<h1>Signed out</h1><p>You are signed out of ${host}.</p><p><a href="/">Sign in again</a></p>`,
    }),
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

// The token endpoint is reached through the auth Worker's binding: a Worker's fetch to a route of
// its own zone fails.
function exchangeSetup({ auth, config, recordFacts }: HostDeps) {
  const as = { ...authorizationServer(controlPlaneOriginOf(config)) };
  // the library serves revocation at its token endpoint (RFC 7009)
  as.revocation_endpoint = as.token_endpoint;
  const options = {
    signal: AbortSignal.timeout(10_000),
    [oauth.customFetch]: async (input: string, init: RequestInit) =>
      recordFacts(await auth.fetch(new Request(input, init))),
  };
  return { as, options };
}

// The mind may not sign a browser in or out; a handshake's cookies could set or clear the session.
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

// The person's way out is this host's own sign-out: the sign-in that follows asks the issuer who
// they are, and offers another account.
function notMemberPage(mind: string, email: string) {
  return plainPage(
    "You can't continue",
    `You are signed in as ${email}, and that address is not a member of ${mind}. Ask the mind's owner to add it.`,
    403,
    undefined,
    `<form method="post" action="${SIGN_OUT_PATH}"><button type="submit">Use another account</button></form>`,
  );
}

// The app's own 401 and its challenge stay, so a client that reads the status sees what the app
// answered. A sign-in is not offered: it would bring the same session back.
function appRefusedPage(host: string, email: string, challenge: string | null) {
  const page = plainPage(
    "This app refused you",
    `You are signed in${email ? ` as ${email}` : ""}, and you are a member of this mind. The code that serves ${host} refused your request all the same: the fault is in that app's code, not in your sign-in. Signing in again will not help.`,
    401,
  );
  if (challenge) page.headers.set("www-authenticate", challenge);
  return page;
}

/** `after`: HTML of ours, after the message. */
const htmlEscaped = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

function plainPage(title: string, message: string, status: number, setCookie?: string, after = "") {
  const escaped = htmlEscaped(message);
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  if (setCookie) headers.set("set-cookie", setCookie);
  return new Response(
    standalonePage({ title, head: "", body: `<h1>${title}</h1><p>${escaped}</p>${after}` }),
    { status, headers },
  );
}
