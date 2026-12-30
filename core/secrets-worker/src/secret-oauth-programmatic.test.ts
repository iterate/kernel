import { timingSafeEqual } from "node:crypto";
import * as oauth from "oauth4webapi";
import { decodeFacts, FACTS_HEADER } from "iterate/facts";
import { SECRET_OAUTH_CALLBACK_PATH } from "iterate/secret-placeholder";
import { meldOAuthOptions } from "iterate/simple-identity";
import type { SecretVerbs } from "iterate/workers";
import { env as vaultEnv } from "cloudflare:workers";
import { expect, onTestFinished, test } from "vitest";
import { secretsResponse } from "./http.ts";
import { parseSecretOAuthState, stateOf } from "./secret-oauth.ts";
import { SECRET_OAUTH_START_PATH } from "./secret-oauth-start.ts";
import { SecretDurableObject } from "./secret/durable-object.ts";

Object.assign(crypto.subtle, { timingSafeEqual });

const HOST = "iterate.example.com";
const PEER = "peer.example.com";
const MELD = meldOAuthOptions({ to: PEER, from: { controlPlaneHostname: HOST } });

const VARS = {
  ITERATE: JSON.stringify({
    mindId: "a".repeat(64),
    controlPlaneHostname: HOST,
    zones: ["example.com"],
    ownerEmails: ["owner@example.net"],
    topology: "full-cloudflare",
  }),
  ITERATE__AT_REST_KEY: "at-rest-key-for-tests-only",
  ITERATE__CLOUDFLARE_REALTIME: JSON.stringify({
    sfu: { refusal: "Authentication error" },
    turn: { refusal: "Authentication error" },
  }),
};

function fakeState(name: string) {
  const store = new Map<string, unknown>();
  return {
    id: { name },
    exports: {},
    storage: {
      kv: {
        get: (key: string) => structuredClone(store.get(key)),
        put: (key: string, value: unknown) => void store.set(key, structuredClone(value)),
        delete: (key: string) => store.delete(key),
        list: ({ prefix = "" }: { prefix?: string } = {}) =>
          [...store.entries()]
            .filter(([key]) => key.startsWith(prefix))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, value]) => [key, structuredClone(value)]),
      },
    },
  };
}

function harness() {
  const objects = new Map<string, SecretDurableObject>();
  const env = {
    ...VARS,
    APPROVALS: { getByName: () => ({ add: async () => {}, remove: async () => {} }) },
    SECRET: {
      getByName: (path: string) => {
        let existing = objects.get(path);
        if (!existing) {
          existing = new SecretDurableObject(fakeState(path) as never, env as never);
          objects.set(path, existing);
        }
        return existing;
      },
    },
  };
  return {
    env,
    secretOf: (path: string) => env.SECRET.getByName(path),
    call: (request: Request) => secretsResponse(request, env as never),
  };
}

function beginOAuth(secret: SecretDurableObject, path: string, options: unknown) {
  return secret.secret(path, "beginOAuth", options) as Promise<SecretVerbs["beginOAuth"]["answer"]>;
}

function mockTokenEndpoint(answer: (request: Request, body: URLSearchParams) => Response) {
  const calls: { url: string; params: Record<string, string> }[] = [];
  const bindings = vaultEnv as { EGRESS_GATEWAY?: unknown };
  bindings.EGRESS_GATEWAY = {
    fetch: async (request: Request) => {
      const params = new URLSearchParams(await request.clone().text());
      calls.push({ url: request.url, params: Object.fromEntries(params.entries()) });
      return answer(request, params);
    },
  };
  onTestFinished(() => void delete bindings.EGRESS_GATEWAY);
  return calls;
}

