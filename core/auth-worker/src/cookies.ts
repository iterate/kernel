import { waitUntil } from "cloudflare:workers";
import { cookieValueOf } from "iterate/lib";
import { MEMBER_HINT_COOKIE, type SignInMethod } from "iterate/principal";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { AccountFacts } from "./account-facts.ts";
import { isBlocked } from "./blocked.ts";
import { zoneOf } from "iterate/mind-config";
import { DEV_MIND_ALLOWED } from "./dev-mind.ts";
import { configOf, type Env, issuerOf } from "./env.ts";

const SESSION_COOKIE = "__Host-iterate-auth-session";
const EMAIL_SESSION_COOKIE = "__Host-iterate-auth-email-session";
const SESSION_SECONDS = 30 * 24 * 3600;
const AUDIENCE = "session";
const EMAIL_AUDIENCE = "email-session";
const KINDS = {
  session: { name: SESSION_COOKIE, audience: AUDIENCE },
  email: { name: EMAIL_SESSION_COOKIE, audience: EMAIL_AUDIENCE },
};
type Kind = keyof typeof KINDS;
const SEEN_EVERY_MS = 10 * 60_000;
const KEPT_MS = 30 * 24 * 3600_000;

export type Reach = "all" | Exclude<SignInMethod, "passkey">;

export const reachOf = (session: PersonSession): Reach =>
  session.method === "passkey" ? "all" : session.method;

const within = (reach: Reach, column: string) =>
  reach === "all" ? "" : `and ${column} = '${reach}'`;

export type Session = { id: string; userId: string; email: string };

export type PersonSession = Session & {
  method: SignInMethod;
  expiresAt: number;
};

export async function sessionCookie(
  env: Env,
  request: Request,
  user: { id: string; email: string },
  key: string | null,
): Promise<{ setCookie: string; hint: string; session: string }> {
  const session = newSessionId();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `delete from browser_sessions
       where user_id = ?1 and coalesce(ended_at, expires_at) < ?2`,
    ).bind(user.id, now - KEPT_MS),
    env.DB.prepare(
      `insert into browser_sessions
         (id, user_id, method, key_id, user_agent, created_at, last_seen_at, expires_at)
       values (?1, ?2, 'passkey', ?3, ?4, ?5, ?5, ?6)`,
    ).bind(session, user.id, key, userAgentOf(request), now, now + SESSION_SECONDS * 1000),
  ]);
  return {
    setCookie: await cookieOf(env, user, session, SESSION_SECONDS),
    hint: memberHintCookie(env),
    session,
  };
}

