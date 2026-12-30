import * as oauth from "oauth4webapi";
import * as v from "valibot";
import type { ClientAuth } from "iterate/api";
import { codedError } from "iterate/lib";
import { base64url } from "iterate/signed";
import { meldOAuthOptions } from "iterate/simple-identity";
import type { CloudClient } from "./cloud-client.ts";
import {
  clientAuthOf,
  clientSecretReferenceOf,
  type ClientSecretOf,
  isRecord,
  oauthTokenRequest,
  oauthTokensOf,
  originsOf,
  secretUseOf,
  type SecretRecord,
  type SecretUse,
} from "./secrets.ts";

const SECRET_OAUTH_TTL_MS = 60 * 60_000;

export type NormalizedSecretOAuthOptions = {
  authorizationEndpoint: string;
  device?: true;
  tokenEndpoint: string;
  clientId: string;
  clientSecret: string;
  clientAuth: ClientAuth;
  scope?: string;
  urls: string[];
  extra: Record<string, string>;
  next: string | null;
  account: AccountLookup | null;
  grantedWithin?: string[];
  expectAccount?: string;
  revocationEndpoint?: string;
  use: SecretUse;
  anyoneWithLink: boolean;
  straightToProvider?: true;
  programmatic?: true;
  cloud?: {
    name: string;
    origin: string;
    redirectUri: string;
    install: boolean;
    beginEndpoint?: string;
    accounts?: string[];
  };
};

export type AccountLookup = {
  url: string;
  id: string;
  name: string | null;
  method?: "POST";
  body?: string;
};

export type PendingSecretOAuth = {
  options: NormalizedSecretOAuthOptions;
  redirectUri: string;
  codeVerifier: string;
  device?: { code: string; interval: number; next: number };
  nonce: string;
  until: number;
};

// Provider caps state (X at 500 chars), so keep it minimal.
export type SecretOAuthState = { path: string; nonce: string; start?: string };

export function stateOf(state: SecretOAuthState): string {
  return base64url(new TextEncoder().encode(JSON.stringify(state)));
}

export function parseSecretOAuthState(value: string | null): SecretOAuthState | null {
  if (!value) return null;
  try {
    const claims: unknown = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (character) =>
          character.charCodeAt(0),
        ),
      ),
    );
    if (
      !isRecord(claims) ||
      typeof claims.path !== "string" ||
      typeof claims.nonce !== "string" ||
      typeof (claims.start ?? "") !== "string"
    )
      return null;
    return {
      path: claims.path,
      nonce: claims.nonce,
      ...(typeof claims.start === "string" && { start: claims.start }),
    };
  } catch {
    return null;
  }
}

// Protocol check required because blob: URLs inherit their creator's origin.
function nextUrlOf(next: unknown, origins: readonly string[]): string | null {
  if (!next) return null;
  const url = URL.canParse(String(next)) ? new URL(String(next)) : null;
  if (!url || url.protocol !== "https:" || !origins.includes(url.origin))
    throw new Error(
      `next is an absolute URL on ${origins.join(" or ")}, got ${JSON.stringify(next)}`,
    );
  return url.href;
}

const MELD_OAUTH_KEYS = new Set(["meld", "urls", "next", "programmatic"]);

