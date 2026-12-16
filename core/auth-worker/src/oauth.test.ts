import { OAuthAuthorizationServer } from "@cloudflare/workers-oauth-provider";
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from "oauth4webapi";
import { expect, test, vi } from "vitest";
import * as v from "valibot";
import { authorizeResponse } from "./authorize.ts";
import { cookieOf } from "./cookies.ts";
import { CALLBACK_PATH as GADGET_CALLBACK_PATH } from "./gadget/protocol.ts";
import type { Env } from "./env.ts";
import {
  AUTHORIZE_ENDPOINT,
  CLIENT_REGISTRATION_ENDPOINT,
  externalIdentityResourceOf,
  grantedScopes,
  grantLifetimeOf,
  type GrantProps,
  identityResourceOf,
  mindHostResourceOf,
  mindOfToken,
  oauthHelpers,
  sessionsByClientOf,
  TOKEN_ENDPOINT,
  tokenEndpointResponse,
} from "./oauth.ts";
import { configVars } from "./test-support/index.ts";
import { authResponse } from "./http.ts";
import { whoIs } from "./who-is.ts";

const NOW = Date.UTC(2026, 10, 12);
const DAY_MS = 24 * 3600_000;
const person = { userId: "user_1", email: "member@example.com", method: "passkey" } as const;
const letIn = { reason: "a deploy", clientName: "the installer" };

test("a sign-in has no end date: a refresh years on gets an hour's token, and the library's idle limit alone ends it", () => {
  for (const now of [NOW, NOW + 3 * 365 * DAY_MS]) {
    expect(grantLifetimeOf(person, { refresh: true, host: false, now })).toEqual({
      accessTokenTTL: 3600,
    });
    expect(grantLifetimeOf(person, { refresh: false, host: true, now })).toEqual({
      accessTokenTTL: 24 * 3600,
    });
  }
});

test("being let in keeps its end: one token for the time asked for, no refresh, and nothing past the deadline", () => {
  const grant: GrantProps = { ...person, deadline: NOW + 900_000, letIn };
  expect(grantLifetimeOf(grant, { refresh: false, host: false, now: NOW })).toEqual({
    accessTokenTTL: 900,
    refreshTokenTTL: 900,
  });
  expect(grantLifetimeOf(grant, { refresh: true, host: false, now: NOW })).toBe(
    "let_in_no_refresh",
  );
  expect(grantLifetimeOf(grant, { refresh: false, host: false, now: NOW + 900_000 })).toBe(
    "deadline_passed",
  );
  expect(grantLifetimeOf({ ...person, letIn }, { refresh: false, host: false, now: NOW })).toBe(
    "deadline_passed",
  );
});

test.for([
  ["the API's own scope", ["iterate"], false, ["iterate"]],
  ["no scope at all", [], false, ["iterate"]],
  // the Codex CLI asks for every scope in the server's metadata
  ["every scope the metadata lists", ["iterate", "identity"], false, ["iterate"]],
  ["another scope only", ["identity"], false, null],
  ["a mind hostname's own scope", ["identity"], true, ["identity"]],
  ["every scope, for a mind hostname", ["iterate", "identity"], true, ["identity"]],
  ["the API's scope only, for a mind hostname", ["iterate"], true, null],
] as const)(
  "a request for %s is granted the resource's one scope, or refused",
  ([, requested, host, granted]) => {
    expect(grantedScopes(requested, host)).toEqual(granted);
  },
);

test("any hostname of any zone of the mind is a resource, but the control-plane hostname", () => {
  const config = {
    controlPlaneHostname: "iterate.example.com",
    zones: ["example.com", "second.example"],
  };
  const host = (resource: string) => mindHostResourceOf(config, resource);
  expect([
    host("https://guestbook.example.com"),
    host("https://example.com"),
    host("https://second.example"),
    host("https://shop.second.example"),
  ]).toEqual([
    "https://guestbook.example.com",
    "https://example.com",
    "https://second.example",
    "https://shop.second.example",
  ]);
  expect([
    // the issuer's own origin
    host("https://iterate.example.com"),
    host("https://elsewhere.test"),
    // another domain that only ends with the same letters
    host("https://notsecond.example"),
    host("http://shop.second.example"),
    host("https://shop.second.example:8443"),
    host("https://shop.second.example/path"),
  ]).toEqual([null, null, null, null, null, null]);
});

