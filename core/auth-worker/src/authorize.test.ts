import { isDevMind } from "./dev-mind.ts";
import { devMindSessionCookie } from "./access-sign-in.ts";
import { authResponse } from "./http.ts";
import { mindApiUrlOf, mindMcpUrlOf, mindProvideConnectResourceOf } from "iterate/mind-api";
import { SECRET_OAUTH_CALLBACK_PATH } from "iterate/secret-placeholder";
import {
  MELD_SCOPE,
  MIND_SIGN_IN_CALLBACK_PATH,
  MIND_SIGN_IN_SCOPE,
  mindClientIdOf,
  simpleIdentityOf,
  simpleMindIdOf,
} from "iterate/simple-identity";
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from "oauth4webapi";
import { expect, test, vi } from "vitest";
import { approveMeld } from "./authorize.ts";
import { AUTHORIZE_ENDPOINT, mindOfToken, TOKEN_ENDPOINT, tokenEndpointResponse } from "./oauth.ts";
import { Auth } from "./rpc.ts";
import { sqliteStack } from "./test-support/index.ts";
import { whoIs } from "./who-is.ts";

const ISSUER_HOST = "iterate.example.com";
const ISSUER_ORIGIN = `https://${ISSUER_HOST}`;
const PEER_HOST = "peer.example.org";
const PEER_CLIENT_ID = mindClientIdOf({ controlPlaneHostname: PEER_HOST, identity: "simple" });
const PEER_CALLBACK = `https://${PEER_HOST}${SECRET_OAUTH_CALLBACK_PATH}`;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function peerIdentity(hostname = PEER_HOST, override?: Partial<Awaited<ReturnType<typeof simpleIdentityOf>>>) {
  const mindId = await simpleMindIdOf(hostname);
  const doc = await simpleIdentityOf({
    mindId,
    controlPlaneHostname: hostname,
    ownerEmails: ["peer@example.org"],
  });
  return { mindId, doc: { ...doc, ...override } };
}

async function meldRequestUrl(
  overrides: Record<string, string | null> = {},
  { verifier = generateRandomCodeVerifier(), extraParams = [] as [string, string][] } = {},
) {
  const challenge = await calculatePKCECodeChallenge(verifier);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: PEER_CLIENT_ID,
    redirect_uri: PEER_CALLBACK,
    scope: MELD_SCOPE,
    resource: mindApiUrlOf(ISSUER_HOST),
    state: "meld-state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  for (const [key, value] of extraParams) params.append(key, value);
  return { url: `${ISSUER_ORIGIN}${AUTHORIZE_ENDPOINT}?${params}`, verifier };
}

function mockPeerFetch(
  docs: Record<string, unknown>,
  onCallback: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  vi.stubGlobal("Cloudflare", { compatibilityFlags: { global_fetch_strictly_public: true } });
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url in docs) return Response.json(docs[url]);
    if (url.endsWith(SECRET_OAUTH_CALLBACK_PATH)) return onCallback(url, init);
    return new Response("Not found", { status: 404 });
  });
}

