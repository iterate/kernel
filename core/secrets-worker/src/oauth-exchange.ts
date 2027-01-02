import { calculatePKCECodeChallenge } from "oauth4webapi";
import { sha256Hex } from "iterate/acts";
import { cookieValueOf } from "iterate/lib";
import { failureKind, isPlatformFailureKind } from "iterate/platform-retry";
import { SECRET_OAUTH_CALLBACK_PATH, VAULT_POLICY_HEADER, vaultClientPath } from "iterate/secret-placeholder";
import { isMindControlPlaneHostname, VAULT_EXCHANGE } from "iterate/signed";
import type { AuthService, SecretsService } from "iterate/workers";
import * as v from "valibot";
import { oauthProfile } from "./oauth-profile.ts";
import { sealedText, unsealedText } from "./secret/key-ops.ts";
import { isRecord, oauthRetryMs, oauthTokenRequest, type SecretRecord } from "./secrets.ts";

type Send = (request: Request) => Promise<Response>;
const https = v.pipe(v.string(), v.check((s) => {
  const u = URL.parse(s);
  return u?.protocol === "https:" && !u.username && !u.password && !u.hash;
}));
const text = v.pipe(v.string(), v.nonEmpty());
const Client = v.strictObject({
  clientId: text, clientSecret: text, tokenEndpoint: https, authorizationEndpoint: https, policy: https,
  clientAuth: v.picklist(["client_secret_basic", "client_secret_post"]),
  urls: v.array(https),
  profile: v.optional(text),
  callback: v.optional(https),
});

// Validate at collection and again on use. Keep validation errors free of parsed material.
export function oauthClientOf(record: SecretRecord) {
  try {
    if (record.operations.length !== 1 || record.operations[0] !== "oauthClient" || record.refresh ||
        record.bodyFields?.length || record.lendTo?.length || record.lendTo === null) throw Error();
    const { config, clientSecret } = v.parse(v.strictObject({ config: text, clientSecret: text }), record.material);
    const client = v.parse(Client, { ...JSON.parse(config), clientSecret });
    if (client.callback) {
      const url = new URL(client.callback);
      if (url.origin !== new URL(client.policy).origin || url.search || !url.pathname.endsWith("/callback")) throw Error();
    }
    if (!client.urls.length || client.urls.some(url => new URL(url).origin !== url)) throw Error();
    if (![new URL(client.tokenEndpoint).origin, ...client.urls].every(origin => record.urls.includes(origin))) throw Error();
    return client;
  } catch {
    throw Error("Invalid OAuth client configuration or resource pins");
  }
}

function pathOf(target: string) {
  const url = new URL(target);
  if (!isMindControlPlaneHostname(url.hostname)) throw Error("Invalid OAuth vault endpoint");
  return vaultClientPath(target);
}

// Sign a digest, never the verifier, code or refresh handle. The same transport serves both grants.
export async function borrowClient(
  auth: Pick<AuthService, "sign">, request: Request, urls: string[], send: Send,
) {
  const path = pathOf(request.url);
  const body = JSON.stringify({ urls, form: await request.text() });
  const proof = await auth.sign({
    mind: new URL(request.url).hostname, path, type: VAULT_EXCHANGE, expiresInSeconds: 60,
    payload: { method: "POST", url: request.url, digest: await sha256Hex(body) },
  });
  return send(new Request(request.url, {
    method: "POST", redirect: "manual", headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof, body }),
  }));
}

const reply = (status: number, value: unknown = {}) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

async function attempt(run: () => Promise<Response>) {
  try { return await run(); } catch { return reply(502); }
}

function refusal(response: Response, denied = 403) {
  const { status } = response;
  const delay = oauthRetryMs(response);
  const result = reply(status === 408 || delay ? status : status >= 500 ? 502 : denied);
  if (delay) result.headers.set("retry-after", String(Math.ceil(delay / 1000)));
  return result;
}

type ClientConfig = v.InferOutput<typeof Client>;
type Consent = { loan: string; scope: string; redirect: string; state: string; challenge: string; until: number };
const cookiePrefix = "__Host-itx-vault-";
const cookieFlags = "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=";
const redirect = (url: URL, cookie: string) => new Response(null, {
  status: 302, headers: { location: url.href, "set-cookie": cookie, "cache-control": "no-store", "referrer-policy": "no-referrer" },
});