const memberHintCookieOf = (env: Env, value: string, maxAgeSeconds: number) => {
  const config = configOf(env);
  const domain = zoneOf(config, config.controlPlaneHostname) || config.controlPlaneHostname;
  return `${MEMBER_HINT_COOKIE}=${value}; Domain=${domain}; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
};

export const memberHintCookie = (env: Env) => memberHintCookieOf(env, "1", SESSION_SECONDS);
export const clearMemberHintCookie = (env: Env) => memberHintCookieOf(env, "", 0);

export async function emailSessionCookie(
  env: Env,
  request: Request,
  user: { id: string; email: string },
): Promise<{ setCookie: string; session: string }> {
  const session = newSessionId();
  const now = Date.now();
  await env.DB.prepare(
    `insert into browser_sessions
       (id, user_id, method, key_id, user_agent, created_at, last_seen_at, expires_at)
     values (?1, ?2, 'email', null, ?3, ?4, ?4, ?5)`,
  )
    .bind(session, user.id, userAgentOf(request), now, now + SESSION_SECONDS * 1000)
    .run();
  return { setCookie: await cookieOf(env, user, session, SESSION_SECONDS, "email"), session };
}

export const sessionsOverRemoved = (env: Env, now: number) =>
  env.DB.prepare(
    "delete from browser_sessions where method != 'passkey' and coalesce(ended_at, expires_at) <= ?1",
  ).bind(now);

export const newSessionId = () => `session_${crypto.randomUUID().replaceAll("-", "")}`;

export const userAgentOf = (request: Request) =>
  (request.headers.get("user-agent") || "").slice(0, 300);

export async function cookieOf(
  env: Env,
  user: { id: string; email: string },
  session: string,
  seconds: number,
  kind: Kind = "session",
) {
  const token = await new SignJWT({ email: user.email, session })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuerOf(env))
    .setAudience(KINDS[kind].audience)
    .setSubject(user.id)
    .setIssuedAt()
    .setExpirationTime(`${seconds}s`)
    .sign(keyOf(env));
  return cookie(KINDS[kind].name, token, seconds);
}

export async function cookieClaimsOf(
  env: Env,
  request: Request,
  kind: Kind = "session",
): Promise<{ session: string; userId: string; email: string } | null> {
  const token = cookieValueOf(request.headers.get("cookie"), KINDS[kind].name);
  if (!token) return null;
  // every bad cookie is no cookie: why it failed is never said
  const claims = await jwtVerify(token, keyOf(env), {
    issuer: issuerOf(env),
    audience: KINDS[kind].audience,
    algorithms: ["HS256"],
  }).then(
    ({ payload }) => payload,
    () => null,
  );
  const email = z.string().safeParse(claims?.email);
  const session = z.string().min(1).safeParse(claims?.session);
  if (!claims?.sub || !email.success || !session.success) return null;
  return { session: session.data, userId: claims.sub, email: email.data };
}

export async function personSessionOf(env: Env, request: Request): Promise<PersonSession | null> {
  return (
    (await personSessionOfKind(env, request, "session")) ||
    (await personSessionOfKind(env, request, "email"))
  );
}

async function personSessionOfKind(
  env: Env,
  request: Request,
  kind: Kind,
): Promise<PersonSession | null> {
  const claims = await cookieClaimsOf(env, request, kind);
  return claims && liveSessionOf(env, claims, kind);
}

async function liveSessionOf(
  env: Env,
  claims: { session: string; userId: string; email: string },
  kind: Kind,
): Promise<PersonSession | null> {
  const now = Date.now();
  const row = await env.DB.prepare(
    `select s.method, s.last_seen_at, s.expires_at from browser_sessions s
     where s.id = ?1 and s.user_id = ?2 and s.ended_at is null and s.expires_at > ?3
       and s.method = ?4 and ${livePersonSession(env)}`,
  )
    .bind(claims.session, claims.userId, now, kind === "email" ? "email" : "passkey")
    .first<{ method: SignInMethod; last_seen_at: number; expires_at: number }>();
  if (!row) return null;
  if (row.last_seen_at < now - SEEN_EVERY_MS) waitUntil(seen(env, claims.session, now));
  return {
    id: claims.session,
    userId: claims.userId,
    email: claims.email,
    method: row.method,
    expiresAt: row.expires_at,
  };
}

export const passkeySessionById = (
  env: Env,
  named: { session: string; userId: string; email: string },
) => liveSessionOf(env, named, "session");

const livePersonSession = (env: Env) => `(s.method = 'email' or (s.method = 'passkey' and (exists
         (select 1 from keys k
           where k.id = s.key_id and k.user_id = s.user_id and k.revoked_at is null
             and k.outsider = 0)${keylessSession(env)})))`;
const keylessSession = (env: Env) =>
  configOf(env).devMind ? ` or (s.key_id is null and ${DEV_MIND_ALLOWED})` : "";

export async function sessionOf(env: Env, request: Request): Promise<Session | null> {
  const session = await personSessionOf(env, request);
  return session?.method === "passkey" ? session : null;
}

async function seen(env: Env, session: string, now: number) {
  await env.DB.prepare(
    "update browser_sessions set last_seen_at = ?2 where id = ?1 and last_seen_at < ?3",
  )
    .bind(session, now, now - SEEN_EVERY_MS)
    .run()
    .catch((error: unknown) =>
      console.warn({ event: "auth.session-seen-failed", message: String(error) }),
    );
}

export type SessionsEnded = { session: string } | { allBut: string } | "all";

export async function endThisSession(env: Env, request: Request, facts: AccountFacts) {
  try {
    for (const kind of ["session", "email"] as const) {
      const claims = await cookieClaimsOf(env, request, kind);
      if (claims) await endSessions(env, claims.userId, "all", { session: claims.session }, facts);
    }
  } catch (error) {
    console.warn({ event: "auth.session-end-failed", message: String(error) });
  }
}

export async function endSessions(
  env: Env,
  userId: string,
  reach: Reach,
  which: SessionsEnded,
  facts: AccountFacts,
): Promise<string[]> {
  const now = Date.now();
  const [condition, bound] =
    which === "all"
      ? ["", []]
      : "session" in which
        ? ["and id = ?3", [which.session]]
        : ["and id != ?3", [which.allBut]];
  const { results } = await env.DB.prepare(
    `update browser_sessions set ended_at = ?2
     where user_id = ?1 and ended_at is null and expires_at > ?2 ${condition}
       ${within(reach, "method")}
     returning id`,
  )
    .bind(userId, now, ...bound)
    .all<{ id: string }>();
  for (const { id } of results)
    facts.add(userId, {
      type: "events.iterate.com/account/session-ended",
      payload: { session: id, at: now },
      idempotencyKey: `account/session-ended/${id}`,
    });
  return results.map(({ id }) => id);
}

export type SessionRow = {
  id: string;
  method: SignInMethod;
  byAccess: 0 | 1;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
};

export async function liveSessionsOf(
  env: Env,
  userId: string,
  reach: Reach,
): Promise<SessionRow[]> {
  const { results } = await env.DB.prepare(
    `select s.id, s.method, s.key_id is null and s.method = 'passkey' as byAccess,
            s.user_agent as userAgent, s.created_at as createdAt, s.last_seen_at as lastSeenAt
     from browser_sessions s
     where s.user_id = ?1 and s.ended_at is null and s.expires_at > ?2
       and ${livePersonSession(env)}
       ${within(reach, "s.method")}
     order by s.created_at desc`,
  )
    .bind(userId, Date.now())
    .all<SessionRow>();
  return results;
}

export const clearSessionCookies = (env: Env) => [
  cookie(SESSION_COOKIE, "", 0),
  cookie(EMAIL_SESSION_COOKIE, "", 0),
  clearMemberHintCookie(env),
];

const GUEST_COOKIE = "__Host-iterate-auth-guest-session";
const GUEST_SECONDS = 30 * 24 * 3600;
const GUEST_FORM_COOKIE = "__Host-iterate-auth-guest-form";
const GUEST_FORM_SECONDS = 10 * 60;

export const GUEST_KEY_PREFIX = "guest:";

export async function guestCookie(env: Env, guest: { id: string; key: string; name: string }) {
  const token = await signed(env, "guest-session", { key: guest.key, name: guest.name })
    .setSubject(guest.id)
    .setExpirationTime(`${GUEST_SECONDS}s`)
    .sign(keyOf(env));
  return cookie(GUEST_COOKIE, token, GUEST_SECONDS);
}

export async function guestOf(
  env: Env,
  request: Request,
): Promise<{ userId: string; email: string; name: string; blocked: boolean } | null> {
  const claims = await claimsOf(env, request, GUEST_COOKIE, "guest-session");
  const key = z.string().startsWith(GUEST_KEY_PREFIX).safeParse(claims?.key);
  const name = z.string().min(1).safeParse(claims?.name);
  if (!claims?.sub || !key.success || !name.success) return null;
  return {
    userId: claims.sub,
    email: key.data,
    name: name.data,
    blocked: await isBlocked(env, key.data),
  };
}

export async function guestFormCookie(env: Env, form: { next: string; state: string }) {
  const token = await signed(env, "guest-form", form)
    .setExpirationTime(`${GUEST_FORM_SECONDS}s`)
    .sign(keyOf(env));
  return cookie(GUEST_FORM_COOKIE, token, GUEST_FORM_SECONDS);
}

export async function guestFormOf(env: Env, request: Request) {
  const form = z
    .object({ next: z.string(), state: z.string().min(1) })
    .safeParse(await claimsOf(env, request, GUEST_FORM_COOKIE, "guest-form"));
  if (!form.success) return null;
  return form.data;
}

export const clearGuestFormCookie = cookie(GUEST_FORM_COOKIE, "", 0);
export const clearGuestCookie = cookie(GUEST_COOKIE, "", 0);

const MIND_COOKIE = "__Host-iterate-auth-mind-session";
const MIND_SESSION_SECONDS = 24 * 3600;
const MIND_FORM_COOKIE = "__Secure-iterate-auth-mind-form";
const MIND_FORM_SECONDS = 10 * 60;
export const MIND_FORM_PATH = "/sign-in/mind";

export const MIND_KEY_PREFIX = "mind:";

export type Vouched = { id: string; hostname: string; userId: string };

export async function mindSessionCookie(
  env: Env,
  person: { id: string; key: string; mind: Vouched; meld?: boolean },
) {
  const { mind } = person;
  const token = await signed(env, "mind-session", {
    key: person.key,
    mind: mind.id,
    hostname: mind.hostname,
    user: mind.userId,
    ...(person.meld && { meld: "1" }),
  })
    .setSubject(person.id)
    .setExpirationTime(`${MIND_SESSION_SECONDS}s`)
    .sign(keyOf(env));
  return cookie(MIND_COOKIE, token, MIND_SESSION_SECONDS);
}

export async function mindSessionOf(
  env: Env,
  request: Request,
): Promise<{
  userId: string;
  email: string;
  mind: Vouched;
  expiresAt: number;
  meld: boolean;
} | null> {
  const claims = await claimsOf(env, request, MIND_COOKIE, "mind-session");
  const parsed = z
    .object({
      sub: z.string().startsWith("user_"),
      key: z.string().startsWith(MIND_KEY_PREFIX),
      mind: z.string().min(1),
      hostname: z.string().min(1),
      user: z.string().min(1),
      meld: z.literal("1").optional(),
      exp: z.number(),
    })
    .safeParse(claims);
  if (!parsed.success) return null;
  const { sub, key, mind, hostname, user, meld, exp } = parsed.data;
  return {
    userId: sub,
    email: key,
    mind: { id: mind, hostname, userId: user },
    expiresAt: exp * 1000,
    meld: Boolean(meld),
  };
}

export type MindForm = {
  next: string;
  app?: string;
  hostname: string;
  mind: string;
  state: string;
  nonce?: string;
  verifier?: string;
};

export async function mindFormCookie(env: Env, form: MindForm) {
  const token = await signed(env, "mind-form", form)
    .setExpirationTime(`${MIND_FORM_SECONDS}s`)
    .sign(keyOf(env));
  return mindFormCookieOf(token, MIND_FORM_SECONDS);
}

export async function mindFormOf(env: Env, request: Request): Promise<MindForm | null> {
  const form = z
    .object({
      next: z.string().min(1),
      app: z.string().min(1).optional(),
      hostname: z.string().min(1),
      mind: z.string().min(1),
      state: z.string().min(1),
      nonce: z.string().min(1).optional(),
      verifier: z.string().min(1).optional(),
    })
    .safeParse(await claimsOf(env, request, MIND_FORM_COOKIE, "mind-form"));
  if (!form.success) return null;
  return form.data;
}

const mindFormCookieOf = (value: string, maxAgeSeconds: number) =>
  `${MIND_FORM_COOKIE}=${value}; HttpOnly; Secure; SameSite=None; Path=${MIND_FORM_PATH}; Max-Age=${maxAgeSeconds}`;

export const clearMindFormCookie = mindFormCookieOf("", 0);

const VOUCH_INTENT_COOKIE = "__Host-iterate-auth-vouch-intent";
const VOUCH_INTENT_SECONDS = 120;

export async function vouchIntentCookie(env: Env, intent: { app: string; user: string }) {
  const token = await signed(env, "vouch-intent", intent)
    .setExpirationTime(`${VOUCH_INTENT_SECONDS}s`)
    .sign(keyOf(env));
  return cookie(VOUCH_INTENT_COOKIE, token, VOUCH_INTENT_SECONDS);
}

export async function vouchIntentOf(env: Env, request: Request) {
  const intent = z
    .object({ app: z.string().min(1), user: z.string().min(1) })
    .safeParse(await claimsOf(env, request, VOUCH_INTENT_COOKIE, "vouch-intent"));
  if (!intent.success) return null;
  return intent.data;
}

export const clearVouchIntentCookie = cookie(VOUCH_INTENT_COOKIE, "", 0);
export const clearMindCookie = cookie(MIND_COOKIE, "", 0);

export const MIND_FRESH_COOKIE = "__Host-iterate-auth-mind-fresh";
const MIND_FRESH_SECONDS = 30;

export async function mindFreshCookie(
  env: Env,
  fresh: { user: string; app: string; request: string | null },
) {
  const claims: Record<string, string> = { user: fresh.user, app: fresh.app };
  if (fresh.request) claims.request = fresh.request;
  const token = await signed(env, "mind-fresh", claims)
    .setJti(crypto.randomUUID())
    .setExpirationTime(`${MIND_FRESH_SECONDS}s`)
    .sign(keyOf(env));
  return cookie(MIND_FRESH_COOKIE, token, MIND_FRESH_SECONDS);
}

export async function mindFreshOf(env: Env, request: Request) {
  const fresh = z
    .object({
      user: z.string().min(1),
      app: z.string().min(1),
      request: z.string().min(1).optional(),
      jti: z.string().min(1),
      exp: z.number(),
    })
    .safeParse(await claimsOf(env, request, MIND_FRESH_COOKIE, "mind-fresh"));
  return fresh.success ? fresh.data : null;
}

export const clearMindFreshCookie = cookie(MIND_FRESH_COOKIE, "", 0);

/** A hash of an authorization request, as its path and query without `prompt` (./authorize.ts
 *  `promptOf`, `here`): what a fresh mark and a chooser's choice are bound to. */
export async function requestHashOf(here: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(here));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const MIND_CHOICE_SECONDS = 120;

const mindChoiceNameOf = (requestHash: string) =>
  `__Secure-iterate-auth-mind-choice-${requestHash.slice(0, 16)}`;

export async function mindChoiceCookie(
  env: Env,
  choice: { person: string; user: string; app: string; request: string },
  path: string,
) {
  const token = await signed(env, "mind-choice", choice)
    .setJti(crypto.randomUUID())
    .setExpirationTime(`${MIND_CHOICE_SECONDS}s`)
    .sign(keyOf(env));
  return mindChoiceCookieOf(choice.request, token, MIND_CHOICE_SECONDS, path);
}

export async function mindChoiceOf(env: Env, request: Request, requestHash: string) {
  const choice = z
    .object({
      person: z.string().min(1),
      user: z.string().min(1),
      app: z.string().min(1),
      request: z.literal(requestHash),
      jti: z.string().min(1),
      exp: z.number(),
    })
    .safeParse(await claimsOf(env, request, mindChoiceNameOf(requestHash), "mind-choice"));
  return choice.success ? choice.data : null;
}

const mindChoiceCookieOf = (
  requestHash: string,
  value: string,
  maxAgeSeconds: number,
  path: string,
) =>
  `${mindChoiceNameOf(requestHash)}=${value}; HttpOnly; Secure; SameSite=Strict; Path=${path}; Max-Age=${maxAgeSeconds}`;

export const clearMindChoiceCookie = (requestHash: string, path: string) =>
  mindChoiceCookieOf(requestHash, "", 0, path);

export const signed = (env: Env, audience: string, claims: Record<string, string>) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuerOf(env))
    .setAudience(audience)
    .setIssuedAt();

async function claimsOf(env: Env, request: Request, name: string, audience: string) {
  const token = cookieValueOf(request.headers.get("cookie"), name);
  return token ? tokenClaimsOf(env, token, audience) : null;
}

export const tokenClaimsOf = (env: Env, token: string, audience: string) =>
  jwtVerify(token, keyOf(env), {
    issuer: issuerOf(env),
    audience,
    algorithms: ["HS256"],
  }).then(
    ({ payload }) => payload,
    () => null,
  );

// __Host- binds cookie to origin over HTTPS; SameSite=Lax allows cross-site OAuth links.
function cookie(name: string, value: string, maxAgeSeconds: number) {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

export const keyOf = (env: Env) => new TextEncoder().encode(configOf(env).signingKey.exposeSecret());
