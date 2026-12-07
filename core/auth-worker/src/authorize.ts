import {
  type AuthRequest,
  AuthorizationError,
  authorizationErrorRedirect,
  CimdFetchError,
} from "@cloudflare/workers-oauth-provider";
import { cookieValueOf } from "iterate/lib";
import { mindMcpUrlOf, mindProvideConnectResourceOf } from "iterate/mind-api";
import { MELD_SCOPE, MIND_SIGN_IN_SCOPE, mindOfClient } from "iterate/simple-identity";
import { AccountFacts } from "./account-facts.ts";
import { appOf, appTakes, askingAppOf } from "./asking-app.ts";
import {
  clearGuestCookie,
  clearMindChoiceCookie,
  clearMindCookie,
  clearMindFreshCookie,
  clearSessionCookies,
  endThisSession,
  guestCookie,
  guestOf,
  memberHintCookie,
  MIND_FRESH_COOKIE,
  mindChoiceCookie,
  mindChoiceOf,
  mindFreshOf,
  mindSessionOf,
  type PersonSession,
  requestHashOf,
  personSessionOf,
} from "./cookies.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import {
  AUTHORIZE_ENDPOINT,
  type GrantProps,
  grantedScopes,
  hostCallbackOf,
  hostClientOf,
  oauthHelpers,
  type SignInMetadata,
  mindHostResourceOf,
} from "./oauth.ts";
import { INSTALLER_USER } from "./installer.ts";
import { isMemberSession } from "./members.ts";
import { mindMarkOf } from "./mind-mark.ts";
import { CHOICE_FIELD, chooserPage, consentPage, errorPage, notMemberPage } from "./pages.ts";
import { signInHref } from "./sign-in.ts";
import { admitted, TOO_MANY } from "./device/limits.ts";
import { GUEST_SESSIONS_PER_TEN_MINUTES, guestRefusal } from "./guest-sign-in.ts";
import { mindPersonName, mindSignInHref } from "./mind-sign-in.ts";
import { CALLBACK_PATH as DEVICE_CALLBACK_PATH } from "./device/protocol.ts";
import { deviceStore } from "./device/store.ts";

export async function authorizeResponse(env: Env, request: Request) {
  const answer = await authorizeAnswer(env, request);
  // a mind sign-in's fresh mark answers this authorization or none (./cookies.ts `mindFreshCookie`)
  if (!cookieValueOf(request.headers.get("cookie"), MIND_FRESH_COOKIE)) return answer;
  // a mark that was begun for another request stays for that one (`freshAnswers`)
  const fresh = await mindFreshOf(env, request);
  if (
    fresh?.request &&
    fresh.request !== (await requestHashOf(promptOf(new URL(request.url)).here))
  )
    return answer;
  const headers = new Headers(answer.headers);
  headers.append("set-cookie", clearMindFreshCookie);
  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers,
  });
}

async function authorizeAnswer(env: Env, request: Request) {
  try {
    return request.method === "POST" ? await decide(env, request) : await describe(env, request);
  } catch (error) {
    // A redirect back to the client only once the library validated the client and its redirect.
    if (error instanceof AuthorizationError && error.redirectTo)
      return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return errorPage(error.description, 400);
    if (error instanceof CimdFetchError)
      return errorPage(
        "We could not load this app's description, so we can't tell who it is.",
        400,
      );
    throw error;
  }
}

type Choice = { as: "mind" | "person"; person: string; user: string; app: string };