export function normalizeSecretOAuth(
  given: unknown,
  nextOrigins: readonly string[] = [],
  cloud: (CloudClient & { origin: string }) | null = null,
  meld?: { path: string; from: { controlPlaneHostname: string; identity?: "simple" } },
): NormalizedSecretOAuthOptions {
  if (!isRecord(given)) throw new Error("secrets.beginOAuth: options is an object");
  const isMeld = given.meld === true;
  if (given.programmatic === true && !isMeld)
    throw codedError("INVALID_INPUT", "secrets.beginOAuth: programmatic requires meld: true");
  let ofMeld: Record<string, unknown> | null = null;
  if (isMeld) {
    const disallowed = Object.keys(given).filter(
      (key) => !MELD_OAUTH_KEYS.has(key) && given[key] !== undefined,
    );
    if (cloud || disallowed.length)
      throw codedError(
        "INVALID_INPUT",
        `secrets.beginOAuth: with meld: true, only urls, next and programmatic may be passed`,
      );
    const peer = meld?.path.match(/^\/secrets\/meld\.(.+)$/)?.[1];
    if (!meld || !peer)
      throw codedError(
        "INVALID_INPUT",
        "secrets.beginOAuth: meld requires a /secrets/meld.<hostname> path",
      );
    const { options: canonical } = meldOAuthOptions({
      to: peer,
      from: meld.from,
      urls: given.urls === undefined ? undefined : originsOf(given.urls),
    });
    ofMeld = {
      ...canonical,
      ...(given.next !== undefined && { next: given.next }),
      ...(given.programmatic === true && { programmatic: true }),
    };
  }
  const install = given.install === true;
  const asked = cloud && isRecord(given.client) ? given.client.accounts : undefined;
  const accounts = (Array.isArray(asked) ? asked : []).filter(
    (each): each is string => typeof each === "string" && /^[A-Za-z0-9-]{1,39}$/.test(each),
  );
  if (
    asked !== undefined &&
    !(Array.isArray(asked) && asked.length <= 20 && accounts.length === asked.length)
  )
    throw codedError(
      "INVALID_INPUT",
      "secrets.beginOAuth: client.accounts is a list of account names at the provider, 20 at most",
    );
  const said = [
    "authorizationEndpoint",
    "tokenEndpoint",
    "clientId",
    "clientSecret",
    "urls",
  ].filter((key) => cloud && given[key] !== undefined);
  if (said.length || (cloud && install && !cloud.installUrl))
    throw codedError(
      "INVALID_INPUT",
      said.length
        ? `secrets.beginOAuth: with a Cloud client, ${said.join(", ")} is the Cloud's to say`
        : `secrets.beginOAuth: the Cloud's client ${cloud?.name} has no install page`,
    );
  const ofCloud = cloud && {
    ...given,
    authorizationEndpoint: install ? cloud.installUrl : cloud.authorizationEndpoint,
    tokenEndpoint: cloud.tokenEndpoint,
    clientId: cloud.clientId,
    urls: cloud.urls,
    scope: given.scope ?? cloud.scopes?.join(" "),
  };
  const options: Record<string, unknown> = ofMeld || ofCloud || given;
  const endpoint = (key: "authorizationEndpoint" | "deviceAuthorizationEndpoint" | "tokenEndpoint") => {
    const url = new URL(String(options[key]));
    if (url.protocol !== "https:")
      throw new Error(`secrets.beginOAuth: ${key} must be an https URL`);
    if (url.username || url.password)
      throw codedError("INVALID_INPUT", `secrets.beginOAuth: ${key} carries no user or password`);
    return url;
  };
  const tokenEndpoint = endpoint("tokenEndpoint");
  const device = given.deviceAuthorizationEndpoint !== undefined;
  const authorizationEndpoint = endpoint(device ? "deviceAuthorizationEndpoint" : "authorizationEndpoint");
  if (device && (cloud || isMeld || options.clientSecret || options.authorizationEndpoint ||
    options.clientAuth !== "none" || options.anyoneWithLink !== true || authorizationEndpoint.origin !== tokenEndpoint.origin))
    throw codedError("INVALID_INPUT", "Device sign-in needs a public client, anyoneWithLink and the token endpoint’s HTTPS origin");
  if (typeof options.clientId !== "string" || !options.clientId)
    throw new Error("secrets.beginOAuth: clientId is required");
  const urls = options.urls === undefined ? [tokenEndpoint.origin] : originsOf(options.urls);
  if (!cloud && !urls.includes(tokenEndpoint.origin))
    throw new Error(
      `secrets.beginOAuth: tokenEndpoint ${tokenEndpoint.origin} is outside the pin ${urls.join(", ")} — the tokens only ever go toward a pinned host`,
    );
  const account = accountLookupOf(options.account, urls);
  const grantedWithin = grantedWithinOf(options.grantedWithin, options.scope, Boolean(cloud));
  const revocationEndpoint = revocationEndpointOf(options.revocationEndpoint, tokenEndpoint.origin);
  const expectAccount = typeof options.expectAccount === "string" ? options.expectAccount : "";
  if ("expectAccount" in options && !expectAccount)
    throw codedError(
      "INVALID_INPUT",
      "secrets.beginOAuth: expectAccount is the account's id, a string",
    );
  if (expectAccount && !account && !cloud)
    throw codedError(
      "INVALID_INPUT",
      "secrets.beginOAuth: expectAccount needs account, the endpoint that names the account of the new tokens",
    );
  const extra: Record<string, string> = {};
  if (isRecord(options.extra))
    for (const [key, value] of Object.entries(options.extra)) extra[key] = String(value);
  const clientSecret = typeof options.clientSecret === "string" ? options.clientSecret : "";
  clientSecretReferenceOf(clientSecret);
  if (String(options.clientId).includes("getSecret("))
    throw codedError(
      "INVALID_INPUT",
      "secrets.beginOAuth: clientId is the client ID itself, never a getSecret placeholder: it is no secret, and it goes into the authorize URL",
    );
  const normalized: NormalizedSecretOAuthOptions = {
    authorizationEndpoint: authorizationEndpoint.href,
    ...(device && { device: true }),
    tokenEndpoint: tokenEndpoint.href,
    clientId: String(options.clientId),
    clientSecret,
    clientAuth: clientAuthOf(options.clientAuth),
    ...(typeof options.scope === "string" && options.scope && { scope: options.scope }),
    urls,
    extra,
    next: nextUrlOf(options.next, nextOrigins),
    account,
    grantedWithin,
    expectAccount: expectAccount || undefined,
    revocationEndpoint,
    use: secretUseOf(options, urls),
    anyoneWithLink: options.anyoneWithLink === true,
    ...(options.straightToProvider === true && { straightToProvider: true }),
    ...(options.programmatic === true && { programmatic: true }),
    ...(cloud && {
      cloud: {
        name: cloud.name,
        origin: cloud.origin,
        redirectUri: cloud.redirectUri,
        install,
        beginEndpoint: cloud.beginEndpoint,
        ...(accounts.length > 0 && { accounts }),
      },
    }),
  };
  return normalized;
}

