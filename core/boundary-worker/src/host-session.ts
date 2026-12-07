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
  const answer = withoutSessionCookies(await forward(stamp.forwarded));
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
  if (signedOutHere(request)) location.searchParams.set("prompt", "select_account");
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

const POST_HANDLERS: Record<string, (request: Request, deps: HostDeps) => Promise<Response>> = {
  [SIGN_OUT_PATH]: signOutResponse,
  [HOST_CODE_BEGIN_PATH]: hostCodeBeginResponse,
  [HOST_CODE_PATH]: hostCodeResponse,
  [GUEST_SESSION_PATH]: guestSessionResponse,
};

async function hostSessionPathResponse(request: Request, deps: HostDeps) {
  const { pathname } = new URL(request.url);
  if (request.method === "GET") {
    if (pathname === CALLBACK_PATH) return callbackResponse(request, deps);
    if (pathname === SIGNED_OUT_PATH) return signedOutPage(request);
  }
  if (request.method === "POST" && Object.hasOwn(POST_HANDLERS, pathname)) {
    if (!isOwnPagePost(request))
      return new Response("Cross-site request refused\n", { status: 403 });
    return POST_HANDLERS[pathname]!(request, deps);
  }
  return new Response("Not found\n", { status: 404 });
}

const isOwnPagePost = (request: Request) =>
  isSameOriginBrowserRequest(request) && Boolean(request.headers.get("origin"));

const signedOutHere = (request: Request) =>
  cookieValueOf(request.headers.get("cookie"), SIGNED_OUT_COOKIE) === "1";

async function hostCodeBeginResponse(request: Request, { auth, config }: HostDeps) {
  const headers = new Headers({ "cache-control": "no-store" });
  const token = sessionTokenOf(request);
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
  // Leave the verifier cookie on refusal so a second concurrent tab's flow is not wiped.
  if (!session) return Response.json({ error: "refused" }, { status: 403, headers });
  headers.append("set-cookie", cookie(HOST_CODE_COOKIE, "", 0));
  headers.append("set-cookie", cookie(HOST_SESSION_COOKIE, session.token, session.expiresIn));
  return new Response(null, { status: 204, headers });
}

async function guestSessionResponse(request: Request, { auth, recordFacts }: HostDeps) {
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
  const token = sessionTokenOf(request);
  const origin = new URL(request.url).origin;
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
  headers.append("set-cookie", cookie(SIGNED_OUT_COOKIE, "1", 24 * 3600));
  return new Response(null, { status: 303, headers });
}

// Stay on this host so CSP `form-action 'self'` does not block the redirect; meta refresh starts a new navigation.
function signedOutPage(request: Request) {
  const host = htmlEscaped(new URL(request.url).host);
  return new Response(
    standalonePage({
      title: "Signed out",
      head: '<meta http-equiv="refresh" content="0;url=/">',
      body: `<h1>Signed out</h1><p>You are signed out of ${host}.</p><p><a href="/">Sign in again</a></p>`,
      reporter: true,
    }),
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } },
  );
}

function exchangeSetup({ auth, config, recordFacts }: HostDeps) {
  const as = { ...authorizationServer(controlPlaneOriginOf(config)) };
  as.revocation_endpoint = as.token_endpoint;
  const options = {
    signal: AbortSignal.timeout(10_000),
    [oauth.customFetch]: async (input: string, init: RequestInit) =>
      recordFacts(await auth.fetch(new Request(input, init))),
  };
  return { as, options };
}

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

function notMemberPage(mind: string, email: string) {
  return plainPage(
    "You can't continue",
    `You are signed in as ${email}, and that address is not a member of ${mind}. Ask the mind's owner to add it.`,
    403,
    undefined,
    `<form method="post" action="${SIGN_OUT_PATH}"><button type="submit">Use another account</button></form>`,
  );
}

function appRefusedPage(host: string, email: string, challenge: string | null) {
  const page = plainPage(
    "This app refused you",
    `You are signed in${email ? ` as ${email}` : ""}, and you are a member of this mind. The code that serves ${host} refused your request all the same: the fault is in that app's code, not in your sign-in. Signing in again will not help.`,
    401,
  );
  if (challenge) page.headers.set("www-authenticate", challenge);
  return page;
}

const htmlEscaped = (text: string) =>
  text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

function plainPage(title: string, message: string, status: number, setCookie?: string, after = "") {
  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  if (setCookie) headers.set("set-cookie", setCookie);
  return new Response(
    standalonePage({
      title,
      head: "",
      body: `<h1>${title}</h1><p>${htmlEscaped(message)}</p>${after}`,
      reporter: true,
    }),
    { status, headers },
  );
}
