import { calculatePKCECodeChallenge } from "oauth4webapi";
import { sha256Hex } from "iterate/acts";
import { cookieValueOf } from "iterate/lib";
import { SECRET_OAUTH_CALLBACK_PATH, VAULT_POLICY_HEADER, vaultClientPath } from "iterate/secret-placeholder";
import { isMindControlPlaneHostname, VAULT_EXCHANGE } from "iterate/signed";
import type { AuthService, SecretsService } from "iterate/workers";
import * as v from "valibot";
import { sealedText, unsealedText } from "./secret/key-ops.ts";
import { isRecord, oauthTokenRequest, type SecretRecord } from "./secrets.ts";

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
  ids: v.optional(v.array(v.pipe(text, v.regex(/^[a-z_]+\.id$/)))),
  profiles: v.optional(v.array(v.strictObject({
    url: https, fields: v.array(text), each: v.optional(text),
  }))),
});

// Validate at collection and again on use. Keep validation errors free of parsed material.
export function oauthClientOf(record: SecretRecord) {
  try {
    if (record.operations.length !== 1 || record.operations[0] !== "oauthClient" || record.refresh ||
        record.bodyFields?.length || record.lendTo?.length || record.lendTo === null) throw Error();
    const { config, clientSecret } = v.parse(v.strictObject({ config: text, clientSecret: text }), record.material);
    const client = v.parse(Client, { ...JSON.parse(config), clientSecret });
    if (!client.urls.length || client.urls.some(url => new URL(url).origin !== url)) throw Error();
    if (![new URL(client.tokenEndpoint).origin, ...client.urls].every(origin => record.urls.includes(origin))) throw Error();
    for (const read of client.profiles ?? []) {
      if (!client.urls.includes(new URL(read.url).origin) || Boolean(read.each) !== read.url.includes("{id}"))
        throw Error();
    }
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

// Project only selected scalar fields. A parent object never exposes its other fields.
function project(value: unknown, paths: string[]): unknown {
  if (Array.isArray(value)) return value.map((item) => project(item, paths));
  if (!isRecord(value)) return paths.includes("") ? value : undefined;
  const names = new Set(paths.filter(Boolean).map((p) => p.split(".")[0]));
  return Object.fromEntries([...names].filter((name) => Object.hasOwn(value, name)).map((name) =>
    [name, project(value[name], paths.filter((p) => p === name || p.startsWith(name + ".")).map((p) => p.slice(name.length + 1)))]));
}

function values(value: unknown, [key, ...rest]: string[]): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => values(item, [key, ...rest]));
  if (key && isRecord(value)) return values(value[key], rest);
  return !key && typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? [value] : [];
}

async function profilesOf(client: v.InferOutput<typeof Client>, token: string, ids: unknown, send: Send) {
  const profiles: Record<string, unknown> = {};
  let previous = ids;
  for (const read of client.profiles ?? []) {
    const items = new Set(read.each ? values(previous, read.each.split(".")) : [""]);
    const results = await Promise.all([...items].map(async (item) => {
      const url = read.url.replace("{id}", item);
      if (!client.urls.includes(new URL(url).origin)) throw Error("Profile outside pin");
      const response = await send(new Request(url, {
        headers: { authorization: "Bearer " + token, accept: "application/json", "user-agent": "iterate-vault" },
        redirect: "manual",
      }));
      const body = response.ok ? project(await response.json(), read.fields) : null;
      profiles[url] = { status: response.status, body };
      return body;
    }));
    previous = results;
  }
  return profiles;
}

const reply = (status: number, value: unknown = {}) =>
  Response.json(value, { status, headers: { "cache-control": "no-store" } });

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
  const callback = endpoint + "/callback";
  const get = (field: string) => url.searchParams.get(field) ?? "";
  if (url.origin + url.pathname === endpoint + "/authorize") {
    const redirectUri = new URL(get("redirect_uri"));
    const loan = get("client_id"), state = get("state"), challenge = get("code_challenge");
    if (get("response_type") !== "code" || get("code_challenge_method") !== "S256" ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge) || !loan || !state || state.length > 1024 ||
        get("redirect_uri") !== "https://" + redirectUri.hostname + SECRET_OAUTH_CALLBACK_PATH) return reply(400);
    const approval = await ask({ loan, hostname: redirectUri.hostname, grant: "authorize", scope: get("scope") });
    if (!approval.ok) return reply(403);
    const { scope } = await approval.json<{scope: string}>();
    if (typeof scope !== "string") return reply(403);
    const tx = crypto.randomUUID();
    const session: Consent = { loan, scope, redirect: redirectUri.href, state, challenge, until: Date.now() + 900_000 };
    const cookie = await sealedText(key, { info: binding + "/state/" + tx, plaintext: JSON.stringify(session) });
    const upstream = new URL(client.authorizationEndpoint);
    for (const [name, value] of Object.entries({
      response_type: "code", client_id: client.clientId, redirect_uri: callback, state: tx,
      code_challenge: challenge, code_challenge_method: "S256", scope,
    })) {
      if (value) upstream.searchParams.set(name, value);
      else upstream.searchParams.delete(name);
    }
    return redirect(upstream, cookiePrefix + tx + "=" + cookie + cookieFlags + "900");
  }
  const tx = get("state");
  if (url.origin + url.pathname !== callback || !/^[a-f0-9-]{36}$/.test(tx)) return reply(400);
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
      const ask = (input: object) => policy(new Request(client.policy, {
        method: "POST", headers: { [VAULT_POLICY_HEADER]: path, "content-type": "application/json" },
        body: JSON.stringify(input), redirect: "manual",
      }));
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
    let params: Record<string, string>, scope: string, id: string | undefined;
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
      params = { code: ticket.code, redirect_uri: endpoint + "/callback", code_verifier: verifier };
    } else {
      const held = JSON.parse(await unsealedText(deps.key, { info, sealed: form.get("refresh_token") ?? "" }));
      params = { refresh_token: held.token };
      scope = held.scope;
    }
    const context = { peer, loan, grant, id, scope };
    if (!(await ask(context)).ok) return reply(403);
    const send = deps.send;
    const response = await send(oauthTokenRequest({ ...client, params: { grant_type: grant, ...params } }));
    if (!response.ok) return reply(response.status === 429 ? 429 : response.status >= 500 ? 502 : 400);
    const tokens: unknown = await response.json();
    if (!isRecord(tokens) || tokens.ok === false || typeof tokens.access_token !== "string" ||
        !/^[!-~]+$/.test(tokens.access_token)) return reply(400);
    const granted = typeof tokens.scope === "string" ? tokens.scope : undefined;
    const ids = project(tokens, client.ids ?? []);
    const profiles = initial ? await profilesOf(client, tokens.access_token, ids, send) : {};
    if (!(await ask({ ...context, facts: { ids, profiles, scope: granted } })).ok) return reply(403);
    const rotated = tokens.refresh_token;
    return reply(200, {
      access_token: tokens.access_token, scope: granted,
      ...(Number.isFinite(Number(tokens.expires_in)) && { expires_in: Number(tokens.expires_in) }),
      ...(typeof rotated === "string" && rotated && {
        refresh_token: await sealedText(deps.key, { info, plaintext: JSON.stringify({ token: rotated, scope }) }),
      }),
    });
  } catch {
    // Provider diagnostics, policy replies and transport errors may contain credentials.
    return reply(400);
  }
}