const AccountLookupInput = v.object({
  url: v.pipe(
    v.string(),
    v.url(),
    v.check((url) => /^https:$/.test(URL.parse(url)?.protocol ?? "")),
  ),
  id: v.pipe(v.string(), v.minLength(1)),
  name: v.optional(v.pipe(v.string(), v.minLength(1))),
  method: v.optional(v.picklist(["GET", "POST"])),
  body: v.optional(v.unknown()),
});

const SCOPE_NAME = /^[^\s,]{1,200}$/;

function grantedWithinOf(value: unknown, scope: unknown, client: boolean): string[] | undefined {
  if (value === undefined) return undefined;
  const within = [...new Set(scopeListOf(value, client))];
  const outside = (typeof scope === "string" ? scope.split(/\s+/) : [])
    .filter(Boolean)
    .filter((each) => !within.includes(each));
  if (outside.length)
    throw codedError(
      "INVALID_INPUT",
      `secrets.beginOAuth: scope asks for ${outside.join(", ")}, which grantedWithin does not hold`,
    );
  return within;
}

function scopeListOf(value: unknown, client: boolean): string[] {
  if (
    client ||
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > 1000 ||
    !value.every((each): each is string => typeof each === "string" && SCOPE_NAME.test(each))
  )
    throw codedError(
      "INVALID_INPUT",
      client
        ? "secrets.beginOAuth: grantedWithin is for a client of your own (clientId)"
        : "secrets.beginOAuth: grantedWithin is a list of scope names, 1 to 1000",
    );
  return value;
}

function revocationEndpointOf(value: unknown, issuer: string): string | undefined {
  if (value === undefined) return undefined;
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:" || url.origin !== issuer || url.username || url.password)
    throw codedError(
      "INVALID_INPUT",
      `secrets.beginOAuth: revocationEndpoint is an https URL on the token endpoint's own origin, ${issuer}`,
    );
  return url.href;
}

export function grantRefusal(granted: string | undefined, within: readonly string[]) {
  const scopes = (granted || "").split(/[\s,]+/).filter(Boolean);
  if (!scopes.length)
    return "The provider did not say which permissions it granted, and this connection keeps only a grant whose permissions it can check. Nothing was kept.";
  const outside = scopes.filter((scope) => !within.includes(scope));
  if (!outside.length) return undefined;
  return `The grant holds permissions that this connection may not hold: ${outside.join(", ")}. Nothing was kept. Connect again, and approve only the permissions that were asked for: do not add any, and do not choose a wider set such as "Full access".`;
}
function accountLookupOf(value: unknown, urls: string[]): AccountLookup | null {
  if (value === undefined) return null;
  const parsed = v.safeParse(AccountLookupInput, value);
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      "secrets.beginOAuth: account is { url, id, name? } — the https endpoint that names the account, and the JSON paths of its id and name",
    );
  const url = new URL(parsed.output.url);
  if (!urls.includes(url.origin))
    throw codedError(
      "INVALID_INPUT",
      `secrets.beginOAuth: account.url ${url.origin} is outside the pin ${urls.join(", ")} — the token only ever goes toward a pinned host`,
    );
  const { method, body } = parsed.output;
  if (body !== undefined && method !== "POST")
    throw codedError("INVALID_INPUT", 'secrets.beginOAuth: account.body goes with method: "POST"');
  return {
    url: url.href,
    id: parsed.output.id,
    name: parsed.output.name || null,
    ...(method === "POST" && { method, body: JSON.stringify(body ?? {}) }),
  };
}

export function accountOf(
  json: unknown,
  lookup: AccountLookup,
): { id: string; name: string | null } {
  const found = jsonPathOf(json, lookup.id);
  const id = typeof found === "number" ? String(found) : typeof found === "string" ? found : "";
  if (!id) throw new Error(`the account endpoint named no account at ${lookup.id}`);
  const name = lookup.name ? jsonPathOf(json, lookup.name) : null;
  return { id, name: typeof name === "string" && name ? name : null };
}

