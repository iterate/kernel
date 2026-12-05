import { ISSUER_HOST_CODE_PATH } from "iterate/workers";
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from "oauth4webapi";
import { afterEach, expect, test, vi } from "vitest";
import { sessionCookie } from "./cookies.ts";
import type { Env } from "./env.ts";
import { hostSessionOf } from "./host-code.ts";
import { authResponse } from "./http.ts";
import { hostCallbackOf, hostClientOf } from "./oauth.ts";
import { sqliteStack } from "./test-support.ts";
import { userOf } from "./users.ts";
import { whoIs } from "./who-is.ts";

const ISSUER = "https://iterate.example.com";
const DASH = "https://dash.example.com";
const SITE = "https://www.example.com";
const OWNER = "owner@example.net";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

afterEach(() => void vi.useRealTimers());

/** The mind of ./test-support.ts, whose Dash says that it is for members and whose site says
 *  nothing, and its owner signed in with a passkey. */
async function stackOf() {
  const stack = sqliteStack();
  vi.stubGlobal("fetch", async () => new Response("Not found", { status: 404 }));
  for (const [origin, members] of [
    [DASH, true],
    [SITE, false],
  ] as const)
    await stack.env.OAUTH_KV.put(
      `iterate-app-description:${new URL(origin).host}`,
      JSON.stringify({
        name: null,
        icon: null,
        members,
        signIn: members ? ["passkey"] : ["email", "passkey"],
        allowedEmails: null,
        askAfter: Date.now() + 3600_000,
      }),
    );
  const owner = await userOf(stack.env.DB, OWNER);
  await stack.env.DB.prepare(
    `insert into keys (id, user_id, public_key, format, label, added_via, added_by, added_at)
     values ('key-1', ?1, 'a-public-key', 'webauthn', 'a passkey', 'keys-page', ?1, 1)`,
  )
    .bind(owner.id)
    .run();
  const made = await sessionCookie(stack.env, new Request(ISSUER), owner, "key-1");
  return { ...stack, owner, made, cookie: made.setCookie.split(";")[0]! };
}

/** The issuer's answer to a page of `origin` that asks for a code, and the verifier it kept. */
async function asked(env: Env, origin: string | null, cookie = "", issuer = ISSUER) {
  const verifier = generateRandomCodeVerifier();
  const headers = new Headers({ cookie });
  if (origin) headers.set("origin", origin);
  const answer = await authResponse(
    new Request(`${issuer}${ISSUER_HOST_CODE_PATH}`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ challenge: await calculatePKCECodeChallenge(verifier) }),
    }),
    env,
    ctx,
  );
  const body = (await answer.json()) as { code?: string; error?: string };
  return { answer, verifier, code: body.code || "", error: body.error };
}

test("a member's sign-in sets the hint for the whole zone, readable by a script and holding no secret; a sign-out clears it", async () => {
  const { env, made, cookie } = await stackOf();
  expect(made.hint).toBe(
    "iterate-member=1; Domain=example.com; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
  );
  const out = await authResponse(
    new Request(`${ISSUER}/sign-out`, {
      method: "POST",
      headers: { origin: ISSUER, cookie },
      body: new FormData(),
    }),
    env,
    ctx,
  );
  expect(out.headers.getSetCookie()).toContain(
    "iterate-member=; Domain=example.com; Secure; SameSite=Lax; Path=/; Max-Age=0",
  );
});

test("a member's page on a members' host gets a code that opens that host's session once, for the browser that holds the verifier", async () => {
  const { env, owner, cookie } = await stackOf();
  const { answer, verifier, code } = await asked(env, DASH, cookie);
  expect(answer.status).toBe(200);
  expect(Object.fromEntries(answer.headers)).toMatchObject({
    "access-control-allow-origin": DASH,
    "access-control-allow-credentials": "true",
    vary: "Origin",
    "cache-control": "no-store",
  });
  // the code is no OAuth code and no session: neither endpoint takes it
  expect(await whoIs(env, code, DASH)).toBeNull();
  // another browser's verifier, and another host, open nothing and do not spend the code
  expect(
    await hostSessionOf(env, ctx, { code, verifier: generateRandomCodeVerifier(), origin: DASH }),
  ).toBeNull();
  expect(
    await hostSessionOf(env, ctx, { code, verifier, origin: "https://other.example.com" }),
  ).toBeNull();
  const session = await hostSessionOf(env, ctx, { code, verifier, origin: DASH });
  expect(session).toMatchObject({ expiresIn: 24 * 3600 });
  expect(await whoIs(env, session!.token, DASH)).toMatchObject({
    principal: { actor: owner.id, email: OWNER },
    member: true,
    method: "passkey",
  });
  expect(await whoIs(env, session!.token, SITE)).toBeNull();
  expect(await hostSessionOf(env, ctx, { code, verifier, origin: DASH })).toBeNull();
});

