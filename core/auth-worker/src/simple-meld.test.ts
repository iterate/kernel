// A MIND WITH NO KEY, A MELD AND A SIGN-IN WITH NO STATEMENT (iterate/simple-identity,
// ./authorize.ts, ./mind-sign-in.ts), between minds that are each this Worker on SQLite in memory.
// N is a new mind with `identity: "simple"`; A is a mind with a signed log, as iterate's own is.
// The global `fetch` is each mind's own Worker at its hostname, so each reads the other's document
// and exchanges the other's code as it does live.
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from "oauth4webapi";
import { MIND_FETCH_STATEMENT_TYPE, statementHeaderOf } from "iterate/signed";
import { simpleMindIdOf } from "iterate/simple-identity";
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { newIdentityLog } from "../../lib/src/test-support/identity-log.ts";
import { sessionCookie } from "./cookies.ts";
import { authResponse } from "./http.ts";
import { identityIntakeResponse } from "./identity.ts";
import { mindOfSignedRequest } from "./mind-fetch.ts";
import { mindSignerOf } from "./minds.ts";
import { memberOfToken, mindOfToken, oauthHelpers, tokenIdentity } from "./oauth.ts";
import { Melds } from "./rpc.ts";
import { signedByStack, stackKeyResponse } from "./stack-key.ts";
import { sqliteStack } from "./test-support.ts";
import { userOf } from "./users.ts";

const OWNER = "owner@example.net";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
// each test has minds of its own hostnames: a reader keeps a hostname's log a minute
let worlds = 0;