test("Auth.approveMeld issues a real method=mind meld grant, POSTs {code,state} with redirect:manual, and never returns or logs secrets", async () => {
  const { env, db } = sqliteStack();
  const { mindId: peerMindId, doc: peerDoc } = await peerIdentity();
  const { url, verifier } = await meldRequestUrl();

  const delivered: { url: string; init?: RequestInit; body: { code?: string; state?: string } }[] = [];
  mockPeerFetch({ [PEER_CLIENT_ID]: peerDoc }, async (callbackUrl, init) => {
    const body = JSON.parse(String(init?.body || "{}")) as { code?: string; state?: string };
    delivered.push({ url: callbackUrl, init, body });
    return new Response(null, { status: 204 });
  });
  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

  const auth = Object.assign(new Auth(ctx, env), { env, ctx });
  const result = await auth.approveMeld(url);
  expect(result).toBeUndefined();

  expect(delivered).toHaveLength(1);
  expect(delivered[0]!.url).toBe(PEER_CALLBACK);
  expect(delivered[0]!.init?.method).toBe("POST");
  expect(delivered[0]!.init?.redirect).toBe("manual");
  expect(new Headers(delivered[0]!.init?.headers).get("content-type")).toBe("application/json");
  expect(delivered[0]!.body).toEqual({ code: expect.any(String), state: "meld-state-123" });
  const code = delivered[0]!.body.code!;

  // Existing approval audit logged, with no secret material.
  expect(infoSpy).toHaveBeenCalledWith({
    event: "auth.meld-granted",
    by: "mind",
    mind: peerMindId,
    hostname: PEER_HOST,
  });
  const logged = JSON.stringify(infoSpy.mock.calls);
  expect(logged).not.toContain(code);
  expect(logged).not.toContain("meld-state-123");

  // Service principal user row in D1 is the peer mind, not a human or installer.
  const users = db.prepare("select id, email from users").all() as { id: string; email: string }[];
  expect(users).toEqual([
    { id: expect.stringMatching(/^user_/), email: `mind:${peerMindId}:${peerMindId}` },
  ]);

  // Delivered authorization code exchanges for a valid meld token that refreshes and cannot act as a person.
  const tokenRes = await tokenEndpointResponse(
    env,
    new Request(`${ISSUER_ORIGIN}${TOKEN_ENDPOINT}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: PEER_CALLBACK,
        client_id: PEER_CLIENT_ID,
        code_verifier: verifier,
        resource: mindApiUrlOf(ISSUER_HOST),
      }),
    }),
    ctx,
  );
  expect(tokenRes.status).toBe(200);
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
  expect(await mindOfToken(env, tokens.access_token)).toMatchObject({
    principal: { actor: peerMindId, kind: "mind", hostname: PEER_HOST },
  });
  expect(await whoIs(env, tokens.access_token, mindApiUrlOf(ISSUER_HOST))).toBeNull();

  // Refresh works because grant uses real method=mind with mind.id === clientMind.id.
  const refreshRes = await tokenEndpointResponse(
    env,
    new Request(`${ISSUER_ORIGIN}${TOKEN_ENDPOINT}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: PEER_CLIENT_ID,
        resource: mindApiUrlOf(ISSUER_HOST),
      }),
    }),
    ctx,
  );
  expect(refreshRes.status).toBe(200);
  const refreshed = (await refreshRes.json()) as { access_token: string };
  expect(await mindOfToken(env, refreshed.access_token)).toMatchObject({
    principal: { actor: peerMindId, kind: "mind", hostname: PEER_HOST },
  });
});