async function describe(env: Env, request: Request, choice?: Choice) {
  const config = configOf(env);
  const hostResource = mindHostResourceOf(
    config,
    new URL(request.url).searchParams.get("resource"),
  );
  const helpers = oauthHelpers(env, hostResource);
  const parsed = await helpers.parseAuthRequest(request);
  if (parsed.codeChallengeMethod !== "S256" || !parsed.codeChallenge)
    return Response.redirect(
      authorizationErrorRedirect(parsed, "invalid_request", "PKCE with S256 is required."),
      302,
    );
  const scope = grantedScopes(parsed.scope, Boolean(hostResource));
  if (!scope)
    return Response.redirect(
      authorizationErrorRedirect(
        parsed,
        "invalid_scope",
        hostResource
          ? "A mind hostname grants only `identity`."
          : "The mind's API and MCP server grant only `iterate`.",
      ),
      302,
    );
  const mindScope = mindScopeOf(scope);
  const clientMind = mindScope ? await mindOfClient(parsed.clientId) : null;
  if (mindScope && (!clientMind || clientMind.mind === config.mindId))
    return Response.redirect(
      authorizationErrorRedirect(
        parsed,
        "unauthorized_client",
        "Only another mind asks for this scope: the client id is the address of its own document.",
      ),
      302,
    );
  const authRequest = { ...parsed, scope };
  const { prompt, here } = promptOf(new URL(request.url));
  // a hostname's own sign-in: the code goes to ingress on that host alone, and is not a consent
  const hostSignIn = hostResource && authRequest.redirectUri === hostCallbackOf(hostResource);
  // Anyone signed in: a mind hostname takes a person who is no member (`grantRefusal`).
  const person = await personSessionOf(env, request);
  if (clientMind && mindScope === "meld") {
    const member = await mindSessionOf(env, request);
    if (member?.mind.id === clientMind.mind) {
      const client = await helpers.lookupClient(authRequest.clientId);
      const signedIn: SignedIn = {
        userId: member.userId,
        email: member.email,
        method: "mind",
        name: mindPersonName(member.mind.hostname),
        mind: member.mind,
      };
      const { redirectTo, grantId } = await complete(env, signedIn, authRequest, null, client);
      const facts = new AccountFacts();
      facts.add(member.userId, {
        type: "events.iterate.com/account/consent-approved",
        payload: {
          clientId: authRequest.clientId,
          clientName: client?.clientName || authRequest.clientId,
          minds: null,
          scopes: authRequest.scope,
        },
        idempotencyKey: `account/consent-approved/${grantId}`,
      });
      console.info({ event: "auth.meld-granted", by: "mind", mind: clientMind.mind });
      return facts.on(
        new Response(null, {
          status: 302,
          headers: { location: redirectTo, "cache-control": "no-store" },
        }),
      );
    }
    if (!person || !(await isMemberSession(env, person)))
      return Response.redirect(
        `${issuerOf(env)}${mindSignInHref(here, clientMind.hostname)}`,
        302,
      );
  }
  const takesPerson = !person || !hostResource || (await hostTakes(env, hostResource, person));
  if (takesPerson === null) return errorPage(TOO_MANY, 429);
  let session: SignedIn | null = null;
  // whether this request spent the fresh mark, which answers a `select_account` too
  let fresh = false;
  if (choice) {
    if (!hostSignIn || new URL(hostResource).host !== choice.app) return choiceEnded();
    if (choice.as === "person") {
      if (person?.userId !== choice.person || !takesPerson) return choiceEnded();
      session = person;
    } else {
      const mind = await mindPersonAt(env, hostResource, request);
      if (mind?.userId !== choice.user) return choiceEnded();
      session = mind;
    }
  } else if (person && takesPerson) session = person;
  else if (hostSignIn && person) {
    const mind = await mindPersonAt(env, hostResource, request);
    fresh = Boolean(
      mind &&
      (await freshAnswers(env, request, mind.userId, new URL(hostResource).host, here, true)),
    );
    if (fresh) session = mind;
  } else if (hostSignIn)
    session =
      (await guestAt(env, hostResource, request)) ||
      (await mindPersonAt(env, hostResource, request));
  const guest = session?.method === "guest";
  // a member of another mind, as a guest: a cookie of their own, with no session row
  const cookieOnly = guest || session?.method === "mind";
  const signIn = `${issuerOf(env)}${signInHref(here)}`;
  if (!session) return Response.redirect(signIn, 302);
  const answered =
    prompt === "select_account" &&
    hostSignIn &&
    session.method === "mind" &&
    (fresh || (await freshAnswers(env, request, session.userId, new URL(hostResource).host, here)));
  const asked = answered ? null : prompt;
  const offer =
    asked === "select_account" && hostSignIn && !cookieOnly
      ? await mindOffer(env, request, hostResource, here, session.userId)
      : null;
  if (asked === "login" || (asked && cookieOnly)) {
    const facts = new AccountFacts();
    if (!cookieOnly) await endThisSession(env, request, facts);
    const headers = new Headers({ location: signIn, "cache-control": "no-store" });
    const cleared = guest
      ? [clearGuestCookie]
      : cookieOnly
        ? [clearMindCookie]
        : clearSessionCookies(env);
    for (const one of cleared) headers.append("set-cookie", one);
    return facts.on(new Response(null, { status: 302, headers }));
  }
  if (asked === "select_account")
    return chooserPage({
      mind: config.controlPlaneHostname,
      mindMark: await mindMarkOf(env),
      email: session.email,
      here,
      app: (await isMemberSession(env, session)) ? null : await askingAppOf(env, here),
      signedOutOf: hostSignIn ? new URL(hostResource).host : undefined,
      mindHostname: offer?.hostname,
      headers: offer
        ? new Headers({ "set-cookie": offer.cookie, "cache-control": "no-store" })
        : undefined,
    });
  const refused = await grantRefusal(env, session, hostResource, here);
  if (refused) return refused;
  if (hostSignIn && guest) {
    if (
      !(await admitted(
        env,
        "guest-session",
        request,
        GUEST_SESSIONS_PER_TEN_MINUTES,
        session.userId,
      ))
    )
      return guestRefusal("session-rate", new URL(hostResource).host);
    const { redirectTo } = await complete(env, session, authRequest, hostResource);
    return new Response(null, {
      status: 302,
      headers: {
        location: redirectTo,
        "set-cookie": await guestCookie(env, {
          id: session.userId,
          key: session.email,
          name: session.name || "",
        }),
        "cache-control": "no-store",
      },
    });
  }
  // a hostname's own sign-in: the code goes to ingress on that host alone, and is not a consent
  if (hostSignIn) {
    const { redirectTo } = await complete(env, session, authRequest, hostResource);
    const headers = new Headers({ location: redirectTo });
    // a session from before the hint existed gains it here
    if (await isMemberSession(env, session)) headers.set("set-cookie", memberHintCookie(env));
    return new Response(null, { status: 302, headers });
  }
  // describe first: a failed lookup leaves nothing in KV
  const details = await helpers.describeConsent(authRequest);
  const consent = await helpers.beginConsent(authRequest);
  return consentPage({
    details,
    handle: consent.handle,
    email: session.email,
    mind: config.controlPlaneHostname,
    mindMark: await mindMarkOf(env),
    resource: resourceInWords(env, authRequest.resource),
    host: hostResource ? new URL(hostResource).host : undefined,
    asksAsMind: clientMind && mindScope ? { hostname: clientMind.hostname, for: mindScope } : null,
    here,
    headers: consent.headers,
  });
}