test("a new mind with no key melds with a mind in one press: its member signs in there through the new mind's own server, and the meld is granted with no page", async () => {
  const { a, n } = await twoMinds();
  // N's vault begins the meld: the authorization request that `meldOAuthOptions` describes
  const meld = await meldRequest(n.hostname, a.hostname);
  const first = await a.get(meld.path);
  // nobody is signed in at A: on to a sign-in with N, and to nothing that A's members see
  expect(first.status).toBe(302);
  const signIn = new URL(first.headers.get("location")!);
  expect([signIn.origin, signIn.pathname]).toEqual([`https://${a.hostname}`, "/sign-in/mind"]);
  expect(signIn.searchParams.get("mind")).toBe(n.hostname);
  const started = await a.get(signIn.pathname + signIn.search);
  expect(started.status).toBe(303);
  const form = cookieOf(started);
  // A is an OAuth client of N's server, with its own client document
  const atN = new URL(started.headers.get("location")!);
  expect([atN.origin, atN.pathname]).toEqual([`https://${n.hostname}`, "/oauth2/auth"]);
  expect(Object.fromEntries(atN.searchParams)).toMatchObject({
    client_id: `https://${a.hostname}/.well-known/iterate-client`,
    redirect_uri: `https://${a.hostname}/sign-in/mind/callback`,
    scope: "mind-sign-in",
    resource: `https://${n.hostname}/api`,
    code_challenge_method: "S256",
  });

  // THE ONE PRESS, at N, by N's owner with their passkey's session
  const owner = await n.ownerCookie();
  const consent = await n.get(atN.pathname + atN.search, owner);
  expect(consent.status).toBe(200);
  const page = await consent.text();
  expect(page).toContain(`Sign in to ${a.hostname} with this mind?`);
  expect(page).toContain("no email address and no name");
  const allowed = await n.allow(page, [owner, cookiesOf(consent)].join("; "));
  expect(allowed.status).toBe(302);
  const callback = new URL(allowed.headers.get("location")!);
  expect([callback.origin, callback.pathname]).toEqual([
    `https://${a.hostname}`,
    "/sign-in/mind/callback",
  ]);

  // A exchanges the code at N and asks N who that was: a person of the way mind, with no address
  const back = await a.get(callback.pathname + callback.search, form);
  expect(back.status).toBe(303);
  expect(back.headers.get("location")).toBe(`https://${a.hostname}${meld.path}`);
  const session = back.headers
    .getSetCookie()
    .map((set) => set.split(";")[0]!)
    .filter((set) => !set.endsWith("="))
    .join("; ");
  const ownerAtN = await userOf(n.env.DB, OWNER);
  const row = a.db.prepare(`select email from users where email like 'mind:%'`).get();
  expect(row).toEqual({ email: `mind:${n.mindId}:${ownerAtN.id}` });
  expect(JSON.stringify(a.db.prepare(`select * from users`).all())).not.toContain(OWNER);

  // back at the meld's request, as N's member: granted at once, and the code goes to N's vault
  const granted = await a.get(meld.path, session);
  expect(granted.status).toBe(302);
  const code = new URL(granted.headers.get("location")!);
  expect([code.origin, code.pathname]).toEqual([
    `https://${n.hostname}`,
    "/secrets/oauth/callback",
  ]);
  expect(code.searchParams.get("state")).toBe("s");
  const tokens = await meld.exchange(a, code.searchParams.get("code")!);

  // THE TOKEN IS N's, AT A: a mind's stamp, and nobody's sign-in
  expect(await mindOfToken(a.env, tokens.access_token)).toEqual({
    principal: { actor: n.mindId, kind: "mind", hostname: n.hostname },
    expiresAt: expect.any(Number),
  });
  expect(await tokenIdentity(a.env, tokens.access_token, `https://${a.hostname}/api`)).toBeNull();
  expect(await tokenIdentity(a.env, tokens.access_token, `https://${a.hostname}/mcp`)).toBeNull();
  expect(await memberOfToken(a.env, tokens.access_token)).toBeNull();
  expect(await mindOfToken(a.env, "user_x:grant:secret")).toBeNull();
  // a Worker of the same account asks over the entrypoint that says this alone (the Cloud)
  // the cast: the entrypoint's `env` is the runtime's to set, and this call reads no `ctx`
  const melds = Object.assign(new (Melds as unknown as new () => Melds)(), { env: a.env });
  expect(await melds.mindOfToken(tokens.access_token)).toMatchObject({
    principal: { actor: n.mindId, kind: "mind", hostname: n.hostname },
  });
  expect(await melds.mindOfToken("user_x:grant:secret")).toBeNull();
  expect(await melds.mindOfToken(undefined as never)).toBeNull();
  expect(Object.getOwnPropertyNames(Melds.prototype)).toEqual(["constructor", "mindOfToken"]);
  // the vault refreshes it as it does any grant
  const refreshed = await meld.refresh(a, tokens.refresh_token!);
  expect(await mindOfToken(a.env, refreshed.access_token)).toMatchObject({
    principal: { actor: n.mindId },
  });
});

test("a member of the mind that is asked lets another mind in on the consent page, and the meld ends when that person is no member", async () => {
  const { a, n } = await twoMinds();
  const meld = await meldRequest(n.hostname, a.hostname);
  a.db
    .prepare(`insert into members (email, added_by, added_at) values (?, ?, 1)`)
    .run("member@example.net", OWNER);
  const owner = await a.ownerCookie("member@example.net");
  const consent = await a.get(meld.path, owner);
  expect(consent.status).toBe(200);
  const page = await consent.text();
  expect(page).toContain(`Let the mind at ${n.hostname} in?`);
  expect(page).toContain("It does not act as you");
  const allowed = await a.allow(page, [owner, cookiesOf(consent)].join("; "));
  expect(allowed.status).toBe(302);
  const tokens = await meld.exchange(
    a,
    new URL(allowed.headers.get("location")!).searchParams.get("code")!,
  );
  expect(await mindOfToken(a.env, tokens.access_token)).toMatchObject({
    principal: { actor: n.mindId, kind: "mind", hostname: n.hostname },
  });
  // the person who let it in is a member no more
  a.db.prepare(`delete from members`).run();
  expect(await mindOfToken(a.env, tokens.access_token)).toBeNull();
});