// `a.b.0.c`; a step that ends in `@json` reads a string that holds JSON.
function jsonPathOf(json: unknown, path: string): unknown {
  let value = json;
  for (const step of path.split(".")) {
    const parse = step.endsWith("@json");
    const key = parse ? step.slice(0, -"@json".length) : step;
    if (Array.isArray(value)) value = /^\d+$/.test(key) ? value[Number(key)] : undefined;
    else if (isRecord(value)) value = value[key];
    else return undefined;
    if (parse) {
      if (typeof value !== "string") return undefined;
      try {
        value = JSON.parse(value);
      } catch {
        return undefined;
      }
    }
  }
  return value;
}

// Device authorization is single-use. Neither the device code nor the grant leaves the vault.
export async function beginDevice(
  options: NormalizedSecretOAuthOptions,
  nonce: string,
  send: (request: Request) => Promise<Response>,
) {
  const res = await send(oauthTokenRequest({
    ...options, tokenEndpoint: options.authorizationEndpoint,
    params: { ...options.extra, ...(options.scope && { scope: options.scope }) },
  }));
  const data: unknown = res.ok && await res.json().catch(() => null);
  if (!isRecord(data) || typeof data.device_code !== "string" || !data.device_code ||
      typeof data.verification_uri_complete !== "string" || typeof data.expires_in !== "number" ||
      !(data.expires_in > 0))
    throw new Error(`Device endpoint did not return a complete verification link (HTTP ${res.status})`);
  const url = new URL(data.verification_uri_complete);
  if (url.origin !== new URL(options.authorizationEndpoint).origin || url.username || url.password)
    throw new Error("Unexpected device verification origin");
  const interval = (typeof data.interval === "number" && data.interval > 0 ? data.interval : 5) * 1000;
  const pending: PendingSecretOAuth = {
    options, nonce, redirectUri: "", codeVerifier: "",
    until: Date.now() + Math.min(SECRET_OAUTH_TTL_MS, data.expires_in * 1000),
    device: { code: data.device_code, interval, next: Date.now() + interval },
  };
  return { pending, authorizationUrl: url.href };
}

export async function beginSecretOAuth(
  options: NormalizedSecretOAuthOptions,
  attempt: { redirectUri: string; state: string; nonce: string },
): Promise<{ pending: PendingSecretOAuth; authorizationUrl: string }> {
  const codeVerifier = oauth.generateRandomCodeVerifier();
  const url = new URL(options.authorizationEndpoint);
  const params: Record<string, string | undefined> = options.cloud?.install
    ? { ...options.extra, state: attempt.state }
    : {
        ...options.extra,
        response_type: "code",
        client_id: options.clientId,
        redirect_uri: attempt.redirectUri,
        state: attempt.state,
        code_challenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: "S256",
        scope: options.scope,
      };
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return {
    pending: {
      options,
      redirectUri: attempt.redirectUri,
      codeVerifier,
      nonce: attempt.nonce,
      until: Date.now() + SECRET_OAUTH_TTL_MS,
    },
    authorizationUrl: url.href,
  };
}

export async function completeSecretOAuth(
  pending: PendingSecretOAuth,
  code: string,
  fetchFn: (request: Request) => Promise<Response>,
  clientSecretOf: ClientSecretOf,
  cloudProof = "",
): Promise<SecretRecord> {
  const { options } = pending;
  const { cloud } = options;
  const resource =
    options.extra.resource ||
    new URL(options.authorizationEndpoint).searchParams.get("resource") ||
    undefined;
  const response = await fetchFn(
    oauthTokenRequest({
      tokenEndpoint: options.tokenEndpoint,
      clientId: options.clientId,
      clientSecret: await clientSecretOf(options.clientSecret, options.tokenEndpoint),
      clientAuth: options.clientAuth,
      params: {
        grant_type: "authorization_code",
        code,
        ...(!cloud?.install && {
          redirect_uri: pending.redirectUri,
          code_verifier: pending.codeVerifier,
        }),
        resource,
        ...(cloud && { cloud_proof: cloudProof }),
      },
    }),
  );
  const tokens = await oauthTokensOf(response, "oauth");
  const refresh = {
    kind: "oauth-refresh-token" as const,
    tokenEndpoint: options.tokenEndpoint,
    clientAuth: options.clientAuth,
    resource,
    ...(cloud && { client: { cloud: cloud.name, origin: cloud.origin } }),
  };
  return {
    material: {
      clientId: options.clientId,
      clientSecret: options.clientSecret,
      ...tokens,
    },
    urls: options.urls,
    refresh,
    ...options.use,
  };
}