test("a code lasts a minute, and ends with the session that asked for it", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { env, cookie } = await stackOf();
  const late = await asked(env, DASH, cookie);
  vi.setSystemTime(Date.now() + 61_000);
  expect(await hostSessionOf(env, ctx, { ...late, origin: DASH })).toBeNull();

  const ended = await asked(env, DASH, cookie);
  await authResponse(
    new Request(`${ISSUER}/sign-out`, {
      method: "POST",
      headers: { origin: ISSUER, cookie },
      body: new FormData(),
    }),
    env,
    ctx,
  );
  expect(await hostSessionOf(env, ctx, { ...ended, origin: DASH })).toBeNull();
});

test("no code for an origin that is not this mind's, same-site or not, and its page cannot read the answer", async () => {
  const { env, envOf, cookie } = await stackOf();
  for (const origin of [
    "https://dash.example.net",
    ISSUER,
    "http://dash.example.com",
    null,
  ]) {
    const { answer, code } = await asked(env, origin, cookie);
    expect([answer.status, code], String(origin)).toEqual([403, ""]);
    expect(answer.headers.get("access-control-allow-origin"), String(origin)).toBeNull();
  }
  // two minds under one registrable domain, as on a dev zone: the other's host is same-site
  const mind = envOf({ zones: ["a.example.com"], controlPlaneHostname: "iterate.a.example.com" });
  const sameSite = await asked(mind, "https://dash.b.example.com", "", "https://iterate.a.example.com");
  expect([sameSite.answer.status, sameSite.code]).toEqual([403, ""]);
  expect(sameSite.answer.headers.get("access-control-allow-origin")).toBeNull();
});

test("a host whose app is for anyone gives no code, and takes none that was made for it", async () => {
  const { env, cookie } = await stackOf();
  const site = await asked(env, SITE, cookie);
  expect([site.answer.status, site.error, site.code]).toEqual([403, "host", ""]);
  // a code for the Dash, from before the Dash said that it is for anyone
  const dash = await asked(env, DASH, cookie);
  await env.OAUTH_KV.put(
    "iterate-app-description:dash.example.com",
    JSON.stringify({
      name: null,
      icon: null,
      members: false,
      signIn: ["email", "passkey"],
      allowedEmails: null,
      askAfter: Date.now() + 3600_000,
    }),
  );
  expect(await hostSessionOf(env, ctx, { ...dash, origin: DASH })).toBeNull();
});

test("a browser with no member's session gets no code and loses its hint: a forged hint costs one request", async () => {
  const { env } = await stackOf();
  const { answer, error } = await asked(env, DASH, "iterate-member=1");
  expect([answer.status, error]).toEqual([401, "no_member"]);
  expect(answer.headers.getSetCookie()).toEqual([
    "iterate-member=; Domain=example.com; Secure; SameSite=Lax; Path=/; Max-Age=0",
  ]);
  expect(answer.headers.get("access-control-allow-origin")).toBe(DASH);
});

test("a host's own sign-in gives a member's browser the hint, so a session from before the hint gains it", async () => {
  const { env, cookie } = await stackOf();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: await hostClientOf(env, new URL(SITE).host),
    redirect_uri: hostCallbackOf(SITE),
    resource: SITE,
    scope: "identity",
    state: "s",
    code_challenge: await calculatePKCECodeChallenge(generateRandomCodeVerifier()),
    code_challenge_method: "S256",
  });
  const answer = await authResponse(
    new Request(`${ISSUER}/oauth2/auth?${query}`, { headers: { cookie } }),
    env,
    ctx,
  );
  expect(answer.status).toBe(302);
  expect(answer.headers.getSetCookie()).toEqual([
    "iterate-member=1; Domain=example.com; Secure; SameSite=Lax; Path=/; Max-Age=2592000",
  ]);
});