test("a sign-in's token names the member once, to the mind that asked, and is no meld", async () => {
  const { a, n } = await twoMinds();
  const meld = await meldRequest(n.hostname, a.hostname);
  const first = await a.get(meld.path);
  const started = await a.get(new URL(first.headers.get("location")!).href.split(a.hostname)[1]!);
  const atN = new URL(started.headers.get("location")!);
  const owner = await n.ownerCookie();
  const consent = await n.get(atN.pathname + atN.search, owner);
  const allowed = await n.allow(await consent.text(), [owner, cookiesOf(consent)].join("; "));
  const callback = new URL(allowed.headers.get("location")!);
  // the code in another browser, which began no sign-in, opens nothing
  const stranger = await a.get(callback.pathname + callback.search);
  expect(stranger.status).toBe(403);
  // with a state that is not this browser's: nothing
  const forged = new URL(callback);
  forged.searchParams.set("state", "another");
  expect((await a.get(forged.pathname + forged.search, cookieOf(started))).status).toBe(403);
  // the sign-in still waits, and completes
  const back = await a.get(callback.pathname + callback.search, cookieOf(started));
  expect(back.status).toBe(303);
  // the code was used: the same answer again signs nobody in
  expect((await a.get(callback.pathname + callback.search, cookieOf(started))).status).toBe(403);
});

test("the member route answers a sign-in's token once and nothing else", async () => {
  const { a, n } = await twoMinds();
  const ask = (token: unknown) =>
    n.serve(
      new Request(`https://${n.hostname}/sign-in/mind/member`, {
        method: "POST",
        body: JSON.stringify({ token }),
      }),
    );
  expect((await ask("user_x:grant:secret")).status).toBe(401);
  expect((await ask(undefined)).status).toBe(400);
  // a grant for the sign-in scope, as N's consent makes it
  const owner = await userOf(n.env.DB, OWNER);
  await n.passkeyOf(owner.id);
  const token = await n.grant({
    userId: owner.id,
    scope: ["mind-sign-in"],
    clientId: `https://${a.hostname}/.well-known/iterate-client`,
    props: {
      userId: owner.id,
      email: OWNER,
      method: "passkey",
      clientMind: { id: a.mindId, hostname: a.hostname, for: "sign-in" },
    },
  });
  expect(await mindOfToken(n.env, token)).toBeNull();
  expect(await tokenIdentity(n.env, token, `https://${n.hostname}/api`)).toBeNull();
  const answer = await ask(token);
  expect([answer.status, await answer.json()]).toEqual([
    200,
    { mind: n.mindId, user: owner.id, member: true },
  ]);
  expect((await ask(token)).status).toBe(401);
});

