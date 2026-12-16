import { base64url, fromBase64url, keyIdOf } from "iterate/signed";
import * as v from "valibot";
import { AccountFacts } from "./account-facts.ts";
import { isOwner } from "./config.ts";
import { cookieClaimsOf, cookieOf, newSessionId, sessionCookie, userAgentOf } from "./cookies.ts";
import { sha256Hex } from "./gadget/protocol.ts";
import { configOf, type Env, explicitFirstPasskeyNext, issuerOf, homepageOf } from "./env.ts";
import { outsiderKeysRevoked, outsiderKeysRevokedFacts } from "./keys-pages.ts";
import { isMember } from "./members.ts";
import { page, text } from "./pages.ts";
import { SIGN_HELPERS } from "./signed-change.ts";
import { stackKeyOf } from "./stack-key.ts";
import { userOf } from "./users.ts";
import { noStoreJson as json } from "./util.ts";

export const FIRST_PASSKEY_PATH = "/keys/first";
const LINK_PATH = `${FIRST_PASSKEY_PATH}/link`;

export const ENROLMENT_MS = 24 * 3600_000;

export const RECOVERY_COMMAND = "recovery-command";

const Proof = v.picklist(["cloudflare-access", "member-link", "recovery-link"]);
type Proof = v.InferOutput<typeof Proof>;
const PROOF_METHODS = `(${Proof.options.map((proof) => `'${proof}'`).join(", ")})`;

const CHALLENGE_SECONDS = 5 * 60;
const CHALLENGE_KEY_PREFIX = "iterate-first-passkey-challenge:";

const barringPasskey = (user: string, proof: string) =>
  `select 1 from keys k where k.user_id = ${user} and k.format = 'webauthn' and k.outsider = 0
     and (${proof} = 'cloudflare-access' or k.revoked_at is null)`;

async function proofRefusal(env: Env, email: string, proof: Proof): Promise<string | null> {
  const config = configOf(env);
  const mind = config.controlPlaneHostname;
  const owner = isOwner(config, email);
  if (owner && proof === "member-link")
    return `${email} is an owner of ${mind}. An owner's link signs in no owner.`;
  if (!owner && proof === "cloudflare-access")
    return `${email} is not an owner of ${mind}, and Cloudflare Access signs in an owner alone. Sign in with your passkey.`;
  if (!owner && proof === "recovery-link")
    return `${email} is not an owner of ${mind}, and the recovery command's link signs in an owner alone.`;
  if (!(await isMember(env, email))) return `${email} is not a member of ${mind}.`;
  const passkeys = await passkeysOf(env, email);
  if (passkeys === "held")
    return `${email} has a passkey for ${mind}, so nothing else signs it in. Sign in with the passkey.`;
  if (passkeys === "removed" && proof === "cloudflare-access")
    return `${email} had a passkey for ${mind}, so Cloudflare's proof of the address signs it in no more. An owner with no passkey left gets back in by the recovery command, which whoever holds this mind's Cloudflare account runs.`;
  return null;
}

export async function passkeysOf(env: Env, email: string): Promise<"none" | "held" | "removed"> {
  const had = await env.DB.prepare(
    `select count(*) as ever, count(k.revoked_at) as removed from keys k
     where k.format = 'webauthn' and k.outsider = 0
       and k.user_id = (select id from users where email = ?1)`,
  )
    .bind(email)
    .first<{ ever: number; removed: number }>();
  if (!had?.ever) return "none";
  return had.ever > had.removed ? "held" : "removed";
}

