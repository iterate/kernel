import { mindApiUrlOf } from "iterate/mind-api";
import { MIND_IDENTITY_PATH } from "iterate/mind-identity-log";
import { failureKind, isPlatformFailureKind } from "iterate/platform-retry";
import { nameInEmail } from "iterate/principal";
import { KEY_TOKEN_PATH, STATEMENTS_PATH } from "iterate/signed";
import { accessSignInResponse } from "./access-sign-in.ts";
import { signInOf } from "./asking-app.ts";
import { authorizeResponse, installerApproves } from "./authorize.ts";
import { personSessionOf } from "./cookies.ts";
import { deviceCallbackResponse } from "./device/callback.ts";
import { devicePageResponse } from "./device/page.ts";
import { devicePollResponse } from "./device/poll.ts";
import {
  CALLBACK_PATH as DEVICE_CALLBACK_PATH,
  DEVICE_AUTHORIZATION_PATH,
  VERIFICATION_PATH,
} from "./device/protocol.ts";
import {
  deviceAuthorizationResponse,
  deviceRegistrationResponse,
  metadataResponse,
} from "./device/start.ts";
import { TOO_MANY } from "./device/limits.ts";
import { emailAddressPage, emailSignInResponse } from "./email-sign-in.ts";
import { mindSignInResponse } from "./mind-sign-in.ts";
import { vouchResponse } from "./vouch.ts";
import { IOS_ASSOCIATION_PATH, IOS_CLIENT_PATH, IOS_RETURN_PATH, iosAssociationResponse, iosClientResponse, iosReturnResponse } from "./ios.ts";
import { isDevMind } from "./dev-mind.ts";
import { firstPasskeyResponse } from "./enrolment.ts";
import { configOf, type Env, homepageOf, issuerOf } from "./env.ts";
import { identityIntakeResponse, identityLogResponse } from "./identity.ts";
import {
  OWNER_PROOF_PATH,
  mindClientResponse,
  mindMemberResponse,
  ownerProofResponse,
  simpleIdentityResponse,
} from "./simple-identity.ts";
import { MIND_CLIENT_PATH, MIND_MEMBER_PATH } from "iterate/simple-identity";
import { hostTokenResponse } from "./host-tokens.ts";
import { keyTokenResponse } from "./key-tokens.ts";
import { keysPagesResponse } from "./keys-pages.ts";
import { isMemberSession, membersResponse } from "./members.ts";
import { mindsPageResponse } from "./minds-page.ts";
import {
  AUTHORIZE_ENDPOINT,
  authorizationServer,
  CLIENT_REGISTRATION_ENDPOINT,
  externalIdentityResourceOf,
  identityResourceOf,
  knownResourceOf,
  oauthEnv,
  withKnownResource,
  tokenEndpointResponse,
  TOKEN_ENDPOINT,
  USERINFO_ENDPOINT,
} from "./oauth.ts";
import {
  errorPage,
  notMemberPage,
  signInPage,
  SIGN_OUT_PATH,
} from "./pages.ts";
import { passkeySignInResponse } from "./passkey-sign-in.ts";
import {
  INSTALLER_APPROVE_PATH,
  INSTALLER_END_PATH,
  installerEndResponse,
  installerOf,
} from "./installer.ts";
import { SESSIONS_PATH, sessionsResponse } from "./sessions-page.ts";
import { applicationPage } from "./application.ts";
import { launchOf, mindMarkOf } from "./mind-mark.ts";
import { AFTER_SIGN_OUT, SIGN_IN_PATH, signOutResponse } from "./sign-in.ts";
import { statementDraftsResponse } from "./statement-drafts.ts";
import { statementsResponse } from "./statements.ts";
import { noStoreJson } from "./util.ts";
import { whoIs } from "./who-is.ts";

export async function authResponse(
  asked: Request,
  env: Env,
  ctx: ExecutionContext,
) {
  const answer = await answerOf(asked, env, ctx).catch((error) => {
    if (!isPlatformFailureKind(failureKind(error))) throw error;
    // a platform blip that outlasted its retry: a page that says so, not the boundary's bare 500
    const { pathname, search } = new URL(asked.url);
    return errorPage(
      "We could not reach our store just now. Try again in a few seconds.",
      503,
      new Headers({ "retry-after": "5" }),
      [{ href: `${pathname}${search}`, label: "Try again" }],
    );
  });
  return answer;
}