async function browser(
  request: Request, endpoint: string, client: ClientConfig, key: string, binding: string, ask: (input: object) => Promise<Response>,
) {
  const url = new URL(request.url);
  const callback = client.callback ?? endpoint + "/callback";
  const get = (field: string) => url.searchParams.get(field) ?? "";
  if (url.origin + url.pathname === endpoint + "/authorize") {
    const redirectUri = new URL(get("redirect_uri"));
    const loan = get("client_id"), state = get("state"), challenge = get("code_challenge");
    if (get("response_type") !== "code" || get("code_challenge_method") !== "S256" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !loan || !state || state.length > 1024 ||
        get("redirect_uri") !== "https://" + redirectUri.hostname + SECRET_OAUTH_CALLBACK_PATH) return reply(400);
    const approval = await ask({ loan, hostname: redirectUri.hostname, grant: "authorize", scope: get("scope") });
    if (!approval.ok) return refusal(approval);
    const { scope } = await approval.json<{scope: string}>();
    if (typeof scope !== "string") return reply(403);
    const tx = crypto.randomUUID();
    const session: Consent = { loan, scope, redirect: redirectUri.href, state, challenge, until: Date.now() + 900_000 };
    const cookie = await sealedText(key, { info: binding + "/state/" + tx, plaintext: JSON.stringify(session) });
    const upstream = new URL(client.authorizationEndpoint);
    for (const [name, value] of Object.entries({
      response_type: "code", client_id: client.clientId, redirect_uri: callback,
      state: client.callback ? "itx-vault:" + tx + ":" + endpoint.split("/").pop() : tx,
      code_challenge: challenge, code_challenge_method: "S256", scope,
    })) {
      if (value) upstream.searchParams.set(name, value);
      else upstream.searchParams.delete(name);
    }
    return redirect(upstream, cookiePrefix + tx + "=" + cookie + cookieFlags + "900");
  }
  const tx = get("state");
  if (url.origin + url.pathname !== endpoint + "/callback" || !/^[a-f0-9-]{36}$/.test(tx)) return reply(400);
  const name = cookiePrefix + tx;
  const sealed = cookieValueOf(request.headers.get("cookie"), name);
  if (!sealed) return reply(403);
  const session: Consent = JSON.parse(await unsealedText(key, { info: binding + "/state/" + tx, sealed }));
  if (Date.now() >= session.until) return reply(403);
  const back = new URL(session.redirect);
  back.searchParams.set("state", session.state);
  if (get("error") || !get("code")) back.searchParams.set("error", "access_denied");
  else back.searchParams.set("code", await sealedText(key, {
    info: binding + "/code",
    plaintext: JSON.stringify({ ...session, id: tx, code: get("code"), until: Date.now() + 300_000 }),
  }));
  return redirect(back, name + "=" + cookieFlags + "0");
}