test("a person signs in on a hostname of the mind's second zone: its token is for that host", async () => {
  const stack = stackOf({ zones: ["example.com", "second.example"] });
  const host = "https://shop.second.example";
  const { answer } = await exchanged(stack, host, owner);
  const { access_token: token } = v.parse(TokenAnswer, await answer.json());
  expect(await whoIs(stack, token, host)).toMatchObject({
    principal: { actor: owner.userId, email: OWNER },
    member: true,
  });
  // a token is for one resource
  expect(await whoIs(stack, token, HOST)).toBeNull();
});

test("a code for a mind hostname is taken only when the token request names the resource too, as RFC 8707 says", async () => {
  const stack = stackOf({ zones: ["example.com"] });
  // the vault's client before the fix: the authorization request named the resource, the token
  // request did not, so the stack's default server took the code and did not know it
  const withoutResource = async (request: Request) => {
    const form = new URLSearchParams(await request.text());
    form.delete("resource");
    return tokenEndpointResponse(stack, tokenRequest(Object.fromEntries(form)), ctx);
  };
  const refused = await exchanged(stack, HOST, owner, "app", withoutResource);
  expect(refused.answer).toMatchObject({ status: 400 });
  const taken = await exchanged(stack, HOST, owner);
  expect(taken.answer).toMatchObject({ status: 200 });
  const { access_token: token } = v.parse(TokenAnswer, await taken.answer.json());
  expect(await whoIs(stack, token, HOST)).toMatchObject({ member: true });
});

// A grant keeps no way of sign-in: a passkey's session alone gets one (./authorize.ts
// `grantRefusal`). What it is to the stack is its address's membership, asked at every use.
test("a grant acts as a member while its address is a member's", async () => {
  const stack = stackOf();
  expect(await standingIn(stack, await granted(stack, owner, "gadget"))).toEqual({
    host: expect.objectContaining({ member: true }),
    api: expect.objectContaining({ member: true }),
    refreshed: 200,
  });
});

test("a grant acts as no member once its address is no member's: a host's token says so, and the API's is nobody's", async () => {
  const kv = new Map<string, string>();
  const before = stackOf({}, kv);
  const held = await granted(before, owner, "app");
  // `whoIs` alone, so the refresh below spends a refresh token that no refresh spent before
  expect(await whoIs(before, held.api!.tokens.access_token, API)).toMatchObject({ member: true });
  const removed = stackOf({ ownerEmails: ["someone@elsewhere.test"] }, kv);
  expect(await standingIn(removed, held)).toEqual({
    host: expect.objectContaining({ member: false }),
    api: null,
    refreshed: 400,
  });
});

// A person whom a mailed code signed in was no member then. Their grant is for a mind hostname
// alone, and never a member's: an address that becomes a member's later gives it nothing.
test("a grant of a person whom a mailed code signed in is never a member's, though its address is a member's now", async () => {
  const stack = stackOf();
  // as ./authorize.ts writes it
  const mailed = { ...owner, method: "email", standingByMethod: true } as const;
  const host = await exchanged(stack, HOST, mailed);
  const token = v.parse(TokenAnswer, await host.answer.json()).access_token;
  // the token says how its person signed in, which the boundary stamps on the person
  expect(await whoIs(stack, token, HOST)).toMatchObject({
    principal: { email: OWNER },
    member: false,
    method: "email",
  });
  expect((await exchanged(stack, API, mailed)).answer).toMatchObject({ status: 400 });
});

test("a grant for the API is refused to an address that is no member's", async () => {
  const stack = stackOf();
  const stranger = {
    userId: "user_stranger",
    email: "stranger@elsewhere.test",
    method: "passkey",
  } as const;
  expect((await exchanged(stack, API, stranger)).answer).toMatchObject({ status: 400 });
});