test("a mind's scope is for a mind alone: another client, and the mind itself, get none", async () => {
  const { a, n } = await twoMinds();
  const client = await oauthHelpers(a.env).createClient({
    clientName: "An MCP client",
    redirectUris: ["https://client.example/callback"],
    tokenEndpointAuthMethod: "none",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  });
  for (const scope of ["meld", "mind-sign-in"]) {
    const asked = await meldRequest(n.hostname, a.hostname, {
      scope,
      client_id: client.clientId,
      redirect_uri: "https://client.example/callback",
    });
    const refused = await a.get(asked.path, await a.ownerCookie());
    expect(refused.status).toBe(302);
    expect(new URL(refused.headers.get("location")!).searchParams.get("error")).toBe(
      "unauthorized_client",
    );
  }
  // A MIND WITH A SIGNED LOG GETS A MELD TOO, by its client document: the token names the
  // hostname that its documents answered at over TLS as the grant was made, and the id that is
  // the hostname's. Never the id that its key proves: its log is public bytes, so the hostname
  // alone would name that id with no key.
  const keyed = await meldRequest(a.hostname, n.hostname, {
    client_id: `https://${a.hostname}/.well-known/iterate-client`,
  });
  const owner = await n.ownerCookie();
  const consent = await n.get(keyed.path, owner);
  expect(consent.status).toBe(200);
  const page = await consent.text();
  expect(page).toContain(`Let the mind at ${a.hostname} in?`);
  const allowed = await n.allow(page, [owner, cookiesOf(consent)].join("; "));
  expect(allowed.status).toBe(302);
  const code = new URL(allowed.headers.get("location")!);
  expect([code.origin, code.pathname]).toEqual([`https://${a.hostname}`, "/secrets/oauth/callback"]);
  const tokens = await keyed.exchange(n, code.searchParams.get("code")!);
  expect(await mindOfToken(n.env, tokens.access_token)).toEqual({
    principal: { actor: await simpleMindIdOf(a.hostname), kind: "mind", hostname: a.hostname },
    expiresAt: expect.any(Number),
  });
  expect(await simpleMindIdOf(a.hostname)).not.toBe(a.mindId);
  // a keyed mind is a client by its own client document alone: by the simple one's address, none
  const wrongDocument = await meldRequest(a.hostname, n.hostname);
  const refused = await n.get(wrongDocument.path, owner);
  expect(refused.status).toBeGreaterThanOrEqual(300);
  expect(await refused.text()).not.toContain("Let the mind at");
  // a mind's scope with the scope of a person's sign-in is the person's sign-in alone
  const mixed = await meldRequest(n.hostname, a.hostname, { scope: "meld iterate" });
  const mixedPage = await (await a.get(mixed.path, await a.ownerCookie())).text();
  expect(mixedPage).not.toContain("Let the mind at");
});

test("a simple mind answers one unsigned document, takes no record, and a mind with a log answers its client document", async () => {
  const { a, n } = await twoMinds();
  const document = await n.get("/.well-known/iterate");
  expect(document.status).toBe(200);
  expect(await document.json()).toMatchObject({
    version: 2,
    mind: n.mindId,
    hostnames: [n.hostname],
    client_id: `https://${n.hostname}/.well-known/iterate`,
  });
  const posted = await n.serve(
    new Request(`https://${n.hostname}/.well-known/iterate`, { method: "POST", body: "{}" }),
  );
  expect(posted.status).toBe(405);
  expect((await n.get("/.well-known/iterate-client")).status).toBe(404);
  const client = await a.get("/.well-known/iterate-client");
  expect(await client.json()).toMatchObject({
    client_id: `https://${a.hostname}/.well-known/iterate-client`,
    redirect_uris: [
      `https://${a.hostname}/secrets/oauth/callback`,
      `https://${a.hostname}/sign-in/mind/callback`,
    ],
    token_endpoint_auth_method: "none",
  });
  // A's log is as it was
  expect(await (await a.get("/.well-known/iterate")).json()).not.toHaveProperty("version", 2);
});

test("a mind with no key reads who signed a request to it, and still takes no other statement of a mind", async () => {
  const { a, n } = await twoMinds();
  const url = `https://dash.${n.hostname.replace("iterate.", "")}/minds/nudge`;
  const signed = await signedByStack(a.env, {
    mind: n.mindId,
    path: "/",
    type: MIND_FETCH_STATEMENT_TYPE,
    payload: { method: "POST", url },
    expiresInSeconds: 300,
  });
  expect(
    await mindOfSignedRequest(n.env, { statement: statementHeaderOf(signed), method: "POST", url }),
  ).toMatchObject({ principal: { actor: a.mindId, kind: "mind", hostname: a.hostname } });
  // a changed statement is nobody's
  const forged = { ...signed, statement: signed.statement.replace("/minds/nudge", "/minds/x") };
  expect(
    await mindOfSignedRequest(n.env, {
      statement: statementHeaderOf(forged),
      method: "POST",
      url: url.replace("nudge", "x"),
    }),
  ).toEqual({ refused: "the signature is not this key's" });
  // the gate for every other statement of a mind stays: no rule of N lets a mind add events
  expect(await mindSignerOf(n.env, signed)).toEqual({
    refused:
      "this mind's identity lists no working key of its stack yet, so it takes no statement from another mind",
  });
});

