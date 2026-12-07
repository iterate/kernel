// dev-mind.test.ts — WHAT A DEV MIND OPENS, AND WHERE IT OPENS NOTHING (./dev-mind.ts): Cloudflare
// Access's proof of an owner's address at /sign-in/access, on a mind at example.com whose owners are
// dev-mind-owner@company.example and `*@company.example`, with `devMind` and without.
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, test, vi } from "vitest";
import { sessionOf } from "./cookies.ts";
import type { Env } from "./env.ts";
import { authResponse } from "./http.ts";
import { isMemberSession } from "./members.ts";
import { sqliteStack } from "./test-support/index.ts";
import { userOf } from "./users.ts";

const OWNER = "dev-mind-owner@company.example";
const AT_PATTERN = "cy@company.example";
const OUTSIDER = "eve@elsewhere.example";
const ISSUER = "https://iterate.example.com";
const TEAM = "https://team.cloudflareaccess.com";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
// one key of the team for the file: the Worker keeps the keys that it read for an isolate
const TEAM_KEY = await generateKeyPair("RS256");
const TEAM_JWK = { ...(await exportJWK(TEAM_KEY.publicKey)), kid: "team-key", alg: "RS256" };

test("on a dev mind, Cloudflare's proof of an owner's address signs the owner in as a member, with no passkey", async () => {
  const { env, proofOf } = await stackOf({ devMind: true });
  for (const email of [OWNER, AT_PATTERN]) {
    const answer = await accessSignIn(env, await proofOf(email), `${ISSUER}/members`);
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(`${ISSUER}/members`);
    const session = await sessionOf(env, asCookie(answer));
    expect(session).toMatchObject({ email });
    expect(await isMemberSession(env, { method: "passkey", email })).toBe(true);
    const sessions = await authResponse(
      new Request(`${ISSUER}/sessions`, { headers: asCookie(answer).headers }),
      env,
      ctx,
    );
    expect(await sessions.text()).toContain("Cloudflare Access");
  }
  // Access's policy names the owners alone; a token for anyone else opens nothing here either
  const outsider = await accessSignIn(env, await proofOf(OUTSIDER), ISSUER);
  expect(outsider.status).toBe(403);
  expect(outsider.headers.get("set-cookie")).toBeNull();
});

test("the sign-in page of a dev mind leads an owner to Cloudflare first", async () => {
  const { env } = await stackOf({ devMind: true });
  const page = await authResponse(new Request(`${ISSUER}/sign-in?next=%2F`), env, ctx);
  expect(await page.text()).toContain("Sign in with Cloudflare");
});

test("a mind where a passkey was ever added is no dev mind: a deploy that turns devMind on opens nothing, then or later", async () => {
  const stack = await stackOf();
  await passkeyAdded(stack.env, OWNER);
  const env = stack.envOf({ devMind: true });
  const answer = await accessSignIn(env, await stack.proofOf(OWNER), ISSUER);
  // the proof is what it is on any mind: an owner who has a passkey signs in with it
  expect(answer.status).toBe(403);
  expect(await answer.text()).toContain("has a passkey");
  expect(stack.db.prepare("select allowed from dev_mind").all()).toEqual([{ allowed: 0 }]);
  // every passkey removed: the mind was decided, and stays no dev mind
  stack.db.prepare("update keys set revoked_at = 1").run();
  const again = await accessSignIn(env, await stack.proofOf(AT_PATTERN), ISSUER);
  expect(again.headers.get("location")).toContain("/keys/first");
  expect(await sessionOf(env, asCookie(again))).toBeNull();
});

test("a dev mind stays one when a passkey is added later, and a deploy that turns devMind off ends its owners' sessions", async () => {
  const stack = await stackOf({ devMind: true });
  const answer = await accessSignIn(stack.env, await stack.proofOf(OWNER), ISSUER);
  const asOwner = asCookie(answer);
  await passkeyAdded(stack.env, AT_PATTERN);
  expect(await sessionOf(stack.env, asOwner)).toMatchObject({ email: OWNER });
  expect(await sessionOf(stack.envOf({ devMind: undefined }), asOwner)).toBeNull();
});

test("a mind with no devMind is as it was: the proof opens the first passkey's session alone, and nothing is decided", async () => {
  const stack = await stackOf();
  const answer = await accessSignIn(stack.env, await stack.proofOf(OWNER), ISSUER);
  expect(answer.headers.get("location")).toContain("/keys/first");
  expect(await sessionOf(stack.env, asCookie(answer))).toBeNull();
  const page = await authResponse(new Request(`${ISSUER}/sign-in?next=%2F`), stack.env, ctx);
  expect(await page.text()).not.toContain("Sign in with Cloudflare");
  expect(stack.db.prepare("select * from dev_mind").all()).toEqual([]);
});

/** A mind on SQLite whose Access team signs with a key of the test's: `proofOf` is the token
 *  that Cloudflare would send on with a person's request, after its code proved `email`. */
async function stackOf(config: { devMind?: true } = {}) {
  const stack = sqliteStack({
    zones: ["example.com"],
    ownerEmails: [OWNER],
    ownerEmailPatterns: ["*@company.example"],
    ...config,
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input instanceof Request ? input.url : input) === `${TEAM}/cdn-cgi/access/certs`
      ? Response.json({ keys: [TEAM_JWK] })
      : new Response("Not found", { status: 404 }),
  );
  const proofOf = (email: string) =>
    new SignJWT({ type: "app", email })
      .setProtectedHeader({ alg: "RS256", kid: "team-key" })
      .setIssuer(TEAM)
      .setAudience("the-audience-tag-of-the-owners-application")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(TEAM_KEY.privateKey);
  return { ...stack, proofOf };
}

const accessSignIn = (env: Env, token: string, next: string) =>
  authResponse(
    new Request(`${ISSUER}/sign-in/access?${new URLSearchParams({ next })}`, {
      headers: { "cf-access-jwt-assertion": token },
    }),
    env,
    ctx,
  );

/** A request of the browser that `answer` set its session cookie in. */
const asCookie = (answer: Response) =>
  new Request(`${ISSUER}/keys`, {
    headers: { cookie: (answer.headers.getSetCookie()[0] || "").split(";")[0]! },
  });

async function passkeyAdded(env: Env, email: string) {
  const person = await userOf(env.DB, email);
  const key = `key-of-${person.id}`;
  await env.DB.prepare(
    `insert into keys (id, user_id, public_key, format, label, added_via, added_by, added_at)
     values (?2, ?1, ?2, 'webauthn', 'a passkey', 'keys-page', ?1, 1)`,
  )
    .bind(person.id, key)
    .run();
}