test.for([
  { name: "an unknown method", props: { method: "google", standingByMethod: true } },
  { name: "an unknown field", props: { via: "another issuer" } },
])(
  "a stored grant with $name is no grant: its access token is nobody's, and its refresh is refused",
  async ({ props }) => {
    const kv = new Map<string, string>();
    const stack = stackOf({}, kv);
    const lenient = new OAuthAuthorizationServer<Env>({
      issuer: ISSUER,
      resources: [API, `${ISSUER}/mcp`, HOST],
      authorizeEndpoint: AUTHORIZE_ENDPOINT,
      tokenEndpoint: TOKEN_ENDPOINT,
      clientRegistrationEndpoint: CLIENT_REGISTRATION_ENDPOINT,
      scopesSupported: ["iterate", "identity"],
    });
    for (const resource of [HOST, API]) {
      const stored = { ...owner, ...props } as unknown as GrantProps;
      const held = await exchanged(stack, resource, stored, "app", (request) =>
        lenient.fetch(request, stack, ctx),
      );
      const tokens = v.parse(TokenAnswer, await held.answer.json());
      expect(await lenient.validateToken(resource, tokens.access_token, stack)).toMatchObject({
        userId: owner.userId,
      });
      expect(await whoIs(stack, tokens.access_token, resource)).toBeNull();
      const refreshed = await tokenAnswer(stack, {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: held.clientId,
        resource,
      });
      expect(refreshed).toMatchObject({ status: 400 });
    }
  },
);

const OWNER = "owner@elsewhere.test";
const owner = { userId: "user_owner", email: OWNER, method: "passkey" } as const;
const ISSUER = "https://iterate.example.com";
const API = `${ISSUER}/api`;
const HOST = "https://guestbook.example.com";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const TokenAnswer = v.object({ access_token: v.string(), refresh_token: v.string() });

/** A stack whose owner is `OWNER`, with `config` over that, the OAuth library's store in `kv`, and
 *  a database in which nobody was added and nobody is blocked. */
function stackOf(config: Parameters<typeof configVars>[0] = {}, kv = new Map<string, string>()): Env {
  return {
    ...configVars({ ownerEmails: [OWNER], ...config }),
    OAUTH_KV: {
      get: async (key: string, type?: unknown) => {
        const kept = kv.get(key) ?? null;
        const json = type === "json" || (type as { type?: string } | undefined)?.type === "json";
        return kept && json ? JSON.parse(kept) : kept;
      },
      put: async (key: string, value: string) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
        keys: [...kv.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      }),
    },
    DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) },
    // the cast: a token's checks read these bindings and no other
  } as unknown as Env;
}

/** A grant of `resource` with `props`, for a client that may refresh, and the token endpoint's
 *  answer for its code. A gadget's client is the one ./gadget/start.ts registers: its one
 *  redirect is the gadget callback. */
async function exchanged(
  stack: Env,
  resource: string,
  props: GrantProps,
  client: "app" | "gadget" = "app",
  /** The token endpoint that takes the code: the stack's own, or another server's on its store. */
  tokenEndpoint: (request: Request) => Promise<Response> = (request) =>
    tokenEndpointResponse(stack, request, ctx),
  metadata: Record<string, string> = { clientName: "a client" },
) {
  const hostResource = resource === API ? null : resource;
  const helpers = oauthHelpers(stack, hostResource);
  const redirectUri =
    client === "gadget" ? `${ISSUER}${GADGET_CALLBACK_PATH}` : "http://127.0.0.1:7777/callback";
  const { clientId } = await helpers.createClient({
    redirectUris: [redirectUri],
    tokenEndpointAuthMethod: "none",
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
  });
  const verifier = generateRandomCodeVerifier();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    resource,
    scope: hostResource ? "identity" : "iterate",
    code_challenge: await calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
  const request = await helpers.parseAuthRequest(new Request(`${ISSUER}/oauth2/auth?${query}`));
  const { redirectTo } = await helpers.completeAuthorization({
    request,
    userId: props.userId,
    metadata,
    scope: request.scope,
    revokeExistingGrants: false,
    props,
  });
  const answer = await tokenEndpoint(
    tokenRequest({
      grant_type: "authorization_code",
      code: new URL(redirectTo).searchParams.get("code")!,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource,
    }),
  );
  return { answer, clientId };
}

/** Grants of `props` for a mind hostname, by the app's client, and for the API, by `client`, with
 *  their tokens. `api` is null when the stack refused the API grant's code. */
async function granted(stack: Env, props: GrantProps, client: "app" | "gadget") {
  const host = await exchanged(stack, HOST, props);
  const api = await exchanged(stack, API, props, client);
  return {
    host: v.parse(TokenAnswer, await host.answer.json()),
    api: api.answer.ok
      ? { tokens: v.parse(TokenAnswer, await api.answer.json()), clientId: api.clientId }
      : null,
  };
}

/** What `stack` makes of grants now: `whoIs` of each token, and the status of a refresh of the API
 *  grant. Both API answers are null when the API grant has no token. */
