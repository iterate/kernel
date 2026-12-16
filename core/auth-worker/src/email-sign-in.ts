import { waitUntil } from "cloudflare:workers";
import { cookieValueOf, reportIssue } from "iterate/lib";
import { zoneOf } from "iterate/mind-config";
import * as v from "valibot";
import { AccountFacts } from "./account-facts.ts";
import {
  allowedEmailsWords,
  type AskingApp,
  askingAppOf,
  signInOf,
  takesAddress,
} from "./asking-app.ts";
import { isBlocked } from "./blocked.ts";
import { isOwner } from "./config.ts";
import { emailSessionCookie, MIND_FORM_PATH, sessionsOverRemoved } from "./cookies.ts";
import { sha256Hex } from "./gadget/protocol.ts";
import { clientOf, TOO_MANY } from "./gadget/limits.ts";
import { passkeysOf } from "./enrolment.ts";
import { configOf, type Env, homeOf, issuerOf } from "./env.ts";
import { honouredNext } from "./key-rules.ts";
import { appSignIn, errorPage, page, passkeySignIn, text } from "./pages.ts";
import { isMember } from "./members.ts";
import { signInHref } from "./sign-in.ts";
import { userOf } from "./users.ts";
import { seeOther } from "./util.ts";

const EMAIL_SIGN_IN_PATH = "/sign-in/email";
const CODE_PATH = `${EMAIL_SIGN_IN_PATH}/code`;
const COOKIE = "__Host-iterate-auth-code";
const LIFETIME_SECONDS = 10 * 60;
const TRIES = 5;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Challenge = {
  email: string;
  hash: string;
  tries: number;
  next: string;
  mailed: number;
};

export const NON_MEMBER_CODES_AN_HOUR = 20;
export const CODES_AN_HOUR_FOR_A_MAILBOX = 5;
const CHALLENGES_IN_TEN_MINUTES_FOR_A_CLIENT = 20;
export const LIVE_CHALLENGES = 120;
const NEXT_MAX_CHARACTERS = 2048;

const INSERT_CHALLENGE = `with code as (select
  case
    when ?8 = 0 then 0
    when exists (select 1 from email_challenges
                 where inbox = ?3 and client = ?4 and mailed = 1 and created_at > ?9 - ${MINUTE})
      then 0
    when (select count(*) from email_challenges
          where inbox = ?3 and mailed = 1 and created_at > ?9 - ${HOUR})
         >= ${CODES_AN_HOUR_FOR_A_MAILBOX}
      then 0
    when ?7 = 1 then 1
    when (select count(*) from email_challenges
          where named = 0 and mailed = 1 and created_at > ?9 - ${HOUR}) < ${NON_MEMBER_CODES_AN_HOUR}
      then 1
    else 0
  end as mailed)
insert into email_challenges
  (id, email, inbox, client, hash, next, named, mailed, created_at, expires_at)
select ?1, ?2, ?3, ?4, ?5, ?6, ?7, code.mailed, ?9, ?10 from code
where (select count(*) from email_challenges
       where client = ?4 and created_at > ?9 - ${10 * MINUTE}) < ${CHALLENGES_IN_TEN_MINUTES_FOR_A_CLIENT}
  and (select count(*) from email_challenges where expires_at > ?9) < ${LIVE_CHALLENGES}
returning mailed`;

const reservedDomain = /@(example\.(com|net|org)|[^@]+\.(test|example|invalid|localhost))$/i;

export async function emailSignInResponse(env: Env, request: Request) {
  const { pathname } = new URL(request.url);
  if (pathname !== EMAIL_SIGN_IN_PATH && pathname !== CODE_PATH) return null;
  if (request.method === "POST" && request.headers.get("origin") !== issuerOf(env))
    return errorPage("Send this from its own page.", 403);
  if (pathname === CODE_PATH)
    return request.method === "POST" ? finish(env, request) : codePage(env, request);
  if (request.method === "POST") return start(env, request);
  const next = new URL(request.url).searchParams.get("next") || "/";
  const signIn = await signInOf(env, next);
  if (!signIn) return errorPage(TOO_MANY, 429);
  return signIn.methods.includes("email") ? emailAddressPage(env, next, signIn) : toSignIn(next);
}

