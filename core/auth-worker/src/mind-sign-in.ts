import { displayNameOf } from "iterate/principal";
import {
  envelopeOf,
  isMindControlPlaneHostname,
  isMindId,
  statementHashOf,
  statementOf,
  verifySignature,
} from "iterate/signed";
import {
  MELD_SCOPE,
  MIND_MEMBER_PATH,
  MIND_SIGN_IN_CALLBACK_PATH,
  MIND_SIGN_IN_SCOPE,
  mindAt,
  mindClientIdOf,
} from "iterate/simple-identity";
import { mindApiUrlOf } from "iterate/mind-api";
import { z } from "zod";
import { AccountFacts } from "./account-facts.ts";
import { type AskingApp, appOf, askingAppOf } from "./asking-app.ts";
import {
  clearGuestCookie,
  clearMindFormCookie,
  MIND_FORM_PATH,
  MIND_KEY_PREFIX,
  mindFormCookie,
  mindFormOf,
  mindFreshCookie,
  mindSessionCookie,
  requestHashOf,
} from "./cookies.ts";
import { admitted, TOO_MANY } from "./device/limits.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import { honouredNext } from "./key-rules.ts";
import { mindSignerOf } from "./minds.ts";
import { AUTHORIZE_ENDPOINT, mindHostResourceOf } from "./oauth.ts";
import { appSignIn, errorPage, page, text } from "./pages.ts";
import { stackKeyOf } from "./stack-key.ts";
import { userOf } from "./users.ts";
import { noStoreJson, seeOther } from "./util.ts";

export const MIND_RETURN_PATH = `${MIND_FORM_PATH}/return`;
export const MIND_APP_PATH = `${MIND_FORM_PATH}/app`;
export const APP_NAME_MAX = 64;
export const VOUCH_PATH = "/sign-in/vouch";
export const SIGN_IN_VOUCHED_TYPE = "events.iterate.com/account/sign-in-vouched";
const VOUCH_LIFETIME_MS = 60_000;
const CLOCK_SKEW_MS = 30_000;
const PROBE_MS = 5_000;
const RETURN_MAX_BYTES = 32 * 1024;

export const NO_MIND = "No mind answers at that address. Check it, and try again.";
export const OLDER_RELEASE =
  "That mind runs an older release of iterate, which cannot sign you in here yet. Its owner can deploy the latest release.";
const THIS_MIND = "That is this mind. Type the address of your own mind.";

const VouchedPayload = z.strictObject({
  state: z.string().min(1),
  nonce: z.string().min(1),
  user: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  member: z.literal(true),
  to: z.string().min(1),
});

export async function mindSignInResponse(env: Env, request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname === MIND_RETURN_PATH)
    return request.method === "POST"
      ? returned(env, request)
      : new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  if (url.pathname === MIND_SIGN_IN_CALLBACK_PATH)
    return request.method === "GET"
      ? answered(env, request)
      : new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (url.pathname === MIND_APP_PATH)
    return request.method === "GET"
      ? appNamed(env, url.searchParams.get("host") || "")
      : new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (url.pathname !== MIND_FORM_PATH) return null;
  if (request.method === "GET" || request.method === "HEAD") {
    const sign = await signInFor(env, url.searchParams.get("next"));
    if (!sign) return new Response("Not found", { status: 404 });
    if (!sign.app) return start(env, request, sign, sign.mind);
    const typed = url.searchParams.get("mind");
    if (!typed) return formPage(sign);
    if (fromOwnSite(request)) return start(env, request, sign, typed);
    const letIn = await letInAt(env, hostnameOf(typed));
    return letIn ? start(env, request, sign, typed, letIn) : formPage(sign, { typed });
  }
  if (request.method !== "POST")
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  if (request.headers.get("origin") !== issuerOf(env))
    return errorPage("Send this from its own page.", 403);
  const form = await request.formData().catch(() => null);
  const sign = await signInFor(env, String(form?.get("next") || ""));
  if (!sign) return new Response("Not found", { status: 404 });
  return start(env, request, sign, sign.mind || String(form?.get("mind") || ""));
}

const fromOwnSite = (request: Request) =>
  ["same-origin", "same-site"].includes(request.headers.get("sec-fetch-site") || "");

async function letInAt(env: Env, hostname: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `select mind from mind_melds where domain = ?1 and mind is not null and append != '[]'`,
  )
    .bind(hostname)
    .first<{ mind: string }>();
  return row?.mind || null;
}