async function answerOf(asked: Request, env: Env, ctx: ExecutionContext) {
  const url = new URL(asked.url);
  // the cookies and the metadata name the issuer's origin alone
  if (url.origin !== issuerOf(env))
    return new Response("Not found", { status: 404 });
  const { pathname } = url;
  const request =
    pathname === AUTHORIZE_ENDPOINT || pathname === TOKEN_ENDPOINT
      ? await withKnownResource(env, asked)
      : asked;
  const get = request.method === "GET" || request.method === "HEAD";
  if (pathname === IOS_ASSOCIATION_PATH || pathname === IOS_CLIENT_PATH || pathname === IOS_RETURN_PATH) {
    if (!get) return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    if (pathname === IOS_ASSOCIATION_PATH) return iosAssociationResponse(url.hostname, request.method === "HEAD");
    return pathname === IOS_CLIENT_PATH ? iosClientResponse(url.origin) : iosReturnResponse(url);
  }
  if (pathname === AUTHORIZE_ENDPOINT) return authorizeResponse(env, request);
  if (pathname === USERINFO_ENDPOINT) return userinfoResponse(env, request);
  if (pathname === TOKEN_ENDPOINT && request.method === "POST")
    return (
      (await devicePollResponse(env, request, ctx)) ||
      (await hostTokenResponse(env, request)) ||
      tokenEndpointResponse(env, request, ctx)
    );
  if (
    pathname === "/.well-known/oauth-authorization-server" &&
    request.method === "GET"
  )
    return metadataResponse(env, request, ctx);
  if (pathname === CLIENT_REGISTRATION_ENDPOINT && request.method === "POST") {
    const registered = await deviceRegistrationResponse(env, request, ctx);
    if (registered) return registered;
  }
  if (pathname === DEVICE_AUTHORIZATION_PATH && request.method === "POST")
    return deviceAuthorizationResponse(env, request);
  if (pathname === VERIFICATION_PATH && (get || request.method === "POST"))
    return devicePageResponse(env, request);
  if (pathname === DEVICE_CALLBACK_PATH && get)
    return deviceCallbackResponse(env, request);
  if (pathname === MIND_IDENTITY_PATH && configOf(env).identity === "simple")
    return get
      ? simpleIdentityResponse(env, url.hostname)
      : new Response("This mind has no log of signed records.\n", {
          status: 405,
        });
  if (pathname === MIND_CLIENT_PATH && get)
    return mindClientResponse(env, url.hostname);
  if (pathname === MIND_MEMBER_PATH && request.method === "POST")
    return mindMemberResponse(env, request);
  if (pathname === OWNER_PROOF_PATH && get)
    return ownerProofResponse(env, request);
  if (pathname === MIND_IDENTITY_PATH && get)
    return identityLogResponse(env, {
      hostname: url.hostname,
      after: url.searchParams.get("after"),
    });
  if (pathname === MIND_IDENTITY_PATH && request.method === "POST")
    return identityIntakeResponse(env, request);
  if (get && pathname === "/") {
    const [session, launch] = await Promise.all([personSessionOf(env, request), launchOf(env)]);
    if (session && !(await isMemberSession(env, session)))
      return notMemberPage({
        mind: configOf(env).controlPlaneHostname,
        email: session.email,
      });
    if (launch.application)
      return applicationPage(launch.application, url.origin, !!session, request.method === "HEAD");
    const home = launch.home ?? homepageOf(env);
    return new Response(null, {
      status: 302,
      headers: {
        location: home === `${issuerOf(env)}/` ? SESSIONS_PATH : home,
        "cache-control": "no-store",
      },
    });
  }
  if (pathname === SIGN_IN_PATH && get) {
    const next = url.searchParams.get("next") || "/";
    const signIn = await signInOf(env, next);
    if (!signIn) return errorPage(TOO_MANY, 429);
    const methods = signIn.app
      ? signIn.methods.filter((m) => m !== "guest")
      : signIn.methods.filter((m) => m !== "guest" && m !== "mind");
    // a member of another mind comes in by an app's own sign-in alone (./mind-sign-in.ts)
    if (methods[0] === "mind")
      return Response.redirect(
        `${issuerOf(env)}/sign-in/mind?${new URLSearchParams({ next })}`,
        302,
      );
    if (methods[0] === "email") return emailAddressPage(env, next, signIn);
    return signInPage({
      mind: configOf(env).controlPlaneHostname,
      // an app's own sign-in shows the app's icon
      mindMark: signIn.app ? null : await mindMarkOf(env),
      next,
      app: signIn.app,
      offersEmail: methods.includes("email"),
      offersMind: methods.includes("mind"),
      asksAtOpen: !url.searchParams.has(AFTER_SIGN_OUT),
      noPasskeyYet: !(await env.DB.prepare(
        `select 1 from keys where format = 'webauthn' and outsider = 0 limit 1`,
      ).first()),
      devMind: await isDevMind(env),
    });
  }
  const members = await membersResponse(env, request, (token, resource) =>
    whoIs(env, token, resource),
  );
  if (members) return members;
  const emailSignIn = await emailSignInResponse(env, request);
  if (emailSignIn) return emailSignIn;
  const mindSignIn = await mindSignInResponse(env, request);
  if (mindSignIn) return mindSignIn;
  const vouch = await vouchResponse(env, request);
  if (vouch) return vouch;
  const accessSignIn = await accessSignInResponse(env, request);
  if (accessSignIn) return accessSignIn;
  const passkeySignIn = await passkeySignInResponse(env, request);
  if (passkeySignIn) return passkeySignIn;
  if (pathname === SIGN_OUT_PATH && request.method === "POST")
    return signOutResponse(env, request);
  const firstPasskey = await firstPasskeyResponse(env, request);
  if (firstPasskey) return firstPasskey;
  if (pathname === KEY_TOKEN_PATH && request.method === "POST")
    return keyTokenResponse(env, request);
  if (pathname === INSTALLER_END_PATH && request.method === "POST")
    return installerEndResponse(env, request);
  if (pathname === INSTALLER_APPROVE_PATH && request.method === "POST")
    return installerApproveResponse(env, request);
  const sessions = await sessionsResponse(env, request);
  if (sessions) return sessions;
  const minds = await mindsPageResponse(env, request);
  if (minds) return minds;
  const keys = await keysPagesResponse(env, request);
  if (keys) return keys;
  if (pathname === STATEMENTS_PATH && request.method === "POST")
    return statementsResponse(env, request);
  const drafts = await statementDraftsResponse(env, request);
  if (drafts) return drafts;
  return authorizationServer(env).fetch(request, oauthEnv(env), ctx);
}