export async function enrolmentCookie(
  env: Env,
  request: Request,
  email: string,
  proof: Proof,
): Promise<{ setCookie: string; facts: AccountFacts } | { refused: string }> {
  const refused = await proofRefusal(env, email, proof);
  if (refused) return { refused };
  const user = await userOf(env.DB, email);
  const session = newSessionId();
  const now = Date.now();
  const made = await env.DB.prepare(
    `insert into browser_sessions
       (id, user_id, method, key_id, user_agent, created_at, last_seen_at, expires_at)
     select ?1, ?2, ?3, null, ?4, ?5, ?5, ?6
     where not exists (${barringPasskey("?2", "?3")})
     returning id`,
  )
    .bind(session, user.id, proof, userAgentOf(request), now, now + ENROLMENT_MS)
    .first();
  // a passkey was recorded since the check above: the words for it are that check's
  if (!made) return { refused: (await proofRefusal(env, email, proof)) || "Sign in with the passkey." };
  console.info({ event: "auth.signed-in", method: proof, userId: user.id });
  const facts = new AccountFacts();
  facts.add(user.id, {
    type: "events.iterate.com/account/signed-in",
    payload: { method: proof, session, at: now },
  });
  return { setCookie: await cookieOf(env, user, session, ENROLMENT_MS / 1000), facts };
}

async function enrolmentOf(env: Env, request: Request) {
  const claims = await cookieClaimsOf(env, request);
  if (!claims) return null;
  const row = await env.DB.prepare(
    `select s.method from browser_sessions s
     where s.id = ?1 and s.user_id = ?2 and s.method in ${PROOF_METHODS}
       and s.ended_at is null and s.expires_at > ?3`,
  )
    .bind(claims.session, claims.userId, Date.now())
    .first<{ method: string }>();
  const proof = v.safeParse(Proof, row?.method);
  if (!proof.success || (await proofRefusal(env, claims.email, proof.output))) return null;
  return { id: claims.session, userId: claims.userId, email: claims.email };
}

export async function firstPasskeyResponse(env: Env, request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const get = request.method === "GET" || request.method === "HEAD";
  const post = request.method === "POST";
  if (
    !(url.pathname === FIRST_PASSKEY_PATH && (get || post)) &&
    !(url.pathname === LINK_PATH && post)
  )
    return null;
  // the page's own script alone
  if (post && request.headers.get("origin") !== issuerOf(env))
    return json({ error: "use this site's own page" }, 403);
  if (url.pathname === LINK_PATH) return linkSpent(env, request);
  const session = await enrolmentOf(env, request);
  if (post)
    return session
      ? firstPasskeyAdded(env, request, session)
      : json({ error: "This sign-in is over. Sign in again." }, 403);
  const next = explicitFirstPasskeyNext(url.searchParams.get("next"), env);
  return session ? formPage(env, session, next) : linkPage(env, next);
}

async function formPage(env: Env, session: { userId: string; email: string }, next: string | null) {
  const mind = configOf(env).controlPlaneHostname;
  const challenge = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await env.OAUTH_KV.put(`${CHALLENGE_KEY_PREFIX}${challenge}`, session.userId, {
    expirationTtl: CHALLENGE_SECONDS,
  });
  return page({
    title: `Add your passkey to ${mind}`,
    body: `<h1>Add your passkey to ${text(mind)}</h1>
      <p>A passkey is required to continue — there is no password or email sign-in, and this step cannot be skipped.</p>
      <p class="muted">It is how you sign in here and approve what your agents ask for. Your browser asks for your fingerprint, your face, a PIN or a security key.</p>
      <form id="add" class="stack" data-challenge="${text(challenge)}" data-user="${text(session.userId)}" data-email="${text(session.email)}" data-rp="${text(mind)}" data-next="${text(next || "")}">
        <button type="submit">Add a passkey</button>
        <details><summary>Name it (optional)</summary><input name="label" maxlength="100" size="28" aria-label="Name" placeholder="such as YubiKey"></details>
        <p id="status" class="muted" role="status"></p>
      </form>`,
    script: `${SIGN_HELPERS}${FORM_SCRIPT}`,
  });
}