const hostnameOf = (typed: string) =>
  typed
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, "")
    .replace(/\/$/, "");

export const mindSignInHref = (next: string, hostname: string) =>
  `${MIND_FORM_PATH}?${new URLSearchParams({ next, mind: hostname })}`;

type SignIn = { next: string; app: AskingApp; mind?: undefined } | Meld;
type Meld = { next: string; app: null; mind: string };

async function signInFor(env: Env, asked: string | null): Promise<SignIn | null> {
  const config = configOf(env);
  const next = honouredNext(asked, config);
  if (!next) return null;
  const url = new URL(next);
  // another mind's request for a meld: its client id is that mind's own address
  if (
    url.origin === issuerOf(env) &&
    url.pathname === AUTHORIZE_ENDPOINT &&
    url.searchParams.get("scope") === MELD_SCOPE
  ) {
    const mind = URL.parse(url.searchParams.get("client_id") || "")?.hostname;
    return mind ? { next, app: null, mind } : null;
  }
  const app =
    url.origin === issuerOf(env)
      ? await askingAppOf(env, next)
      : mindHostResourceOf(config, url.origin)
        ? await appOf(env, url.origin)
        : null;
  return app?.signIn.includes("mind") ? { next, app } : null;
}

async function start(
  env: Env,
  request: Request,
  sign: SignIn,
  typed: string,
  only?: string,
): Promise<Response> {
  const hostname = hostnameOf(typed);
  const again = (error: string, status = 400) =>
    sign.app
      ? formPage(sign, { error, typed, status })
      : errorPage(error, status, new Headers({ "cache-control": "no-store" }), []);
  if (!isMindControlPlaneHostname(hostname))
    return again("Type your mind's address, such as iterate.example.com.");
  const own = configOf(env);
  if (hostname === own.controlPlaneHostname) return again(THIS_MIND);
  if (!(await admitted(env, "mind", request))) return again(TOO_MANY, 429);
  const found = await mindAt(hostname);
  if ("refused" in found) {
    console.info({ event: "auth.mind-sign-in-refused", reason: "no-mind" });
    return again(NO_MIND);
  }
  if (found.mind === own.mindId) return again(THIS_MIND);
  if (only && found.mind !== only && sign.app) return formPage(sign, { typed });
  const waits = { next: sign.next, hostname, mind: found.mind };
  // THE OAUTH WAY: for a mind with no signed log, which signs no statement, and for a meld
  if (found.simple || !sign.app) {
    const state = randomToken();
    const verifier = randomToken() + randomToken();
    const at = new URL(`https://${hostname}${AUTHORIZE_ENDPOINT}`);
    at.search = new URLSearchParams({
      response_type: "code",
      client_id: mindClientIdOf(own),
      redirect_uri: `${issuerOf(env)}${MIND_SIGN_IN_CALLBACK_PATH}`,
      scope: MIND_SIGN_IN_SCOPE,
      resource: mindApiUrlOf(hostname),
      state,
      code_challenge: await challengeOf(verifier),
      code_challenge_method: "S256",
    }).toString();
    return seeOther(
      at.href,
      new Headers({
        "set-cookie": await mindFormCookie(env, {
          ...waits,
          ...(sign.app && { app: sign.app.host }),
          state,
          verifier,
        }),
      }),
    );
  }
  if (!(await vouchesHere(hostname))) {
    console.info({ event: "auth.mind-sign-in-refused", reason: "older-release" });
    return again(OLDER_RELEASE);
  }
  const state = randomToken();
  const nonce = randomToken();
  const at = new URL(`https://${hostname}${VOUCH_PATH}`);
  at.search = new URLSearchParams({
    for: own.controlPlaneHostname,
    app: sign.app.host,
    state,
    nonce,
  }).toString();
  return seeOther(
    at.href,
    new Headers({
      "set-cookie": await mindFormCookie(env, { ...waits, app: sign.app.host, state, nonce }),
    }),
  );
}

async function appNamed(env: Env, host: string): Promise<Response> {
  const origin = URL.parse(`https://${host}`)?.origin;
  const resource =
    origin && origin === `https://${host}` ? mindHostResourceOf(configOf(env), origin) : null;
  const app = resource ? await appOf(env, resource) : null;
  if (!app?.signIn.includes("mind"))
    return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  return noStoreJson({ host: app.host, name: app.name.slice(0, APP_NAME_MAX) });
}