const toSignIn = (next: string) => seeOther(signInHref(next));

function ruleAbove(env: Env, asking: object | null) {
  if (asking) return "";
  const mind = text(configOf(env).controlPlaneHostname);
  return `<p class="muted">A code signs you in to the apps of ${mind}, never to the mind itself. Members sign in with a passkey.</p>`;
}

type SignIn = NonNullable<Awaited<ReturnType<typeof signInOf>>>;

export function emailAddressPage(
  env: Env,
  next: string,
  signIn: SignIn,
  error?: string,
  typed = "",
) {
  const mind = configOf(env).controlPlaneHostname;
  const passkey = passkeySignIn(next, { alone: false, asksAtOpen: false });
  // a sign-in that an app of this mind started says which app, on each of its pages
  const asking = signIn.app ? appSignIn(signIn.app) : null;
  return page({
    title: asking?.title || `Sign in to ${mind}`,
    mark: asking?.mark,
    centered: true,
    imageOrigin: asking?.imageOrigin,
    status: error ? 400 : 200,
    body: `${asking?.heading || `<h1>Sign in to ${text(mind)}</h1>`}
      <p class="muted">Enter your email. We send you a code to sign in with.${onlyAt(signIn)}</p>
      ${ruleAbove(env, asking)}
      ${error ? `<p role="alert">${text(error)}</p>` : ""}
      <form method="post" action="${EMAIL_SIGN_IN_PATH}" class="stack">
        <input type="hidden" name="next" value="${text(next)}">
        <label>Email <input type="email" name="email" value="${text(typed)}" autocomplete="email" placeholder="you@example.com" required></label>
        <button type="submit">Send a code</button>
      </form>
      ${passkey.body}${signIn.app && signIn.methods.includes("mind") ? mindWay(next) : ""}${asking?.about || ""}`,
    script: passkey.script,
  });
}

const onlyAt = ({ mailedCode }: SignIn) => {
  const words = mailedCode && allowedEmailsWords(mailedCode);
  return words ? ` ${text(words)}` : "";
};

const mindWay = (next: string) => `<form method="get" action="${MIND_FORM_PATH}" class="stack">
        <input type="hidden" name="next" value="${text(next)}">
        <button type="submit" class="secondary">Sign in with your mind</button>
      </form>`;

async function start(env: Env, request: Request) {
  const form = await request.formData().catch(() => null);
  const asked = honouredNext(String(form?.get("next") || ""), configOf(env));
  const next = asked && asked.length <= NEXT_MAX_CHARACTERS ? asked : await homeOf(env);
  const signIn = await signInOf(env, next);
  if (!signIn) return errorPage(TOO_MANY, 429);
  if (!signIn.methods.includes("email")) return toSignIn(next);
  const typed = String(form?.get("email") || "");
  const email = typed.trim().toLowerCase();
  const again = (error: string) => emailAddressPage(env, next, signIn, error, typed);
  if (!v.safeParse(v.pipe(v.string(), v.email()), email).success) return again("Enter an email address.");
  // an app that names whose address it takes: no code for any other, and no challenge
  if (signIn.mailedCode && !takesAddress(signIn.mailedCode, email)) {
    console.info({ event: "auth.sign-in-refused", method: "email", reason: "not-allowed" });
    return again(`${allowedEmailsWords(signIn.mailedCode)} Use such an address.`);
  }
  const id = crypto.randomUUID();
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1_000_000).padStart(6, "0");
  // both are read for every address alike, so the answer's time says nothing
  const [named, blocked] = await Promise.all([isMember(env, email), isBlocked(env, email)]);
  // someone an owner blocked gets the same page as anyone, and no mail; a member is never blocked
  const mailable = !reservedDomain.test(email) && (named || !blocked);
  const now = Date.now();
  const [, , added] = await env.DB.batch<{ mailed: number }>([
    env.DB.prepare("delete from email_challenges where created_at <= ?1").bind(now - HOUR),
    sessionsOverRemoved(env, now),
    env.DB.prepare(INSERT_CHALLENGE).bind(
      id,
      email,
      email.replace(/\+[^@]*@/, "@"),
      clientOf(request),
      await sha256Hex(`${id}:${code}`),
      next,
      named ? 1 : 0,
      mailable ? 1 : 0,
      now,
      now + LIFETIME_SECONDS * 1000,
    ),
  ]);
  const row = added?.results[0];
  if (!row) return again("Codes were asked for just now. Wait ten minutes, then try again.");
  // after the answer, so every address is answered alike and in the same time
  if (row.mailed) waitUntil(mailCode(env, email, code, signIn.app));
  else console.info({ event: "email-sign-in.not-mailed" });
  return seeOther(CODE_PATH, new Headers({ "set-cookie": cookie(id, LIFETIME_SECONDS) }));
}