test("programmatic canonical meld beginOAuth returns provider URL, refuses browser start/GET, and completes via POST with PKCE and no made-up member", async () => {
  const { secretOf, call } = harness();
  const secret = secretOf(MELD.path);
  const begun = await beginOAuth(secret, MELD.path, {
    ...MELD.options,
    programmatic: true,
  });
  expect("refused" in begun).toBe(false);
  if ("refused" in begun) throw new Error("unexpected refusal");

  const { authorizationUrl, nonce } = begun.result;
  const authUrl = new URL(authorizationUrl);
  expect(authUrl.origin + authUrl.pathname).toBe(`https://${PEER}/oauth2/auth`);
  expect(authUrl.searchParams.get("client_id")).toBe(MELD.options.clientId);
  expect(authUrl.searchParams.get("redirect_uri")).toBe(
    `https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`,
  );
  expect(authUrl.searchParams.get("scope")).toBe("meld");
  expect(authUrl.searchParams.get("resource")).toBe(`https://${PEER}/api`);
  expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  const challenge = authUrl.searchParams.get("code_challenge");
  expect(challenge).toBeTruthy();

  const rawState = authUrl.searchParams.get("state");
  expect(rawState).toBe(stateOf({ path: MELD.path, nonce }));
  expect(parseSecretOAuthState(rawState)).toEqual({ path: MELD.path, nonce });

  // Browser start is refused for programmatic attempts.
  const startResponse = await call(
    new Request(
      `https://${HOST}${SECRET_OAUTH_START_PATH}?path=${encodeURIComponent(MELD.path)}&nonce=${encodeURIComponent(nonce)}`,
      { headers: { accept: "text/html" } },
    ),
  );
  expect(startResponse.status).toBe(400);

  // Browser GET callback is refused for programmatic attempts.
  const getCallback = await call(
    new Request(
      `https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}?state=${encodeURIComponent(rawState!)}&code=auth-code-1`,
    ),
  );
  expect(getCallback.status).toBe(403);

  // Direct browser-mode completeOAuth is refused even with a member caller.
  await expect(
    secret.completeOAuth(MELD.path, {
      code: "auth-code-1",
      nonce,
      by: { userId: "u1", email: "owner@example.net", member: true },
    }),
  ).rejects.toThrow(/browser callback/);

  // POST callback completes with PKCE, records fact without `by`, returns non-redirect 200 JSON.
  const tokenCalls = mockTokenEndpoint(() =>
    Response.json({
      access_token: "meld-access-token",
      refresh_token: "meld-refresh-token",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "meld",
    }),
  );

  const postCallback = await call(
    new Request(`https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "auth-code-1", state: rawState }),
    }),
  );
  expect(postCallback.status).toBe(200);
  expect(postCallback.headers.get("location")).toBeNull();
  expect(await postCallback.json()).toEqual({ ok: true, scopes: ["meld"] });

  // Verify PKCE code_verifier matches the code_challenge from authorizationUrl.
  expect(tokenCalls).toHaveLength(1);
  expect(tokenCalls[0]!.url).toBe(`https://${PEER}/oauth2/token`);
  expect(tokenCalls[0]!.params.code).toBe("auth-code-1");
  expect(tokenCalls[0]!.params.resource).toBe(`https://${PEER}/api`);
  expect(await oauth.calculatePKCECodeChallenge(tokenCalls[0]!.params.code_verifier!)).toBe(
    challenge,
  );

  // Verify fact recorded with no made-up member (`by` absent).
  const facts = decodeFacts(postCallback.headers.get(FACTS_HEADER) || "");
  expect(facts).toHaveLength(1);
  expect(facts[0]!.path).toBe(MELD.path);
  expect(facts[0]!.events[0]).toMatchObject({
    type: "events.iterate.com/secret/set",
    payload: { path: MELD.path, urls: [`https://${PEER}`], refresh: "oauth-refresh-token" },
  });
  expect((facts[0]!.events[0]!.payload as Record<string, unknown>).by).toBeUndefined();

  // oauthResult reports complete.
  expect(await secret.secret(MELD.path, "oauthResult", { nonce })).toEqual({
    status: "complete",
    scopes: ["meld"],
  });

  // Replaying the same POST callback fails because pending was consumed.
  const replay = await call(
    new Request(`https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "auth-code-1", state: rawState }),
    }),
  );
  expect(replay.status).toBe(400);
});

test("programmatic: true rejects non-canonical meld grants, cloud, and anyoneWithLink", async () => {
  const { secretOf } = harness();
  const cases: [string, Record<string, unknown>][] = [
    ["/secrets/gmail", { ...MELD.options, programmatic: true }],
    [`/secrets/meld.${HOST}`, { ...MELD.options, programmatic: true }],
    [
      MELD.path,
      { ...MELD.options, authorizationEndpoint: `https://${PEER}/other`, programmatic: true },
    ],
    [MELD.path, { ...MELD.options, tokenEndpoint: `https://${PEER}/other`, programmatic: true }],
    [
      MELD.path,
      { ...MELD.options, clientId: "https://other.example.com/.well-known/iterate-client", programmatic: true },
    ],
    [MELD.path, { ...MELD.options, scope: "meld admin", programmatic: true }],
    [MELD.path, { ...MELD.options, extra: { resource: `https://${PEER}/other` }, programmatic: true }],
    [
      MELD.path,
      { ...MELD.options, extra: { resource: `https://${PEER}/api`, prompt: "none" }, programmatic: true },
    ],
    [MELD.path, { ...MELD.options, anyoneWithLink: true, programmatic: true }],
    [
      MELD.path,
      {
        client: { cloud: "github", origin: "https://cloud.iterate.com" },
        programmatic: true,
      },
    ],
  ];
  for (const [path, options] of cases) {
    await expect(secretOf(path).secret(path, "beginOAuth", options)).rejects.toThrow();
  }
});

test("POST callback refuses browser attempts, state with start, non-canonical state, and version mismatch", async () => {
  const { secretOf, call } = harness();
  const tokenCalls = mockTokenEndpoint(() => Response.json({ access_token: "never" }));

  // Browser attempt (no programmatic: true) returns start link, and POST callback refuses it.
  const browserSecret = secretOf(MELD.path);
  const browserBegun = await beginOAuth(browserSecret, MELD.path, MELD.options);
  if ("refused" in browserBegun) throw new Error("unexpected refusal");
  expect(new URL(browserBegun.result.authorizationUrl).pathname).toBe(SECRET_OAUTH_START_PATH);

  const browserState = stateOf({ path: MELD.path, nonce: browserBegun.result.nonce });
  const browserViaPost = await call(
    new Request(`https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "code-1", state: browserState }),
    }),
  );
  expect(browserViaPost.status).toBe(400);
  expect(await browserViaPost.json()).toMatchObject({ ok: false });

  // Programmatic attempt: state carrying `start` or non-canonical extra field is refused.
  const progBegun = await beginOAuth(browserSecret, MELD.path, {
    ...MELD.options,
    programmatic: true,
  });
  if ("refused" in progBegun) throw new Error("unexpected refusal");
  const { nonce } = progBegun.result;

  const withStart = await call(
    new Request(`https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: "code-1",
        state: stateOf({ path: MELD.path, nonce, start: "abc" }),
      }),
    }),
  );
  expect(withStart.status).toBe(400);

  const extraClaimState = Buffer.from(
    JSON.stringify({ path: MELD.path, nonce, extra: 1 }),
  ).toString("base64url");
  const withExtraClaim = await call(
    new Request(`https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "code-1", state: extraClaimState }),
    }),
  );
  expect(withExtraClaim.status).toBe(400);

  // Version mismatch: secret mutated after beginOAuth.
  await browserSecret.secret(MELD.path, "set", {
    material: "manual-override",
    urls: [`https://${PEER}`],
  });
  const afterMutation = await call(
    new Request(`https://${HOST}${SECRET_OAUTH_CALLBACK_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "code-1", state: stateOf({ path: MELD.path, nonce }) }),
    }),
  );
  expect(afterMutation.status).toBe(400);
  expect(await afterMutation.json()).toMatchObject({
    ok: false,
    error: expect.stringContaining("changed"),
  });

  // Token endpoint was never called in any refused case.
  expect(tokenCalls).toHaveLength(0);
});