test("two minds with no key meld the same way", async () => {
  const { a, n } = await twoMinds({ bothSimple: true });
  const meld = await meldRequest(n.hostname, a.hostname);
  const first = await a.get(meld.path);
  const signIn = new URL(first.headers.get("location")!);
  const started = await a.get(signIn.pathname + signIn.search);
  const atN = new URL(started.headers.get("location")!);
  expect(atN.searchParams.get("client_id")).toBe(`https://${a.hostname}/.well-known/iterate`);
  const owner = await n.ownerCookie();
  const consent = await n.get(atN.pathname + atN.search, owner);
  const allowed = await n.allow(await consent.text(), [owner, cookiesOf(consent)].join("; "));
  const callback = new URL(allowed.headers.get("location")!);
  const back = await a.get(callback.pathname + callback.search, cookieOf(started));
  const session = back.headers
    .getSetCookie()
    .map((set) => set.split(";")[0]!)
    .filter((set) => !set.endsWith("="))
    .join("; ");
  const granted = await a.get(meld.path, session);
  const tokens = await meld.exchange(
    a,
    new URL(granted.headers.get("location")!).searchParams.get("code")!,
  );
  expect(await mindOfToken(a.env, tokens.access_token)).toMatchObject({
    principal: { actor: n.mindId, kind: "mind", hostname: n.hostname },
  });
});

const cookieOf = (answer: Response) => (answer.headers.get("set-cookie") || "").split(";")[0]!;
const cookiesOf = (answer: Response) =>
  answer.headers
    .getSetCookie()
    .map((set) => set.split(";")[0]!)
    .join("; ");

type Mind = Awaited<ReturnType<typeof mind>>;