const mindScopeOf = (scope: readonly string[]) =>
  scope[0] === MELD_SCOPE ? "meld" : scope[0] === MIND_SIGN_IN_SCOPE ? "sign-in" : null;

export function promptOf(url: URL): { prompt: "login" | "select_account" | null; here: string } {
  const asked = (url.searchParams.get("prompt") || "").split(" ");
  const rest = new URL(url);
  rest.searchParams.delete("prompt");
  return {
    prompt: asked.includes("login")
      ? "login"
      : asked.includes("select_account")
        ? "select_account"
        : null,
    here: rest.pathname + rest.search,
  };
}

async function decide(env: Env, request: Request) {
  // the session's cookie approves a grant, so the form must come from this page
  if (request.headers.get("origin") !== issuerOf(env))
    return errorPage("Approve this from its own page.", 403);
  const form = await request.formData().catch(() => null);
  if (form?.has(CHOICE_FIELD)) return chosen(env, request, form);
  const handle = form?.get("handle");
  if (typeof handle !== "string") return errorPage("This form is incomplete. Start again.", 400);
  const session = await personSessionOf(env, request);
  if (!session) return errorPage("You are signed out. Go back to the app and start again.", 401);
  const helpers = oauthHelpers(env);
  if (form?.get("decision") !== "allow") {
    const denied = await helpers.denyConsent(request, handle);
    denied.headers.set("cache-control", "no-store");
    return new Response(null, { status: 302, headers: denied.headers });
  }
  const approved = await helpers.approveConsent(request, handle);
  // the resource is the one the consent was begun with, kept by the library: the form names none
  const hostResource = mindHostResourceOf(configOf(env), approved.request.resource);
  const refused = await grantRefusal(env, session, hostResource, "/");
  if (refused) return refused;
  // the session may be another than the one that the consent page was shown to
  if (hostResource && !(await hostTakes(env, hostResource, session)))
    return errorPage("This app does not take the way you signed in. Start again from the app.");
  const client = await helpers.lookupClient(approved.request.clientId);
  return approve(env, session, approved.request, client, approved.headers);
}