async function mailCode(env: Env, email: string, code: string, app: AskingApp | null) {
  const config = configOf(env);
  const name = app?.name || config.controlPlaneHostname;
  // an app's own name is the app's choice: the mail also says the hostname, which is not
  const where = app && app.name !== app.host ? `${app.name} (${app.host})` : name;
  try {
    const { messageId } = await env.SEND_EMAIL.send({
      from: { email: `sign-in@${zoneOf(config, app?.host || config.controlPlaneHostname)}`, name },
      to: [email],
      subject: `Your sign-in code for ${name}`,
      text: `${code}\n\nEnter this code to sign in to ${where}. It expires in 10 minutes.\n\nIf you did not try to sign in, ignore this email.\n`,
    });
    console.info({ event: "email-sign-in.sent", messageId });
  } catch (error) {
    reportIssue("email-sign-in.send-failed", error);
  }
}

async function codePage(env: Env, request: Request, error?: string, status = 200) {
  const id = cookieValueOf(request.headers.get("cookie"), COOKIE);
  const challenge = id
    ? await env.DB.prepare(
        "select email, next from email_challenges where id = ?1 and tries < ?2 and expires_at > ?3",
      )
        .bind(id, TRIES, Date.now())
        .first<Pick<Challenge, "email" | "next">>()
    : null;
  if (!challenge) return restart();
  // the code is for the app that the sign-in started from, and the page still says which
  const app = await askingAppOf(env, challenge.next);
  const asking = app && { ...appSignIn(app, { heading: "Enter your code" }), app };
  const where = asking ? `sign in to <strong>${text(asking.app.host)}</strong>` : "sign in here";
  return page({
    title: "Enter your code",
    mark: asking?.mark,
    centered: true,
    imageOrigin: asking?.imageOrigin,
    status,
    body: `${asking?.heading || "<h1>Enter your code</h1>"}
      <p class="muted">If <strong>${text(challenge.email)}</strong> may ${where}, a code is on its way. It expires in 10 minutes.</p>
      ${ruleAbove(env, asking)}
      ${error ? `<p role="alert">${text(error)}</p>` : ""}
      <form method="post" action="${CODE_PATH}" class="stack">
        <label>Code <input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" autofocus required></label>
        <button type="submit">Sign in</button>
      </form>
      <p class="muted">No code after a minute? Check the spam folder, or <a href="${text(`${EMAIL_SIGN_IN_PATH}?${new URLSearchParams({ next: challenge.next })}`)}">use another email or send a new code</a>.</p>${asking?.about || ""}`,
  });
}