async function standingIn(stack: Env, { host, api }: Awaited<ReturnType<typeof granted>>) {
  return {
    host: await whoIs(stack, host.access_token, HOST),
    api: api && (await whoIs(stack, api.tokens.access_token, API)),
    refreshed:
      api &&
      (
        await tokenAnswer(stack, {
          grant_type: "refresh_token",
          refresh_token: api.tokens.refresh_token,
          client_id: api.clientId,
          resource: API,
        })
      ).status,
  };
}

const tokenRequest = (form: Record<string, string>) =>
  new Request(`${ISSUER}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });

const tokenAnswer = (stack: Env, form: Record<string, string>) =>
  tokenEndpointResponse(stack, tokenRequest(form), ctx);

test("external origins (Clerk mode) get origin-scoped identity tokens + CORS /oauth2/userinfo, never API scope", async () => {
  const config = { controlPlaneHostname: "iterate.example.com", zones: ["example.com"] };
  expect(externalIdentityResourceOf(config, "https://cool-app.vercel.app")).toBe(
    "https://cool-app.vercel.app",
  );
  expect(externalIdentityResourceOf(config, "http://localhost:4321")).toBe("http://localhost:4321");
  expect(externalIdentityResourceOf(config, "http://127.0.0.1:4321")).toBe("http://127.0.0.1:4321");
  expect(externalIdentityResourceOf(config, "http://insecure.example")).toBeNull();
  expect(externalIdentityResourceOf(config, "https://iterate.example.com")).toBeNull();
  expect(externalIdentityResourceOf(config, "https://guestbook.example.com")).toBeNull();
  expect(identityResourceOf(config, "https://cool-app.vercel.app")).toBe("https://cool-app.vercel.app");

  const stack = stackOf();
  const externalOrigin = "https://cool-app.vercel.app";
  const tokenRes = v.parse(
    TokenAnswer,
    await (
      await exchanged(stack, externalOrigin, {
        userId: "user_ext",
        email: "ada@external.test",
        method: "email",
        standingByMethod: true,
      })
    ).answer.json(),
  );

  // Validates for its own external origin, never for the mind's API or another origin
  expect(await whoIs(stack, tokenRes.access_token, externalOrigin)).toMatchObject({
    principal: { actor: "user_ext", email: "ada@external.test" },
    member: false,
    method: "email",
  });
  expect(await whoIs(stack, tokenRes.access_token, `${ISSUER}/api`)).toBeNull();
  expect(await whoIs(stack, tokenRes.access_token, "https://evil.example")).toBeNull();

  // /oauth2/userinfo reflects CORS only for the matching external Origin
  const infoRes = await authResponse(
    new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokenRes.access_token}`, origin: externalOrigin },
    }),
    stack,
    ctx,
  );
  expect(infoRes.status).toBe(200);
  expect(infoRes.headers.get("access-control-allow-origin")).toBe(externalOrigin);
  expect(await infoRes.json()).toMatchObject({
    sub: "user_ext",
    email: "ada@external.test",
    member: false,
    resource: externalOrigin,
  });

  // Cross-origin request from another origin gets 401 (token bound to cool-app) and never CORS-reflects for another resource
  const evilRes = await authResponse(
    new Request(`${ISSUER}/oauth2/userinfo`, {
      headers: { authorization: `Bearer ${tokenRes.access_token}`, origin: "https://evil.example" },
    }),
    stack,
    ctx,
  );
  expect(evilRes.status).toBe(401);

  const evilForVictim = await authResponse(
    new Request(`${ISSUER}/oauth2/userinfo?resource=${encodeURIComponent(externalOrigin)}`, {
      headers: { authorization: `Bearer ${tokenRes.access_token}`, origin: "https://evil.example" },
    }),
    stack,
    ctx,
  );
  expect(evilForVictim.headers.get("access-control-allow-origin")).toBeNull();
});

test("blocked non-member loses access immediately in whoIs/tokenIdentity", async () => {
  let blocked = false;
  const kv = new Map<string, string>();
  const stack = {
    ...stackOf({}, kv),
    DB: {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () => (sql.includes("from blocked") && blocked ? { 1: 1 } : null),
        }),
      }),
    },
  } as unknown as Env;
  const cust = v.parse(
    TokenAnswer,
    await (
      await exchanged(stack, HOST, {
        userId: "user_cust",
        email: "customer@buyers.test",
        method: "email",
        standingByMethod: true,
      })
    ).answer.json(),
  );
  expect(await whoIs(stack, cust.access_token, HOST)).toMatchObject({ member: false });
  blocked = true;
  expect(await whoIs(stack, cust.access_token, HOST)).toBeNull();
});