const FORM_SCRIPT = `
const form = document.getElementById("add");
const status = document.getElementById("status");
// A link opened in a browser that holds such a session already, perhaps another person's: the
// link's ticket is spent, and the page loads again for the person the link names.
if (location.hash.length > 1)
  fetch("${LINK_PATH}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: location.hash.slice(1) }) }).then((answer) => {
    history.replaceState(null, "", location.pathname + location.search);
    if (answer.ok) location.reload();
  });
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const { challenge, user, email, rp, next } = form.dataset;
  try {
    statusSay(status, "Waiting for your new passkey…");
    // With no name typed the passkey is named after the platform, where the browser says which,
    // and the day: the press never waits for a name.
    const day = new Date().toISOString().slice(0, 10);
    const typed = form.label.value.trim();
    const platformPasskey = navigator.userAgentData && navigator.userAgentData.platform ? navigator.userAgentData.platform + " passkey" : "Passkey";
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { id: rp, name: rp },
      // The name is what a password manager lists the passkey under: its name here, this host and
      // the day, so that a person's passkeys are told apart there. The address is the displayName.
      user: { id: enc.encode(user), name: [typed || platformPasskey, rp, day].join(" · "), displayName: email },
      challenge: unb64u(challenge),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
      attestation: "none",
    } });
    const body = { label: typed || platformPasskey + ", " + day, publicKey: b64u(credential.response.getPublicKey()), credentialId: credential.id, clientDataJSON: b64u(credential.response.clientDataJSON), next };
    const response = await fetch("${FIRST_PASSKEY_PATH}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    // said before the next page loads: "Waiting for your new passkey…" would stand there meanwhile
    statusSay(status, "Your passkey is added. One moment…");
    location.assign(answer.next);
  } catch (error) {
    statusFailed(status, error, "The passkey was not added.");
  }
});`;

const FirstPasskey = v.object({
  label: v.optional(v.pipe(v.string(), v.maxLength(100))),
  publicKey: v.string(),
  credentialId: v.string(),
  clientDataJSON: v.string(),
  next: v.optional(v.string()),
});
const ClientData = v.object({ type: v.string(), origin: v.string(), challenge: v.string() });

async function firstPasskeyAdded(
  env: Env,
  request: Request,
  session: { id: string; userId: string; email: string },
): Promise<Response> {
  const input = v.safeParse(FirstPasskey, await request.json().catch(() => null));
  const clientData = v.safeParse(
    ClientData,
    input.success ? clientDataOf(input.output.clientDataJSON) : null,
  );
  if (!input.success || !clientData.success)
    return json(
      {
        error:
          "Send the passkey's public key, credential id and client data as JSON, and a name of at most 100 characters if you name it.",
      },
      400,
    );
  if (clientData.output.type !== "webauthn.create" || clientData.output.origin !== issuerOf(env))
    return json({ error: "This is not a passkey made on this page." }, 403);
  const challengeKey = `${CHALLENGE_KEY_PREFIX}${clientData.output.challenge}`;
  if ((await env.OAUTH_KV.get(challengeKey)) !== session.userId)
    return json({ error: "This page expired. Reload it and try again." }, 403);
  await env.OAUTH_KV.delete(challengeKey);
  const { publicKey, credentialId } = input.output;
  const key = await passkeyIdOf(env, publicKey);
  if (!key) return json({ error: "This passkey's key is not a P-256 key." }, 400);
  const at = Date.now();
  const label = input.output.label?.trim() || `Passkey, ${new Date(at).toISOString().slice(0, 10)}`;
  const [added, ended, revoked] = await env.DB.batch<{ id: string; label: string }>([
    env.DB.prepare(
      `insert into keys
         (id, user_id, public_key, format, credential_id, label, added_via, added_by, added_at)
       select ?1, ?2, ?3, 'webauthn', ?4, ?5, 'keys-page', ?2, ?6
       where exists (select 1 from browser_sessions s
         where s.id = ?7 and s.user_id = ?2 and s.method in ${PROOF_METHODS}
           and s.ended_at is null and s.expires_at > ?6
           and not exists (${barringPasskey("?2", "s.method")}))
       on conflict do nothing`,
    ).bind(key, session.userId, publicKey, credentialId, label, at, session.id),
    env.DB.prepare(
      `update browser_sessions set ended_at = ?2
       where user_id = ?1 and method in ${PROOF_METHODS} and ended_at is null
         and exists (select 1 from keys k where k.user_id = ?1 and k.format = 'webauthn'
           and k.revoked_at is null and k.outsider = 0)
       returning id`,
    ).bind(session.userId, at),
    // the passkeys from before the address was a member's end with it, in the same transaction
    outsiderKeysRevoked(env, session.userId, key, at),
  ]);
  if (!added?.meta.changes)
    return json({ error: "This sign-in is over: you have a passkey now. Sign in with it." }, 409);
  const facts = new AccountFacts();
  outsiderKeysRevokedFacts(facts, session.userId, at, revoked?.results || []);
  facts.add(session.userId, {
    type: "events.iterate.com/account/key-added",
    payload: { key, label, format: "webauthn", at },
    idempotencyKey: `account/key-added:${key}`,
  });
  for (const { id } of ended?.results || [])
    facts.add(session.userId, {
      type: "events.iterate.com/account/session-ended",
      payload: { session: id, at },
      idempotencyKey: `account/session-ended/${id}`,
    });
  // the passkey was made in this browser, so this browser's session is that passkey's now
  const user = { id: session.userId, email: session.email };
  const made = await sessionCookie(env, request, user, key);
  facts.add(session.userId, {
    type: "events.iterate.com/account/signed-in",
    payload: { method: "passkey", key, session: made.session, at },
  });
  console.info({ event: "auth.first-passkey-added", userId: session.userId });
  const headers = new Headers({ "set-cookie": made.setCookie });
  headers.append("set-cookie", made.hint);
  return facts.on(
    json(
      {
        key,
        label,
        next: explicitFirstPasskeyNext(input.output.next || null, env) || homepageOf(env),
      },
      200,
      headers,
    ),
  );
}