async function finish(env: Env, request: Request) {
  const id = cookieValueOf(request.headers.get("cookie"), COOKIE);
  const form = await request.formData().catch(() => null);
  const entered = String(form?.get("code") || "").replace(/\D/g, "");
  // the try is spent before the check, in one statement: no other request sees it unspent
  const challenge = id
    ? await env.DB.prepare(
        "update email_challenges set tries = tries + 1 where id = ?1 and tries < ?2 and expires_at > ?3 returning email, hash, tries, next, mailed",
      )
        .bind(id, TRIES, Date.now())
        .first<Challenge>()
    : null;
  if (!id || !challenge) return restart();
  const right =
    entered.length === 6 &&
    (await sha256Hex(`${id}:${entered}`)) === challenge.hash &&
    challenge.mailed === 1;
  if (!right) {
    if (challenge.tries >= TRIES)
      return errorPage(
        "Too many tries. Ask for a new code.",
        400,
        new Headers({ "set-cookie": cookie("", 0) }),
        [
          {
            href: `${EMAIL_SIGN_IN_PATH}?${new URLSearchParams({ next: challenge.next })}`,
            label: "Send a new code",
          },
        ],
      );
    const left = TRIES - challenge.tries;
    return codePage(
      env,
      request,
      `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.`,
      400,
    );
  }
  // spent once: of two right answers at once, one signs in
  const spent = await env.DB.prepare(
    "update email_challenges set expires_at = 0 where id = ?1 and expires_at > ?2 returning id",
  )
    .bind(id, Date.now())
    .first();
  if (!spent) return restart();
  if (await isMember(env, challenge.email)) {
    const refused = await memberRefusal(env, challenge.email, challenge.next);
    console.info({ event: "auth.sign-in-refused", method: "email" });
    return errorPage(refused.words, 403, new Headers({ "set-cookie": cookie("", 0) }), [refused.link]);
  }
  const user = await userOf(env.DB, challenge.email);
  const { setCookie, session } = await emailSessionCookie(env, request, user);
  console.info({ event: "auth.signed-in", method: "email", userId: user.id });
  const facts = new AccountFacts();
  facts.add(user.id, {
    type: "events.iterate.com/account/signed-in",
    payload: { method: "email", session, at: Date.now() },
  });
  const headers = new Headers();
  headers.append("set-cookie", setCookie);
  headers.append("set-cookie", cookie("", 0));
  return facts.on(seeOther(challenge.next, headers));
}

async function memberRefusal(env: Env, email: string, next: string) {
  const config = configOf(env);
  const mind = config.controlPlaneHostname;
  const owner = isOwner(config, email);
  const passkeys = await passkeysOf(env, email);
  const words = {
    held: `${email} has a passkey for ${mind}, so nothing else signs it in. Sign in with the passkey.`,
    removed: owner
      ? `${email} had a passkey for ${mind}, so a code by email signs it in no more. An owner with no passkey left gets back in by the recovery command, which whoever holds this mind's Cloudflare account runs.`
      : `${email} had a passkey for ${mind}, so a code by email signs it in no more. Ask an owner of the mind for a sign-in link.`,
    none: owner
      ? `${email} is an owner of ${mind}, and a code by email signs in no member. Prove your email address with Cloudflare, and then add a passkey.`
      : `${email} is a member of ${mind}, and a code by email signs in no member. Ask an owner of the mind for a sign-in link, and then add a passkey.`,
  }[passkeys];
  // an owner with no passkey yet goes on to Cloudflare Access; anyone else, back to the sign-in
  const link =
    owner && passkeys === "none"
      ? {
          href: `/sign-in/access?${new URLSearchParams({ next })}`,
          label: "Prove your email address with Cloudflare",
        }
      : { href: signInHref(next), label: "Sign in" };
  return { words, link };
}

const restart = () => seeOther(EMAIL_SIGN_IN_PATH, new Headers({ "set-cookie": cookie("", 0) }));

const cookie = (id: string, maxAgeSeconds: number) =>
  `${COOKIE}=${id}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