test("approveMeld rejects non-canonical scope, resource, PKCE, state, self-meld, and non-callback redirects", async () => {
  const { env } = sqliteStack();
  const { doc: peerDoc } = await peerIdentity();
  const { doc: selfDoc } = await peerIdentity(ISSUER_HOST);
  const selfClientId = mindClientIdOf({ controlPlaneHostname: ISSUER_HOST, identity: "simple" });
  const selfEnv = sqliteStack({ mindId: selfDoc.mind }).env;

  const callbackSpy = vi.fn(() => new Response(null, { status: 204 }));
  mockPeerFetch({ [PEER_CLIENT_ID]: peerDoc, [selfClientId]: selfDoc }, callbackSpy);

  const cases: { name: string; targetEnv?: typeof env; makeUrl: () => Promise<string> }[] = [
    { name: "wrong origin", makeUrl: async () => (await meldRequestUrl()).url.replace(ISSUER_ORIGIN, "https://other.example.com") },
    { name: "wrong path", makeUrl: async () => (await meldRequestUrl()).url.replace(AUTHORIZE_ENDPOINT, "/other") },
    { name: "mind-sign-in scope", makeUrl: async () => (await meldRequestUrl({ scope: MIND_SIGN_IN_SCOPE })).url },
    { name: "iterate scope", makeUrl: async () => (await meldRequestUrl({ scope: "iterate" })).url },
    { name: "extra scope", makeUrl: async () => (await meldRequestUrl({ scope: `${MELD_SCOPE} iterate` })).url },
    { name: "missing scope", makeUrl: async () => (await meldRequestUrl({ scope: null })).url },
    { name: "MCP resource", makeUrl: async () => (await meldRequestUrl({ resource: mindMcpUrlOf(ISSUER_HOST) })).url },
    { name: "provide-connect resource", makeUrl: async () => (await meldRequestUrl({ resource: mindProvideConnectResourceOf(ISSUER_HOST) })).url },
    { name: "host origin resource", makeUrl: async () => (await meldRequestUrl({ resource: "https://app.example.com" })).url },
    { name: "missing resource", makeUrl: async () => (await meldRequestUrl({ resource: null })).url },
    {
      name: "duplicate resource",
      makeUrl: async () =>
        (await meldRequestUrl({}, { extraParams: [["resource", mindMcpUrlOf(ISSUER_HOST)]] })).url,
    },
    { name: "plain PKCE", makeUrl: async () => (await meldRequestUrl({ code_challenge_method: "plain" })).url },
    { name: "missing PKCE", makeUrl: async () => (await meldRequestUrl({ code_challenge: null, code_challenge_method: null })).url },
    { name: "missing state", makeUrl: async () => (await meldRequestUrl({ state: null })).url },
    {
      name: "self-meld",
      targetEnv: selfEnv,
      makeUrl: async () =>
        (await meldRequestUrl({
          client_id: selfClientId,
          redirect_uri: `https://${ISSUER_HOST}${SECRET_OAUTH_CALLBACK_PATH}`,
        })).url,
    },
    {
      name: "sign-in callback redirect_uri instead of secrets callback",
      makeUrl: async () =>
        (await meldRequestUrl({ redirect_uri: `https://${PEER_HOST}${MIND_SIGN_IN_CALLBACK_PATH}` })).url,
    },
    {
      name: "callback redirect_uri with query",
      makeUrl: async () => (await meldRequestUrl({ redirect_uri: `${PEER_CALLBACK}?x=1` })).url,
    },
    {
      name: "non-mind client_id",
      makeUrl: async () =>
        (await meldRequestUrl({
          client_id: "https://app.example.com",
          redirect_uri: "https://app.example.com/",
        })).url,
    },
  ];

  for (const one of cases) {
    await expect(approveMeld(one.targetEnv ?? env, await one.makeUrl()), one.name).rejects.toThrow();
  }
  expect(callbackSpy).not.toHaveBeenCalled();
});