export type SignedIn = Pick<PersonSession, "userId" | "email" | "method"> & {
  name?: string;
  mind?: { id: string; hostname: string; userId: string };
  until?: number;
};

type ByInstaller = {
  userId: typeof INSTALLER_USER;
  email: "";
  installer: string;
  method?: undefined;
  name?: undefined;
  mind?: undefined;
  until?: undefined;
};

export async function installerApproves(
  env: Env,
  asked: string,
  installer: string,
): Promise<{ redirectTo: string } | { refused: string }> {
  const config = configOf(env);
  const url = URL.canParse(asked) ? new URL(asked) : null;
  if (!url || url.origin !== issuerOf(env) || url.pathname !== AUTHORIZE_ENDPOINT)
    return { refused: "`request` is this mind's own authorization endpoint with its query" };
  if (mindHostResourceOf(config, url.searchParams.get("resource")))
    return { refused: "a hostname's sign-in is a person's" };
  const helpers = oauthHelpers(env, null);
  let parsed: AuthRequest;
  try {
    parsed = await helpers.parseAuthRequest(new Request(url));
  } catch (error) {
    if (error instanceof AuthorizationError) return { refused: error.description };
    if (error instanceof CimdFetchError) return { refused: "the client's document did not answer" };
    throw error;
  }
  if (parsed.codeChallengeMethod !== "S256" || !parsed.codeChallenge)
    return { refused: "PKCE with S256 is required" };
  const scope = grantedScopes(parsed.scope, false);
  const mindScope = scope && mindScopeOf(scope);
  if (!scope || !mindScope)
    return { refused: "the installer approves a mind's scope alone: a meld, or a sign-in with this mind" };
  const clientMind = await mindOfClient(parsed.clientId);
  if (!clientMind || clientMind.mind === config.mindId)
    return { refused: "only another mind asks for this scope: the client id is the address of its own document" };
  const authRequest = { ...parsed, scope };
  const client = await helpers.lookupClient(authRequest.clientId);
  const { redirectTo } = await complete(
    env,
    { userId: INSTALLER_USER, email: "", installer },
    authRequest,
    null,
    client,
  );
  console.info({
    event: "auth.installer-approved",
    installer,
    for: mindScope,
    mind: clientMind.mind,
    hostname: clientMind.hostname,
  });
  return { redirectTo };
}

async function mindPersonAt(
  env: Env,
  hostResource: string,
  request: Request,
): Promise<SignedIn | null> {
  const app = await appOf(env, hostResource);
  if (!app?.signIn.includes("mind")) return null;
  const person = await mindSessionOf(env, request);
  if (!person || person.meld) return null;
  return {
    userId: person.userId,
    email: person.email,
    method: "mind",
    name: mindPersonName(person.mind.hostname),
    mind: person.mind,
    until: person.expiresAt,
  };
}

async function guestAt(env: Env, hostResource: string, request: Request): Promise<SignedIn | null> {
  const app = await appOf(env, hostResource);
  if (!app?.signIn.includes("guest")) return null;
  const guest = await guestOf(env, request);
  return guest && !guest.blocked
    ? { userId: guest.userId, email: guest.email, method: "guest", name: guest.name }
    : null;
}

async function freshAnswers(
  env: Env,
  request: Request,
  userId: string,
  host: string,
  here: string,
  boundOnly = false,
) {
  const fresh = await mindFreshOf(env, request);
  if (!fresh || fresh.user !== userId || fresh.app !== host) return false;
  // `boundOnly`: only a sign-in that was begun for this very request answers
  if (boundOnly && !fresh.request) return false;
  if (fresh.request && fresh.request !== (await requestHashOf(here))) return false;
  return once(env, `mind-fresh:${fresh.jti}`, fresh.exp * 1000);
}