test("zero-consent redirect applies to declared same-zone for:members apps on exact root redirect; public, subpath, cross-site, and external apps show consent", async () => {
  const kv = new Map<string, string>();
  const now = Date.now();
  const stack = {
    ...stackOf({}, kv),
    DB: {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () =>
            sql.includes("from browser_sessions")
              ? { method: "passkey", last_seen_at: now, expires_at: now + 3_600_000 }
              : null,
        }),
      }),
    },
  } as unknown as Env;

  // Cache mind mark + app descriptions: view.example.com is `for: "members"`, guestbook is public
  await stack.OAUTH_KV.put(
    "iterate-mind-mark",
    JSON.stringify({ icon: null, home: null, askAfter: now + 60_000 }),
  );
  await stack.OAUTH_KV.put(
    "iterate-app-description:view.example.com",
    JSON.stringify({ name: "View", icon: null, members: true, signIn: ["passkey"], askAfter: now + 60_000 }),
  );
  await stack.OAUTH_KV.put(
    "iterate-app-description:guestbook.example.com",
    JSON.stringify({ name: "Guestbook", icon: null, members: false, signIn: ["email", "passkey"], askAfter: now + 60_000 }),
  );

  const rawCookie = (await cookieOf(stack, { id: owner.userId, email: OWNER }, "sess_1", 3600)).split(";")[0]!;
  const helpers = oauthHelpers(stack);
  const askAuth = async (
    redirectUri: string,
    resource: string,
    scope: string,
    extraHeaders: Record<string, string> = {},
  ) => {
    const { clientId } = await helpers.createClient({
      clientName: "Test App",
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
    });
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource,
      scope,
      state: "st_1",
      code_challenge: await calculatePKCECodeChallenge(generateRandomCodeVerifier()),
      code_challenge_method: "S256",
    });
    return authorizeResponse(
      stack,
      new Request(`${ISSUER}/oauth2/auth?${query}`, {
        headers: { cookie: rawCookie, ...extraHeaders },
      }),
    );
  };

  // 1. Declared same-zone `for: "members"` app at exact root redirect -> instant 302 with code
  const autoMember = await askAuth("https://view.example.com/", API, "iterate");
  expect(autoMember.status).toBe(302);
  const autoLoc = new URL(autoMember.headers.get("location")!);
  expect(autoLoc.origin + autoLoc.pathname).toBe("https://view.example.com/");
  expect(autoLoc.searchParams.get("code")).toBeTruthy();

  // 2. Public same-zone host (`members: false`) requesting API -> consent page (200 HTML)
  const pubHost = await askAuth("https://guestbook.example.com/", API, "iterate");
  expect(pubHost.status).toBe(200);
  expect(await pubHost.text()).toContain('name="decision" value="allow"');

  // 3. Same-zone `for: "members"` app with subpath redirect OR cross-site -> consent page (200)
  const subpath = await askAuth("https://view.example.com/callback", API, "iterate");
  expect(subpath.status).toBe(200);
  const crossSite = await askAuth("https://view.example.com/", API, "iterate", {
    "sec-fetch-site": "cross-site",
  });
  expect(crossSite.status).toBe(200);

  // 4. External host requesting API -> consent page (200)
  const extHost = await askAuth("https://evil.outside.test/", API, "iterate");
  expect(extHost.status).toBe(200);

  // 5. Same-zone host `scope=identity` with mismatched redirect_uri origin -> invalid_request redirect
  const mismatch = await askAuth("https://other.example.com/", HOST, "identity");
  expect(mismatch.status).toBe(302);
  expect(new URL(mismatch.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

  // 6. A non-member asking for the API -> the not-member page, answered 200: a browser's sign-in
  // window (Chrome's launchWebAuthFlow) closes on a 4xx, and the page's "Use another account" is the way on
  const stranger = { id: "user_stranger", email: "stranger@elsewhere.test" };
  const strangerCookie = (await cookieOf(stack, stranger, "sess_2", 3600)).split(";")[0]!;
  const notMember = await askAuth("https://view.example.com/", API, "iterate", { cookie: strangerCookie });
  expect(notMember.status).toBe(200);
  expect(await notMember.text()).toContain("is not a member of");
});