export async function exchangeClient(
  request: Request, policy: Parameters<SecretsService["exchange"]>[1],
  deps: {
    auth: Pick<AuthService, "verify">;
    loader: WorkerLoader;
    client(path: string): Promise<SecretRecord>;
    key: string;
    send: Send;
  },
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const endpoint = request.method === "GET"
      ? url.origin + url.pathname.replace(/\/(authorize|callback)$/, "") : request.url;
    const path = pathOf(endpoint);
    const load = async () => {
      const record = await deps.client(path);
      const client = oauthClientOf(record);
      // Replacing an app registration cannot redirect an outstanding grant or widen its pins.
      const binding = await sha256Hex(JSON.stringify([endpoint, client]));
      const ask = (input: object) => attempt(() => policy(new Request(client.policy, {
        method: "POST", headers: { [VAULT_POLICY_HEADER]: path, "content-type": "application/json" },
        body: JSON.stringify(input), redirect: "manual",
      })));
      return { client, ask, binding };
    };
    if (request.method === "GET") {
      const { client, ask, binding } = await load();
      return await browser(request, endpoint, client, deps.key, binding, ask);
    }
    if (request.method !== "POST") return reply(405);
    const { proof, body } = await request.json<{ proof: Parameters<AuthService["verify"]>[0]; body: string }>();
    const checked = await deps.auth.verify(proof, "oauth-exchange");
    if ("refused" in checked) return reply(403);
    const { signer: { principal }, statement } = checked;
    if (statement.type !== VAULT_EXCHANGE || statement.path !== path || principal.kind !== "mind" ||
        !principal.hostname || statement.payload?.url !== endpoint || statement.payload.method !== "POST" ||
        statement.payload.digest !== await sha256Hex(body)) return reply(403);
    const peer = { actor: principal.actor, hostname: principal.hostname };
    const { client, ask, binding } = await load();
    const input = v.parse(v.strictObject({ urls: v.array(https), form: text }), JSON.parse(body));
    if (!input.urls.length || input.urls.some((origin) => !client.urls.includes(origin))) return reply(403);
    const form = new URLSearchParams(input.form);
    const loan = form.get("client_id"), grant = form.get("grant_type");
    if (!loan || (grant !== "authorization_code" && grant !== "refresh_token")) return reply(400);
    const initial = grant === "authorization_code";
    const info = "oauth-refresh/" + await sha256Hex(JSON.stringify([binding, peer, loan]));
    let params: Record<string, string>, scope: string, limit: string | undefined, id: string;
    if (initial) {
      const ticket: Consent & { code: string; id: string } = JSON.parse(await unsealedText(deps.key, {
        info: binding + "/code", sealed: form.get("code") ?? "",
      }));
      const verifier = form.get("code_verifier") ?? "";
      if (ticket.until <= Date.now() || ticket.loan !== loan || ticket.redirect !== form.get("redirect_uri") ||
          ticket.redirect !== "https://" + peer.hostname + SECRET_OAUTH_CALLBACK_PATH ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          ticket.challenge !== await calculatePKCECodeChallenge(verifier)) return reply(400);
      id = ticket.id;
      scope = ticket.scope;
      params = { code: ticket.code, redirect_uri: client.callback ?? endpoint + "/callback", code_verifier: verifier };
    } else {
      const held = JSON.parse(await unsealedText(deps.key, { info, sealed: form.get("refresh_token") ?? "" }));
      params = { refresh_token: held.token };
      scope = held.scope;
      limit = held.granted;
      id = held.id;
    }
    const context = { peer, loan, grant, id, scope, attempt: crypto.randomUUID() };
    const authorized = await ask(context);
    if (!authorized.ok) return refusal(authorized);
    const tokenRequest = oauthTokenRequest({ ...client, params: { grant_type: grant, ...params } });
    const response = await attempt(() => deps.send(tokenRequest));
    if (!response.ok) {
      if (!initial && response.status === 400) {
        const error = await response.json<{ error?: string }>().catch(() => null);
        if (error?.error === "invalid_grant") {
          const ended = await ask({ ...context, invalidGrant: true });
          if (!ended.ok) return refusal(ended);
        }
      }
      return refusal(response, 400);
    }
    const tokens: unknown = await response.json().catch(() => null);
    if (!tokens) return reply(502);
    if (!isRecord(tokens) || tokens.ok === false || typeof tokens.access_token !== "string" ||
        !/^[!-~]+$/.test(tokens.access_token)) return reply(400);
    if (tokens.scope !== undefined && typeof tokens.scope !== "string") return reply(400);
    // Policy checks the original request. The isolated function checks each
    // renewal against the previous grant, including when no new token rotates.
    const granted = tokens.scope ?? limit;
    const facts = client.profile ? await oauthProfile(deps.loader, { profile: client.profile, urls: input.urls },
      tokens, [client.clientSecret, params.code, params.code_verifier, params.refresh_token],
      { initial, requested: limit ?? scope, scope: granted }, deps.send) : {};
    if (facts === undefined) return reply(502);
    if (!isRecord(facts)) return reply(403);
    const approved = await ask({ ...context, facts });
    if (!approved.ok) return refusal(approved);
    const metadata = initial ? (await approved.json<{ public?: Record<string, string> }>()).public : undefined;
    const refresh = typeof tokens.refresh_token === "string" && tokens.refresh_token
      ? tokens.refresh_token : params.refresh_token;
    return reply(200, {
      access_token: tokens.access_token, scope: granted, public: metadata,
      ...(Number.isFinite(Number(tokens.expires_in)) && { expires_in: Number(tokens.expires_in) }),
      ...(refresh && {
        refresh_token: await sealedText(deps.key, { info, plaintext: JSON.stringify({ token: refresh, id, scope, granted }) }),
      }),
    });
  } catch (error) {
    // Provider diagnostics, policy replies and transport errors may contain credentials.
    return reply(isPlatformFailureKind(failureKind(error)) ? 502 : 400);
  }
}