async function vouchesHere(hostname: string): Promise<boolean> {
  const answer = await fetch(`https://${hostname}${VOUCH_PATH}`, {
    method: "HEAD",
    redirect: "manual",
    signal: AbortSignal.timeout(PROBE_MS),
  }).catch(() => null);
  return Boolean(answer?.ok);
}

async function returned(env: Env, request: Request): Promise<Response> {
  const refused = (reason: string) => {
    console.info({ event: "auth.mind-sign-in-refused", reason });
    return errorPage(
      "Your mind's answer does not sign you in here. Start again from the app.",
      403,
      new Headers({ "cache-control": "no-store" }),
      [],
    );
  };
  if (Number(request.headers.get("content-length")) > RETURN_MAX_BYTES)
    return refused("the answer is too long");
  const form = await mindFormOf(env, request);
  if (!form?.nonce) return refused("no sign-in waits in this browser");
  const sent = await request.formData().catch(() => null);
  const vouched = await vouchedIn(env, String(sent?.get("envelope") || ""), {
    ...form,
    nonce: form.nonce,
  });
  if ("refused" in vouched) return refused(vouched.refused);
  return signedIn(env, form, vouched.user);
}

const TokenAnswer = z.object({ access_token: z.string().min(1) });
const MemberAnswer = z.object({
  mind: z.string().regex(/^[0-9a-f]{64}$/),
  // as `VouchedPayload.user`: a plain token, never an address
  user: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  member: z.literal(true),
});

async function answered(env: Env, request: Request): Promise<Response> {
  const refused = (reason: string) => {
    console.info({ event: "auth.mind-sign-in-refused", reason });
    return errorPage(
      "Your mind's answer does not sign you in here. Start again.",
      403,
      new Headers({ "cache-control": "no-store" }),
      [],
    );
  };
  const url = new URL(request.url);
  const form = await mindFormOf(env, request);
  if (!form?.verifier) return refused("no sign-in waits in this browser");
  if (url.searchParams.get("state") !== form.state) return refused("for another browser");
  const code = url.searchParams.get("code");
  if (!code) return refused(`the mind answered ${url.searchParams.get("error") || "no code"}`);
  const there = `https://${form.hostname}`;
  const json = async (asked: Promise<Response>) => {
    const answer = await asked.catch(() => null);
    return answer?.ok ? await answer.json().catch(() => null) : null;
  };
  const token = TokenAnswer.safeParse(
    await json(
      fetch(`${there}/oauth2/token`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_MS),
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: `${issuerOf(env)}${MIND_SIGN_IN_CALLBACK_PATH}`,
          client_id: mindClientIdOf(configOf(env)),
          code_verifier: form.verifier,
          resource: mindApiUrlOf(form.hostname),
        }),
      }),
    ),
  );
  if (!token.success) return refused("the code was not exchanged");
  const member = MemberAnswer.safeParse(
    await json(
      fetch(`${there}${MIND_MEMBER_PATH}`, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_MS),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token.data.access_token }),
      }),
    ),
  );
  if (!member.success) return refused("the mind named no member");
  if (member.data.mind !== form.mind) return refused("from another mind than the one asked");
  return signedIn(env, form, member.data.user);
}

async function signedIn(
  env: Env,
  form: { next: string; app?: string; hostname: string; mind: string },
  userThere: string,
): Promise<Response> {
  const mind = { id: form.mind, hostname: form.hostname, userId: userThere };
  const user = await userOf(env.DB, `${MIND_KEY_PREFIX}${mind.id}:${mind.userId}`);
  console.info({ event: "auth.signed-in", method: "mind", userId: user.id, mind: mind.id });
  const facts = new AccountFacts();
  facts.add(user.id, {
    type: "events.iterate.com/account/signed-in",
    payload: { method: "mind", mind: mind.id, hostname: mind.hostname, at: Date.now() },
  });
  const headers = new Headers({ location: form.next, "cache-control": "no-store" });
  headers.append(
    "set-cookie",
    await mindSessionCookie(env, { id: user.id, key: user.email, mind, meld: !form.app }),
  );
  headers.append("set-cookie", clearMindFormCookie);
  // one way at a time: authorize reads a guest's cookie before this one
  headers.append("set-cookie", clearGuestCookie);
  if (form.app)
    headers.append(
      "set-cookie",
      await mindFreshCookie(env, {
        user: user.id,
        app: form.app,
        request: await requestBegunFor(env, form.next),
      }),
    );
  return facts.on(new Response(null, { status: 303, headers }));
}