test("fixed origin client completes PKCE code exchange & refresh without /oauth2/register and rejects other redirect_uris", async () => {
  const kv = new Map<string, string>();
  const now = Date.now();
  const stack = {
    ...stackOf({}, kv),
    DB: {
      prepare: (sql: string) => ({
        bind: () => ({
          first: async () =>
            sql.includes("from browser_sessions")
              ? { method: "passkey", last_seen_at: now, expires_at: now + 3_600_000 }
              : null,
        }),
      }),
    },
  } as unknown as Env;
  await stack.OAUTH_KV.put(
    "iterate-mind-mark",
    JSON.stringify({ icon: null, home: null, askAfter: now + 60_000 }),
  );
  await stack.OAUTH_KV.put(
    "iterate-app-description:view.example.com",
    JSON.stringify({
      name: "Viewer",
      icon: null,
      members: true,
      signIn: ["passkey"],
      askAfter: now + 60_000,
    }),
  );
  const rawCookie = (await cookieOf(stack, { id: owner.userId, email: OWNER }, "sess_orig", 3600)).split(
    ";",
  )[0]!;
  const origin = "https://view.example.com";
  const verifier = generateRandomCodeVerifier();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: origin,
    redirect_uri: `${origin}/`,
    resource: API,
    scope: "iterate",
    state: "st_origin",
    code_challenge: await calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
  });
  const authRes = await authorizeResponse(
    stack,
    new Request(`${ISSUER}/oauth2/auth?${query}`, { headers: { cookie: rawCookie } }),
  );
  expect(authRes.status).toBe(302);
  const code = new URL(authRes.headers.get("location")!).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await tokenEndpointResponse(
    stack,
    new Request(`${ISSUER}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: origin,
        redirect_uri: `${origin}/`,
        code: code!,
        code_verifier: verifier,
        resource: API,
      }),
    }),
    {} as ExecutionContext,
  );
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token?: string; refresh_token?: string };
  expect(tokens.access_token).toBeTruthy();
  expect(tokens.refresh_token).toBeTruthy();

  // Refresh also works with the fixed origin client (no KV client row ever written)
  expect([...kv.keys()].filter((k) => k.startsWith("client:"))).toEqual([]);
  const refreshRes = await tokenEndpointResponse(
    stack,
    new Request(`${ISSUER}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: origin,
        refresh_token: tokens.refresh_token!,
        resource: API,
      }),
    }),
    {} as ExecutionContext,
  );
  expect(refreshRes.status).toBe(200);
  expect(((await refreshRes.json()) as { access_token?: string }).access_token).toBeTruthy();

  // Mismatched redirect_uri (other origin or subpath) is refused by the fixed origin client
  for (const badRedirect of ["https://evil.example.com/", `${origin}/subpath`]) {
    const badQuery = new URLSearchParams({
      response_type: "code",
      client_id: origin,
      redirect_uri: badRedirect,
      resource: API,
      scope: "iterate",
      state: "st_bad",
      code_challenge: await calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    const badRes = await authorizeResponse(
      stack,
      new Request(`${ISSUER}/oauth2/auth?${badQuery}`, { headers: { cookie: rawCookie } }),
    );
    expect(badRes.status).toBe(400);
  }
});

test("a meld token names its mind by the id that the mind proved, not by its hostname's simple id", async () => {
  const stack = stackOf();
  // a mind that publishes a signed log: its id is no hash of its hostname
  const clientMind = { id: "d2".repeat(32), hostname: "iterate.signed.test", for: "meld" } as const;
  const { answer } = await exchanged(stack, API, { ...owner, clientMind });
  const { access_token: token } = v.parse(TokenAnswer, await answer.json());
  expect(await mindOfToken(stack, token)).toMatchObject({
    principal: { actor: clientMind.id, kind: "mind", hostname: clientMind.hostname },
  });
});

test("only app-associated issuers publish view links for the native app", async () => {
  const path = "/.well-known/apple-app-site-association";
  for (const zone of ["iterate.com", "garple.com", "templestein.family"]) {
    const hostname = "iterate." + zone;
    const stack = stackOf({ zones: [zone], controlPlaneHostname: hostname });
    const get = (method: string) => authResponse(new Request("https://" + hostname + path, { method }), stack, ctx);
    const doc = await get("GET");
    expect(doc.status).toBe(200);
    expect(doc.headers.get("content-type")).toBe("application/json");
    expect(await doc.json()).toEqual({ applinks: { details: [{
      appIDs: ["383MMMT8UG.com.iterate.app"],
      components: [{ "/": "/", "#": "*&bare=*", exclude: true }, { "/": "/", "#": "name=/*" }],
    }] } });
    expect((await get("HEAD")).body).toBeNull();
    expect((await get("POST")).status).toBe(405);
  }
  expect((await authResponse(new Request(ISSUER + path), stackOf(), ctx)).status).toBe(404);
});