async function installerApproveResponse(env: Env, request: Request): Promise<Response> {
  const installer = await installerOf(env, request);
  if (!installer) return noStoreJson({ error: "invalid_token" }, 401);
  const body = (await request.json().catch(() => null)) as { request?: unknown } | null;
  if (typeof body?.request !== "string" || body.request.length > 4096)
    return noStoreJson({ error: "invalid_request", error_description: "send { request }" }, 400);
  const answer = await installerApproves(env, body.request, installer);
  return "refused" in answer
    ? noStoreJson({ error: "access_denied", error_description: answer.refused }, 403)
    : noStoreJson(answer);
}

/** `GET /oauth2/userinfo` with `Authorization: Bearer <token>` and optional `?resource=<origin>`:
 *  verifies a live OAuth access token for `resource` (defaulting to `Origin` or the mind's API
 *  resource) and returns the caller's identity (`sub`, `userId`, `name`, `email?`, `member`,
 *  `method`, `resource`, `expiresAt`). Used by app Workers in `fetch(request)` and SPAs to inspect
 *  a host-scoped `identity` token without any kernel shadow paths on the app host. */
async function userinfoResponse(env: Env, request: Request): Promise<Response> {
  const config = configOf(env);
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  const allowedOrigin = origin ? identityResourceOf(config, origin) : null;
  const corsHeaders = (matchOrigin: string | null) => {
    const h = new Headers({ "cache-control": "no-store", vary: "Origin" });
    if (matchOrigin) {
      h.set("access-control-allow-origin", matchOrigin);
      h.set("access-control-allow-methods", "GET, OPTIONS");
      h.set("access-control-allow-headers", "authorization");
    }
    return h;
  };
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET, HEAD, OPTIONS" } });
  }
  const authHeader = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const bearer = match?.[1];
  const askedResource =
    url.searchParams.get("resource") ||
    allowedOrigin ||
    mindApiUrlOf(config.controlPlaneHostname);
  const resource = knownResourceOf(env, askedResource);
  // Only reflect CORS when the caller's Origin matches the verified token's resource.
  const headers = corsHeaders(allowedOrigin && allowedOrigin === resource ? allowedOrigin : null);
  if (!bearer) {
    headers.set("www-authenticate", 'Bearer realm="iterate"');
    return Response.json({ error: "invalid_token" }, { status: 401, headers });
  }
  const identity = await whoIs(env, bearer, resource);
  if (!identity || !identity.method || identity.provide) {
    headers.set("www-authenticate", 'Bearer realm="iterate", error="invalid_token"');
    return Response.json({ error: "invalid_token" }, { status: 401, headers });
  }
  const email =
    identity.method === "guest" || identity.method === "mind"
      ? ""
      : identity.principal.email || "";
  const name = identity.name || nameInEmail(email);
  const isExternalResource = Boolean(externalIdentityResourceOf(config, resource));
  return Response.json(
    {
      sub: identity.principal.actor,
      userId: identity.principal.actor,
      name,
      ...(email ? { email } : {}),
      member: isExternalResource ? false : identity.member,
      method: identity.method,
      ...(identity.mind ? { mind: identity.mind } : {}),
      resource,
      expiresAt: identity.expiresAt,
    },
    { status: 200, headers },
  );
}