test("approveMeld revokes the grant and leaks no code/state when callback delivery fails or is refused", async () => {
  const { env } = sqliteStack();
  const { doc: peerDoc } = await peerIdentity();
  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

  // 1. Non-2xx response from peer callback
  const first = await meldRequestUrl();
  let capturedCode = "";
  mockPeerFetch({ [PEER_CLIENT_ID]: peerDoc }, async (_url, init) => {
    capturedCode = (JSON.parse(String(init?.body || "{}")) as { code: string }).code;
    return new Response("denied", { status: 403 });
  });
  let err: Error | undefined;
  try {
    await approveMeld(env, first.url);
  } catch (caught) {
    err = caught as Error;
  }
  expect(err).toBeInstanceOf(Error);
  expect(capturedCode).toBeTruthy();
  expect(err!.message).not.toContain(capturedCode);
  expect(err!.message).not.toContain("meld-state-123");
  expect(infoSpy).not.toHaveBeenCalled();

  // Revoked grant cannot be exchanged.
  const exchange = await tokenEndpointResponse(
    env,
    new Request(`${ISSUER_ORIGIN}${TOKEN_ENDPOINT}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: capturedCode,
        redirect_uri: PEER_CALLBACK,
        client_id: PEER_CLIENT_ID,
        code_verifier: first.verifier,
        resource: mindApiUrlOf(ISSUER_HOST),
      }),
    }),
    ctx,
  );
  expect(exchange.status).toBe(400);

  // 2. Peer redirect returned by the worker runtime
  const second = await meldRequestUrl();
  mockPeerFetch({ [PEER_CLIENT_ID]: peerDoc }, async () => {
    return Response.redirect("https://other.example.org", 302);
  });
  await expect(approveMeld(env, second.url)).rejects.toThrow(`meld callback refused for ${PEER_HOST} (302)`);
  expect(infoSpy).not.toHaveBeenCalled();
});

test("temporary API consent is bound to the reason and returns one revocable ten-minute token", async () => {
  const { env } = sqliteStack({ devMind: true });
  mockPeerFetch({}, () => { throw Error("unexpected callback"); });
  const auth = (path: string, init: RequestInit = {}) =>
    authResponse(new Request(new URL(path, ISSUER_ORIGIN), init), env, ctx);
  expect(await isDevMind(env)).toBe(true);
  const login = await devMindSessionCookie(env, new Request(ISSUER_ORIGIN + "/sign-in/access"), "owner@example.net");
  if ("refused" in login) throw Error(login.refused);
  const cookie = login.cookies[0]!.split(";")[0]!;
  const registered = await auth("/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: PEER_HOST, token_endpoint_auth_method: "none",
      redirect_uris: [PEER_CALLBACK], grant_types: ["authorization_code"],
    }),
  });
  expect(registered.ok).toBe(true);
  const { client_id } = await registered.json() as { client_id: string };
  const { url, verifier } = await meldRequestUrl({ client_id, scope: "iterate:temporary" });
  const refused = await auth(url, { headers: { cookie } });
  expect(refused.headers.get("location")).toContain("error=invalid_request");
  const consent = await auth(url + "&reason=Share+%3Cboard%3E", { headers: { cookie } });
  expect(consent.headers.get("location")).toBeNull();
  const html = await consent.text();
  expect(html).toContain("10 minutes");
  expect(html).toContain("Share &#60;board&#62;");
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  const approved = await auth(AUTHORIZE_ENDPOINT, {
    method: "POST",
    headers: { origin: ISSUER_ORIGIN, cookie: cookie + "; " + consent.headers.get("set-cookie")!.split(";")[0] },
    body: new URLSearchParams({ handle: handle!, decision: "allow", reason: "tampered", scope: "iterate" }),
  });
  const redirect = new URL(approved.headers.get("location")!);
  expect(redirect.origin + redirect.pathname).toBe(PEER_CALLBACK);
  const resource = mindApiUrlOf(ISSUER_HOST);
  const token = await auth(TOKEN_ENDPOINT, { method: "POST", body: new URLSearchParams({
    client_id, resource, grant_type: "authorization_code", code_verifier: verifier,
    code: redirect.searchParams.get("code")!, redirect_uri: PEER_CALLBACK,
  }) });
  expect(token.ok).toBe(true);
  const tokens = await token.json() as { access_token: string; expires_in: number };
  expect(tokens.expires_in).toBeLessThanOrEqual(600);
  expect(tokens.expires_in).toBeGreaterThan(590);
  expect(tokens).not.toHaveProperty("refresh_token");
  expect(await whoIs(env, tokens.access_token, resource)).toMatchObject({ member: true });
  const revoked = await auth(TOKEN_ENDPOINT, { method: "POST", body: new URLSearchParams({
    client_id, token: tokens.access_token, token_type_hint: "access_token",
  }) });
  expect(revoked.ok).toBe(true);
  expect(await whoIs(env, tokens.access_token, resource)).toBeNull();
});