test("iOS metadata and return are served on this issuer alone, with a fixed app callback", async () => {
  const stack = stackOf();
  const serve = (url: string, method = "GET") => authResponse(new Request(url, { method }), stack, ctx);
  const doc = await serve(`${ISSUER}/ios/client.json`);
  expect(doc.status).toBe(200);
  expect(await doc.json()).toEqual({
    client_id: `${ISSUER}/ios/client.json`,
    client_name: "iterate for iPhone",
    redirect_uris: [`${ISSUER}/ios/return`],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  for (const path of ["/ios/client.json", "/ios/return"]) {
    expect((await serve("https://elsewhere.example" + path)).status).toBe(404);
    expect((await serve(ISSUER + path, "POST")).status).toBe(405);
  }
  const back = (query: string) => serve(`${ISSUER}/ios/return?${query}`);
  const declined = await back(`iss=${ISSUER}&state=a%2Bb&error=access_denied&next=elsewhere&extra=x`);
  expect(declined.status).toBe(303);
  expect(declined.headers.get("cache-control")).toBe("no-store");
  expect(declined.headers.get("referrer-policy")).toBe("no-referrer");
  const dest = new URL(declined.headers.get("location")!);
  expect(dest.href.split("?")[0]).toBe("com.iterate.app://oauth");
  expect(Object.fromEntries(dest.searchParams)).toEqual({
    iss: ISSUER, state: "a+b", error: "access_denied",
  });
  for (const query of [
    "code=a&state=b", "iss=https://other.example&code=a&state=b",
    `iss=${ISSUER}&code=a`, `iss=${ISSUER}&state=b`, `iss=${ISSUER}&state=b&code=a&code=c`,
    `iss=${ISSUER}&state=b&code=a&error=failed`, `iss=${ISSUER}&state=b&code=a&state=c`,
  ]) {
    const refused = await back(query);
    expect(refused.status).toBe(400);
    expect(refused.headers.has("location")).toBe(false);
  }
});

const gadgetHost = "https://gadgets.example.com";
test("only a stored gadget grant with a local retired logo can use its confirmed model photo", async () => {
  const stack = stackOf();
  const oldLogo = gadgetHost + "/device-images/previous.png";
  const current = { id: "voice-unit", name: "Voice", target: "voice", image: "/gadget-images/current.jpg" };
  const get = vi.fn(async () => Response.json({ version: 1, gadgets: [current] }));
  vi.stubGlobal("fetch", get);
  try {
    for (const [kind, logoUri, fields, accepted] of [
      ["app", oldLogo, { deviceModel: "voice" }, false],
      ["gadget", "https://other.example.com/device-images/previous.png", { deviceModel: "voice" }, false],
      ["gadget", gadgetHost + ".foreign.example/device-images/previous.png", { deviceModel: "voice" }, false],
      ["gadget", oldLogo + "?tag=private", { deviceModel: "voice" }, false],
      ["gadget", oldLogo, { gadgetModel: "voice" }, false],
      ["gadget", oldLogo, {}, false],
      ["gadget", oldLogo, { deviceModel: "unknown" }, false],
      ["gadget", oldLogo, { deviceModel: "voice" }, true],
    ] as const) {
      const { clientId } = await exchanged(stack, API, owner, kind, undefined, {
        clientName: "Voice", logoUri, ...fields,
      });
      const clients = await sessionsByClientOf(stack, owner.userId, "all");
      const client = clients.find((row) => row.clientId === clientId)!;
      expect(client.gadget).toBe(kind === "gadget");
      expect(client.gadgetPhoto).toEqual(
        accepted ? { origin: gadgetHost, href: gadgetHost + current.image } : undefined,
      );
      if (accepted) expect(client.logoUri).toBeUndefined();
    }
    expect(get).toHaveBeenCalledExactlyOnceWith(
      gadgetHost + "/gadgets/catalog.json", expect.objectContaining({ redirect: "manual" }),
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

const setupId = "abcd1234-1111-4111-8111-111111111111.json";
const oldSetup = gadgetHost + "/devices/voice/clients/" + setupId;
const oldCode = "https://gadgets.iterate.com/device-code/clients/example.com.json";
test.each([
  ["current iOS", ISSUER + "/ios/client.json", ISSUER + "/ios/return"],
  ["previous iOS", "https://app.iterate.com/ios/client.json", "https://app.iterate.com/ios/return"],
  ["current installer", gadgetHost + "/gadgets/voice/clients/" + setupId, gadgetHost + "/gadgets/voice/mind"],
  ["current sound setup", gadgetHost + "/gadget-code/clients/example.com.json", ISSUER + GADGET_CALLBACK_PATH],
  ["previous installer", oldSetup, gadgetHost + "/devices/voice/mind"],
  ["previous sound setup", oldCode, ISSUER + GADGET_CALLBACK_PATH],
] as const)(
  "%s client renews using its exact public identity",
  async (version, client, redirect) => {
    const stack = stackOf();
    const previous = version.startsWith("previous");
    const requests: string[] = [];
    let published = true;
    vi.stubGlobal("Cloudflare", { compatibilityFlags: { global_fetch_strictly_public: true } });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const request = new Request(input);
      requests.push(request.url);
      if (request.url === ISSUER + "/ios/client.json") return authResponse(request, stack, ctx);
      // Retired metadata is available only while creating a pre-migration grant.
      if (published && request.url === client)
        return Response.json({
          client_id: client,
          client_name: version,
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        });
      throw new Error("No other host is available");
    });
    try {
      const helpers = oauthHelpers(stack);
      const verifier = generateRandomCodeVerifier();
      const query = new URLSearchParams({
        response_type: "code",
        client_id: client,
        redirect_uri: redirect,
        state: "my-state",
        resource: API,
        scope: "iterate",
        code_challenge_method: "S256",
        code_challenge: await calculatePKCECodeChallenge(verifier),
      });
      const parse = () => helpers.parseAuthRequest(new Request(`${ISSUER}/oauth2/auth?${query}`));
      const { redirectTo } = await helpers.completeAuthorization({
        request: await parse(),
        userId: owner.userId,
        metadata: { clientName: version },
        scope: ["iterate"],
        revokeExistingGrants: false,
        props: owner,
      });
      expect(redirectTo.split("?")[0]).toBe(redirect);
      let callback = new URL(redirectTo);
      if (version === "current iOS") {
        const response = await authResponse(new Request(redirectTo), stack, ctx);
        expect(response.status).toBe(303);
        callback = new URL(response.headers.get("location")!);
        expect(callback.href.split("?")[0]).toBe("com.iterate.app://oauth");
        expect(callback.searchParams.get("state")).toBe("my-state");
        expect(callback.searchParams.get("iss")).toBe(ISSUER);
        query.set("redirect_uri", "https://other.example/ios/return");
        await expect(parse()).rejects.toThrow();
      }
      const token = await authResponse(
        tokenRequest({
          grant_type: "authorization_code",
          client_id: client,
          redirect_uri: redirect,
          code: callback.searchParams.get("code")!,
          code_verifier: verifier,
          resource: API,
        }),
        stack,
        ctx,
      );
      expect(token.status).toBe(200);
      const tokens = v.parse(TokenAnswer, await token.json());
      if (previous) {
        published = false;
        requests.length = 0;
      }
      const refresh = (id: string) =>
        authResponse(
          tokenRequest({
            grant_type: "refresh_token",
            client_id: id,
            refresh_token: tokens.refresh_token,
            resource: API,
          }),
          stack,
          ctx,
        );
      if (!previous) expect((await refresh("https://app.iterate.com/ios/client.json")).ok).toBe(false);
      // A historical client cannot renew another client's grant or authorize a new one.
      if (client === oldCode || client === oldSetup) {
        expect((await refresh(client === oldCode ? oldSetup : oldCode)).ok).toBe(false);
        expect(requests).toEqual([]);
        await expect(parse()).rejects.toThrow();
        requests.length = 0;
      }
      const renewed = await refresh(client);
      expect(renewed.status).toBe(200);
      const { access_token } = v.parse(TokenAnswer, await renewed.json());
      expect(await whoIs(stack, access_token, API)).toMatchObject({ member: true });
      if (previous) expect(requests).toEqual([]);
      else expect([...new Set(requests)]).toEqual([client]);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