function clientDataOf(clientDataJSON: string): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(fromBase64url(clientDataJSON)));
  } catch {
    return null;
  }
}

async function passkeyIdOf(env: Env, publicKey: string): Promise<string | null> {
  try {
    await crypto.subtle.importKey(
      "spki",
      fromBase64url(publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
  } catch {
    return null;
  }
  const key = await keyIdOf(publicKey);
  if (key === (await stackKeyOf(env)).key) return null;
  return key;
}

async function linkSpent(env: Env, request: Request): Promise<Response> {
  const body = v.safeParse(v.object({ ticket: v.string() }), await request.json().catch(() => null));
  const row = body.success
    ? await env.DB.prepare(
        `update member_tickets set spent_at = ?2
         where hash = ?1 and spent_at is null and expires_at > ?2
         returning email, made_by as madeBy`,
      )
        .bind(await sha256Hex(body.output.ticket), Date.now())
        .first<{ email: string; madeBy: string }>()
    : null;
  const opened = row
    ? await enrolmentCookie(
        env,
        request,
        row.email,
        row.madeBy === RECOVERY_COMMAND ? "recovery-link" : "member-link",
      )
    : { refused: "no such link, or used before, or over" };
  if ("refused" in opened) {
    console.info({ event: "auth.sign-in-link-refused", reason: opened.refused });
    // every refusal alike: which of them it was is said to the log alone
    return json({ error: "used before, or over" }, 403);
  }
  return opened.facts.on(json({}, 200, new Headers({ "set-cookie": opened.setCookie })));
}

function linkPage(env: Env, next: string | null) {
  const mind = configOf(env).controlPlaneHostname;
  const signIn = `/sign-in?${new URLSearchParams({ next: next || homepageOf(env) })}`;
  return page({
    title: `Add your passkey to ${mind}`,
    body: `<h1>Add your passkey to ${text(mind)}</h1>
      <p id="status" class="muted" role="status">Signing you in…</p>
      <div id="over" hidden>
        <p>This link was used, or its 24 hours are over.</p>
        <p>Ask for a new one. If you have a passkey here, <a href="${text(signIn)}">sign in</a>.</p>
      </div>`,
    script: LINK_SCRIPT,
  });
}

const LINK_SCRIPT = `
const ticket = location.hash.slice(1);
const status = document.getElementById("status");
const answered = (ok) => {
  history.replaceState(null, "", location.pathname + location.search);
  if (ok) return location.reload();
  status.hidden = true;
  document.getElementById("over").hidden = false;
};
if (!ticket) answered(false);
else fetch("${LINK_PATH}", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ ticket }),
}).then(
  (answer) => answered(answer.ok),
  () => { statusRefused(status, "This site could not be reached. Reload the page to try again."); },
);`;