export async function once(env: Env, mark: string, expires: number) {
  const [, inserted] = await env.DB.batch([
    env.DB.prepare(`delete from statements where expires <= ?1`).bind(Date.now()),
    env.DB.prepare(
      `insert into statements (hash, expires) values (?1, ?2) on conflict do nothing`,
    ).bind(mark, expires),
  ]);
  return Boolean(inserted?.meta.changes);
}

async function mindOffer(
  env: Env,
  request: Request,
  hostResource: string,
  here: string,
  person: string,
) {
  const mind = await mindPersonAt(env, hostResource, request);
  const { host } = new URL(hostResource);
  if (!mind?.mind || !(await freshAnswers(env, request, mind.userId, host, here))) return null;
  return {
    hostname: mind.mind.hostname,
    cookie: await mindChoiceCookie(
      env,
      { person, user: mind.userId, app: host, request: await requestHashOf(here) },
      AUTHORIZE_ENDPOINT,
    ),
  };
}

async function chosen(env: Env, request: Request, form: FormData) {
  const here = form.get("here");
  const as = form.get(CHOICE_FIELD);
  if (typeof here !== "string" || (as !== "mind" && as !== "person")) return choiceEnded();
  const issuer = issuerOf(env);
  const url = URL.parse(here, issuer);
  if (!url || url.origin !== issuer || url.pathname !== AUTHORIZE_ENDPOINT) return choiceEnded();
  const hash = await requestHashOf(here);
  const choice = await mindChoiceOf(env, request, hash);
  if (!choice) return choiceEnded();
  if (!(await once(env, `mind-choice:${choice.jti}`, choice.exp * 1000))) return choiceEnded(hash);
  const headers = new Headers(request.headers);
  headers.delete("content-type");
  headers.delete("content-length");
  const answer = await describe(env, new Request(url, { headers }), {
    as,
    person: choice.person,
    user: choice.user,
    app: choice.app,
  });
  console.info({ event: "auth.chooser-chose", as, host: choice.app, status: answer.status });
  const answered = new Headers(answer.headers);
  answered.append("set-cookie", clearMindChoiceCookie(hash, AUTHORIZE_ENDPOINT));
  answered.set("cache-control", "no-store");
  return new Response(answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers: answered,
  });
}

function choiceEnded(requestHash?: string) {
  const headers = new Headers({ "cache-control": "no-store" });
  if (requestHash)
    headers.set("set-cookie", clearMindChoiceCookie(requestHash, AUTHORIZE_ENDPOINT));
  return errorPage("This choice ended. Go back to the app and sign in again.", 403, headers, []);
}

async function hostTakes(env: Env, hostResource: string, session: SignedIn) {
  const app = await appOf(env, hostResource);
  return app && appTakes(app, session);
}

async function grantRefusal(
  env: Env,
  session: SignedIn,
  hostResource: string | null,
  here: string,
) {
  if (hostResource || (await isMemberSession(env, session))) return null;
  return notMemberPage({ mind: configOf(env).controlPlaneHostname, email: session.email, here });
}

type AskingClient = { clientName?: string; logoUri?: string } | null;