/** The authorization request of N's vault for a meld with A, and the vault's exchange. */
async function meldRequest(from: string, to: string, change: Record<string, string> = {}) {
  const verifier = generateRandomCodeVerifier();
  const query = {
    response_type: "code",
    client_id: `https://${from}/.well-known/iterate`,
    redirect_uri: `https://${from}/secrets/oauth/callback`,
    scope: "meld",
    resource: `https://${to}/api`,
    state: "s",
    code_challenge: await calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    ...change,
  };
  const Tokens = z.object({ access_token: z.string(), refresh_token: z.string().optional() });
  const token = async (at: Mind, body: Record<string, string>) => {
    const answer = await at.serve(
      new Request(`https://${to}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: query.client_id, resource: query.resource, ...body }),
      }),
    );
    return Tokens.parse(await answer.json());
  };
  return {
    path: `/oauth2/auth?${new URLSearchParams(query)}`,
    exchange: (at: Mind, code: string) =>
      token(at, {
        grant_type: "authorization_code",
        code,
        redirect_uri: query.redirect_uri,
        code_verifier: verifier,
      }),
    refresh: (at: Mind, refreshToken: string) =>
      token(at, { grant_type: "refresh_token", refresh_token: refreshToken }),
  };
}

/** N, a new mind with no key, and A: with a signed log, or with no key too. */
async function twoMinds({ bothSimple = false } = {}) {
  worlds += 1;
  const a = await mind(`iterate.meld-a${worlds}.net`, `meld-a${worlds}.net`, bothSimple);
  const n = await mind(`iterate.meld-n${worlds}.net`, `meld-n${worlds}.net`, true);
  // the Worker's flag, with which the OAuth library reads a client's document by its address
  vi.stubGlobal("Cloudflare", { compatibilityFlags: { global_fetch_strictly_public: true } });
  vi.stubGlobal("fetch", async (input: Request | string, init?: RequestInit) => {
    const request = new Request(input, init);
    const { hostname } = new URL(request.url);
    if (hostname === a.hostname) return a.serve(request);
    if (hostname === n.hostname) return n.serve(request);
    return new Response("no such host", { status: 500 });
  });
  return { a, n };
}

async function mind(hostname: string, zone: string, simple: boolean) {
  const log = simple ? null : await newIdentityLog([hostname]);
  const mindId = log ? log.mind : await simpleMindIdOf(hostname);
  const { env, db } = sqliteStack({
    mindId,
    controlPlaneHostname: hostname,
    zones: [zone],
    ...(simple && { identity: "simple" as const }),
  });
  if (log) {
    const intake = (signed: unknown) =>
      identityIntakeResponse(
        env,
        new Request(`https://${hostname}/.well-known/iterate`, {
          method: "POST",
          body: JSON.stringify(signed),
        }),
      );
    await intake(log.genesis);
    const { publicKey } = (await (await stackKeyResponse(env)).json()) as { publicKey: string };
    await intake(
      await log.next(log.genesis, {
        workingKeys: [
          { signs: "raw", algorithm: "ML-DSA-65", publicKey, label: "stack", purpose: "statements" },
        ],
      }),
    );
  }
  const serve = (request: Request) => authResponse(request, env, ctx);
  const passkeyOf = (userId: string) =>
    env.DB.prepare(
      `insert into keys (id, user_id, public_key, format, label, added_via, added_by, added_at)
       values ('key-1', ?1, 'a-public-key', 'webauthn', 'a passkey', 'keys-page', ?1, 1)
       on conflict do nothing`,
    )
      .bind(userId)
      .run();
  return {
    hostname,
    mindId,
    env,
    db,
    serve,
    passkeyOf,
    get: (path: string, cookie = "") =>
      serve(new Request(`https://${hostname}${path}`, { headers: { cookie } })),
    /** The Allow press on the consent page `page`. */
    allow: (page: string, cookie: string) =>
      serve(
        new Request(`https://${hostname}/oauth2/auth`, {
          method: "POST",
          headers: { origin: `https://${hostname}`, cookie },
          body: new URLSearchParams({
            handle: /name="handle" value="([^"]+)"/.exec(page)?.[1] || "",
            decision: "allow",
          }),
        }),
      ),
    /** The owner, or the member `email`, signed in with a live passkey: a member's session. */
    ownerCookie: async (email = OWNER) => {
      const owner = await userOf(env.DB, email);
      await passkeyOf(owner.id);
      const { setCookie } = await sessionCookie(
        env,
        new Request(`https://${hostname}`),
        owner,
        "key-1",
      );
      return setCookie.split(";")[0]!;
    },
    /** A token of a grant made here with `props`, as the consent's approval makes one. */
    grant: async (input: {
      userId: string;
      scope: string[];
      clientId: string;
      props: Record<string, unknown>;
    }) => {
      const verifier = generateRandomCodeVerifier();
      const redirectUri = new URL(input.clientId).origin + "/sign-in/mind/callback";
      const helpers = oauthHelpers(env);
      const { redirectTo } = await helpers.completeAuthorization({
        request: {
          responseType: "code",
          clientId: input.clientId,
          redirectUri,
          scope: input.scope,
          state: "s",
          codeChallenge: await calculatePKCECodeChallenge(verifier),
          codeChallengeMethod: "S256",
          resource: `https://${hostname}/api`,
        },
        userId: input.userId,
        metadata: {},
        scope: input.scope,
        props: input.props,
      });
      const answer = await serve(
        new Request(`https://${hostname}/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: new URL(redirectTo).searchParams.get("code")!,
            redirect_uri: redirectUri,
            client_id: input.clientId,
            code_verifier: verifier,
            resource: `https://${hostname}/api`,
          }),
        }),
      );
      return z.object({ access_token: z.string() }).parse(await answer.json()).access_token;
    },
  };
}