async function requestBegunFor(env: Env, next: string) {
  const url = new URL(next);
  if (url.origin !== issuerOf(env) || url.pathname !== AUTHORIZE_ENDPOINT) return null;
  url.searchParams.delete("prompt");
  return requestHashOf(url.pathname + url.search);
}

async function vouchedIn(
  env: Env,
  sent: string,
  form: { hostname: string; mind: string; state: string; nonce: string },
): Promise<{ user: string } | { refused: string }> {
  const envelope = envelopeOf(parsedJson(sent));
  if (!envelope) return { refused: "no signed statement" };
  const fields = statementOf(envelope.statement);
  if ("refused" in fields) return fields;
  const own = configOf(env);
  if (fields.type !== SIGN_IN_VOUCHED_TYPE) return { refused: "another type" };
  if (envelope.signature.format !== "ML-DSA-65") return { refused: "not a mind's working key" };
  if (fields.mind !== own.mindId) return { refused: "for another mind" };
  if (!isMindId(form.mind) || fields.from !== form.mind || fields.fromHost !== form.hostname)
    return { refused: "from another mind than the one asked" };
  if (fields.path !== "/") return { refused: 'a vouch has the path "/"' };
  const payload = VouchedPayload.safeParse(fields.payload);
  if (!payload.success) return { refused: "the payload is no vouch" };
  if (payload.data.state !== form.state || payload.data.nonce !== form.nonce)
    return { refused: "for another browser" };
  if (payload.data.to !== issuerOf(env)) return { refused: "sent to another place" };
  const now = Date.now();
  if (fields.expires <= now) return { refused: "expired" };
  if (
    fields.at >= fields.expires ||
    fields.at > now + CLOCK_SKEW_MS ||
    fields.expires - fields.at > VOUCH_LIFETIME_MS
  )
    return { refused: "a vouch lives 60 seconds at most" };
  if (envelope.signature.key === (await stackKeyOf(env)).key)
    return { refused: "signed with this mind's own key" };
  const signer = await mindSignerOf(env, envelope);
  if (!signer) return { refused: "names no mind as from" };
  if ("refused" in signer) return signer;
  if (signer.mind !== form.mind) return { refused: "signed by another mind" };
  if (signer.key.format !== envelope.signature.format) return { refused: "another key format" };
  const issuer = issuerOf(env);
  const verified = await verifySignature(envelope, signer.key.publicKey, {
    origin: issuer,
    rpId: new URL(issuer).hostname,
  });
  if ("refused" in verified) return verified;
  if (Date.now() >= fields.expires) return { refused: "expired" };
  // once: a repeat cannot insert
  const [, inserted] = await env.DB.batch([
    env.DB.prepare(`delete from statements where expires <= ?1`).bind(Date.now()),
    env.DB.prepare(
      `insert into statements (hash, expires) values (?1, ?2) on conflict do nothing`,
    ).bind(await statementHashOf(envelope.statement), fields.expires),
  ]);
  if (!inserted?.meta.changes) return { refused: "seen before" };
  return { user: payload.data.user };
}

const parsedJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const randomToken = () => crypto.randomUUID().replaceAll("-", "");

async function challengeOf(verifier: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function formPage(
  { next, app }: { next: string; app: AskingApp },
  { error, typed = "", status = 200 }: { error?: string; typed?: string; status?: number } = {},
) {
  const asking = appSignIn(app);
  return page({
    title: asking.title,
    mark: asking.mark,
    centered: true,
    imageOrigin: asking.imageOrigin,
    status: error ? status : 200,
    body: `${asking.heading}
      <p class="muted center">Sign in as a member of your own mind. Your mind asks you to confirm, and sends no email address.</p>
      ${error ? `<p class="center" role="alert"><strong>${text(error)}</strong></p>` : ""}
      ${typed && !error ? `<p class="center">The link that brought you here names the mind below. Continue only if it is your own mind.</p>` : ""}
      <form method="post" action="${MIND_FORM_PATH}" class="stack">
        <input type="hidden" name="next" value="${text(next)}">
        <label>Your mind's address <input type="text" name="mind" value="${text(typed)}" placeholder="iterate.example.com" autocomplete="url" autocapitalize="none" spellcheck="false" autofocus required></label>
        <button type="submit">Continue</button>
      </form>${asking.about}`,
  });
}

export const mindPersonName = (hostname: string) => displayNameOf(hostname);