async function complete(
  env: Env,
  session: SignedIn | ByInstaller,
  authRequest: AuthRequest,
  hostResource: string | null,
  client?: AskingClient,
) {
  const clientName = client?.clientName;
  // a device's request: its code goes to this stack's own device callback
  const letIn =
    authRequest.redirectUri === `${issuerOf(env)}${DEVICE_CALLBACK_PATH}`
      ? (await deviceStore(env.OAUTH_KV).byKey(authRequest.state))?.letIn
      : undefined;
  // a mind's grant names the client mind, read again as the grant is made
  const mindScope = mindScopeOf(authRequest.scope);
  const clientMind = mindScope ? await mindOfClient(authRequest.clientId) : null;
  if (mindScope && !clientMind)
    throw new Error("the client of a mind's scope is a mind: its document did not answer now");
  const props: GrantProps = {
    ...(clientMind &&
      mindScope && {
        clientMind: { id: clientMind.mind, hostname: clientMind.hostname, for: mindScope },
      }),
    userId: session.userId,
    email: session.email,
    method: session.method,
    name: session.name,
    ...("installer" in session && { installer: session.installer }),
    // a meld is the client mind's, and does not end with the session of whoever got it
    ...(session.mind && { mind: session.mind, ...(!mindScope && { deadline: session.until }) }),
    // a rule to remove, with its unmarked case (./oauth.ts `GrantProps.standingByMethod`)
    standingByMethod: true,
    ...(letIn && {
      deadline: Date.now() + letIn.seconds * 1000,
      letIn: {
        reason: letIn.reason,
        clientName: clientName || authRequest.clientId,
        ...(letIn.signer && { signer: { actor: letIn.signer.actor, key: letIn.signer.key } }),
      },
    }),
  };
  const { redirectTo } = await oauthHelpers(env, hostResource).completeAuthorization({
    request: authRequest,
    userId: session.userId,
    // what /keys shows of this sign-in (./oauth.ts `signInsOf`)
    metadata: {
      clientName: clientName || authRequest.clientId,
      method: session.method,
      resource: authRequest.resource,
      logoUri: client?.logoUri,
      until: props.deadline,
    } satisfies SignInMetadata,
    scope: authRequest.scope,
    revokeExistingGrants: false,
    props,
  });
  return { redirectTo, grantId: grantIdOf(redirectTo), props };
}

export async function hostSignInCode(
  env: Env,
  session: SignedIn,
  hostResource: string,
  challenge: string,
) {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: await hostClientOf(env, new URL(hostResource).host),
    redirect_uri: hostCallbackOf(hostResource),
    resource: hostResource,
    scope: "identity",
    state: "host-code",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const authRequest = await oauthHelpers(env, hostResource).parseAuthRequest(
    new Request(`${issuerOf(env)}${AUTHORIZE_ENDPOINT}?${query}`),
  );
  const { redirectTo } = await complete(
    env,
    session,
    { ...authRequest, scope: ["identity"] },
    hostResource,
  );
  return {
    clientId: authRequest.clientId,
    code: new URL(redirectTo).searchParams.get("code") || "",
  };
}

async function approve(
  env: Env,
  session: PersonSession,
  authRequest: AuthRequest,
  client: AskingClient,
  headers: Headers,
) {
  const clientName = client?.clientName;
  const hostResource = mindHostResourceOf(configOf(env), authRequest.resource);
  const { redirectTo, grantId, props } = await complete(
    env,
    session,
    authRequest,
    hostResource,
    client,
  );
  const facts = new AccountFacts();
  facts.add(session.userId, {
    type: "events.iterate.com/account/consent-approved",
    payload: {
      clientId: authRequest.clientId,
      clientName: clientName || authRequest.clientId,
      minds: null,
      scopes: authRequest.scope,
    },
    idempotencyKey: `account/consent-approved/${grantId}`,
  });
  if (props.letIn && props.deadline)
    facts.add(session.userId, {
      type: "events.iterate.com/account/let-in-approved",
      payload: {
        grantId,
        clientId: authRequest.clientId,
        clientName: props.letIn.clientName,
        reason: props.letIn.reason,
        until: props.deadline,
        signer: props.letIn.signer,
      },
      idempotencyKey: `account/let-in-approved/${grantId}`,
    });
  headers.set("location", redirectTo);
  headers.set("cache-control", "no-store");
  return facts.on(new Response(null, { status: 302, headers }));
}

function resourceInWords(env: Env, resource: string | undefined) {
  const config = configOf(env);
  if (resource === mindProvideConnectResourceOf(config.controlPlaneHostname))
    return "the right to hand in the mind, as the computer that runs it: it receives every request and all mail";
  return resource === mindMcpUrlOf(config.controlPlaneHostname) ? "its MCP server" : "its API";
}

// The library's codes are `<userId>:<grantId>:<secret>`.
function grantIdOf(redirectTo: string) {
  const grantId = new URL(redirectTo).searchParams.get("code")?.split(":")[1];
  if (!grantId) throw new Error("The authorization code names no grant.");
  return grantId;
}
