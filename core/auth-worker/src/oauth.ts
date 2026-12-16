import { gadgetOrigin, gadgetPhotos, type GadgetPhoto } from "./gadget/catalog.ts";
import {
  GrantType,
  OAuthAuthorizationServer,
  OAuthError,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";
import { mindApiUrlOf } from "iterate/mind-api";
import { type MindConfig, controlPlaneOriginOf, zoneOf } from "iterate/mind-config";
import { SignInMethod } from "iterate/principal";
import { retiredClient } from "./retired-clients.ts";
import { INSTALLER_USER } from "./installer.ts";
import { MELD_SCOPE, MIND_SIGN_IN_SCOPE } from "iterate/simple-identity";
import type { TokenIdentity } from "iterate/workers";
import * as v from "valibot";
import { AccountFacts } from "./account-facts.ts";
import { appOf } from "./asking-app.ts";
import { admitted, TOO_MANY } from "./gadget/limits.ts";
import { CALLBACK_PATH as GADGET_CALLBACK_PATH } from "./gadget/protocol.ts";
import { isBlocked } from "./blocked.ts";
import type { Reach } from "./cookies.ts";
import { tokenAudiencesOf } from "./config.ts";
import { isMember, isMemberByName } from "./members.ts";
import { configOf, type Env, issuerOf } from "./env.ts";

export const AUTHORIZE_ENDPOINT = "/oauth2/auth";
export const TOKEN_ENDPOINT = "/oauth2/token";
export const CLIENT_REGISTRATION_ENDPOINT = "/oauth2/register";
export const USERINFO_ENDPOINT = "/oauth2/userinfo";

const OAuthScope = v.picklist(["iterate", "identity"]);
const MIND_SCOPES = [MELD_SCOPE, MIND_SIGN_IN_SCOPE];

export function grantedScopes(requested: readonly string[], hostResource: boolean): string[] | null {
  if (!hostResource && requested.length === 1 && MIND_SCOPES.includes(requested[0]!))
    return [requested[0]!];
  const scope = hostResource ? "identity" : "iterate";
  return requested.length === 0 || requested.includes(scope) ? [scope] : null;
}

export function mindHostResourceOf(
  config: Pick<MindConfig, "controlPlaneHostname" | "zones">,
  resource: string | null | undefined,
) {
  if (!resource || !URL.canParse(resource)) return null;
  const url = new URL(resource);
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.origin !== resource ||
    !zoneOf(config, url.hostname) ||
    url.origin === controlPlaneOriginOf(config)
  )
    return null;
  return resource;
}

/** An external origin (Clerk-style third-party app or local dev server) that may obtain an
 *  origin-scoped `identity` token — NEVER `iterate` scope and NEVER whole-mind authority.
 *  Accepts `https://<host>(:port)` and loopback `http://localhost(:port)` / `http://127.0.0.1(:port)`. */
export function externalIdentityResourceOf(
  config: Pick<MindConfig, "controlPlaneHostname" | "zones">,
  resource: string | null | undefined,
) {
  if (!resource || !URL.canParse(resource)) return null;
  const url = new URL(resource);
  if (url.origin !== resource) return null;
  if (url.origin === controlPlaneOriginOf(config)) return null;
  if (mindHostResourceOf(config, resource)) return null;
  const isHttps = url.protocol === "https:";
  const isLoopbackHttp =
    url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (!isHttps && !isLoopbackHttp) return null;
  return resource;
}

/** Any origin that may hold a scoped `identity` token: a mind hostname OR an external origin. */
export function identityResourceOf(
  config: Pick<MindConfig, "controlPlaneHostname" | "zones">,
  resource: string | null | undefined,
) {
  return mindHostResourceOf(config, resource) ?? externalIdentityResourceOf(config, resource);
}

export function knownResourceOf(env: Env, resource: string): string {
  const config = configOf(env);
  if (tokenAudiencesOf(config).includes(resource) || !URL.canParse(resource)) return resource;
  return mindHostResourceOf(config, new URL(resource).origin) || resource;
}

export async function withKnownResource(env: Env, request: Request): Promise<Request> {
  const url = new URL(request.url);
  const asked = url.searchParams.get("resource");
  if (asked && knownResourceOf(env, asked) !== asked) {
    url.searchParams.set("resource", knownResourceOf(env, asked));
    return new Request(url, request);
  }
  const type = request.headers.get("content-type") || "";
  if (request.method !== "POST" || !type.startsWith("application/x-www-form-urlencoded"))
    return request;
  const form = new URLSearchParams(await request.clone().text());
  const named = form.get("resource");
  if (!named || knownResourceOf(env, named) === named) return request;
  form.set("resource", knownResourceOf(env, named));
  return new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body: form.toString(),
  });
}

const GrantFields = v.strictObject({
  userId: v.pipe(v.string(), v.startsWith("user_")),
  email: v.string(),
  method: v.optional(SignInMethod),
  name: v.optional(v.pipe(v.string(), v.minLength(1))),
  mind: v.optional(v.strictObject({ id: v.pipe(v.string(), v.minLength(1)), hostname: v.pipe(v.string(), v.minLength(1)), userId: v.pipe(v.string(), v.minLength(1)) })),
  standingByMethod: v.optional(v.literal(true)),
  clientMind: v.optional(v.strictObject({
      id: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
      hostname: v.pipe(v.string(), v.minLength(1)),
      for: v.picklist(["meld", "sign-in"]),
    })),
  installer: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{16}$/))),
  deadline: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
  letIn: v.optional(v.strictObject({
      reason: v.string(),
      clientName: v.string(),
      signer: v.optional(v.strictObject({ actor: v.string(), key: v.string() })),
    })),
});
const markedHasMethod = (grant: v.InferOutput<typeof GrantFields>) =>
  grant.installer
    ? !grant.method && Boolean(grant.clientMind) && grant.userId === INSTALLER_USER
    : (Boolean(grant.method) || !grant.standingByMethod) && grant.userId !== INSTALLER_USER;
const MARKED_HAS_METHOD = {
  message:
    "a grant with standingByMethod names its method, and the installer's is a mind's with none",
};
export const GrantProps = v.pipe(GrantFields, v.check(grant => markedHasMethod(grant), MARKED_HAS_METHOD.message));
export type GrantProps = v.InferOutput<typeof GrantProps>;

// The grant's id, which the library's validation does not report.
const TokenProps = v.pipe(
  v.strictObject({ ...GrantFields.entries, grantId: v.pipe(v.string(), v.minLength(1)) }),
  v.check(grant => markedHasMethod(grant), MARKED_HAS_METHOD.message),
);

const SESSION_IDLE_SECONDS = 7 * 24 * 3600;
const ACCESS_TOKEN_SECONDS = 3600;
const MEMBER_ANSWER_SECONDS = 60;
const HOST_ACCESS_TOKEN_SECONDS = 24 * 3600;
const GUEST_HOST_ACCESS_TOKEN_SECONDS = 4 * 3600;
const CLIENT_REGISTRATION_SECONDS = 2 * SESSION_IDLE_SECONDS;
// The library would take up to 1 MiB; it caps a client metadata document at 5 KiB.
const CLIENT_METADATA_MAX_CHARACTERS = 4096;

export function authorizationServer(
  env: Env,
  { hostResource, facts, retiredRefresh }: {
    hostResource?: string | null;
    facts?: AccountFacts;
    retiredRefresh?: boolean;
  } = {},
) {
  const audiences = tokenAudiencesOf(configOf(env));
  return new OAuthAuthorizationServer<Env>({
    issuer: issuerOf(env),
    resources: hostResource ? [...audiences, hostResource] : audiences,
    authorizeEndpoint: AUTHORIZE_ENDPOINT,
    tokenEndpoint: TOKEN_ENDPOINT,
    clientRegistrationEndpoint: CLIENT_REGISTRATION_ENDPOINT,
    clientRegistrationTTL: CLIENT_REGISTRATION_SECONDS,
    // anyone may register, so each registration is counted and kept small
    clientRegistrationCallback: async ({ clientMetadata, request }) => {
      if (JSON.stringify(clientMetadata).length > CLIENT_METADATA_MAX_CHARACTERS)
        return {
          description: `Client metadata may be ${CLIENT_METADATA_MAX_CHARACTERS} characters at most.`,
          status: 413,
        };
      if (!(await admitted(env, "registration", request)))
        return { code: "temporarily_unavailable", description: TOO_MANY, status: 429 };
    },
    // the library advertises CIMD only with the Worker's `global_fetch_strictly_public` flag too
    // For existing iOS and gadget renewals use the original public client in oauthEnv. The
    // provider still verifies the refresh token, its client, scope and audience.
    clientIdMetadataDocumentEnabled: !retiredRefresh,
    scopesSupported: OAuthScope.options,
    accessTokenTTL: ACCESS_TOKEN_SECONDS,
    refreshTokenTTL: SESSION_IDLE_SECONDS,
    refreshTokenIdleTTL: SESSION_IDLE_SECONDS,
    tokenExchangeCallback: (input) => grantLifetime(env, input, facts || new AccountFacts()),
    // the wire stays generic; `detail` is never a secret
    onError: ({ code, status, internal }) => {
      console.warn({
        event: "oauth.refusal",
        code,
        status,
        category: internal.category,
        reason: internal.reason,
        detail: internal.detail instanceof Error ? String(internal.detail) : internal.detail,
      });
    },
  });
}

export function originClientOf(clientId: string) {
  if (!URL.canParse(clientId)) return null;
  const parsed = new URL(clientId);
  if (clientId !== parsed.origin || parsed.username || parsed.password) return null;
  const loopback =
    parsed.hostname === "localhost" ||
    parsed.hostname.endsWith(".localhost") ||
    parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return null;
  return {
    clientId,
    clientName: parsed.hostname,
    redirectUris: [`${clientId}/`],
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    tokenEndpointAuthMethod: "none" as const,
  };
}

export function oauthEnv(env: Env, renewal?: ReturnType<typeof retiredClient>): Env {
  const kv = env.OAUTH_KV;
  const wrapped = new Proxy(kv, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return (key: string, ...rest: unknown[]) => {
          if (typeof key === "string" && key.startsWith("client:")) {
            const id = key.slice("client:".length);
            const client = id === renewal?.clientId ? renewal : originClientOf(id);
            if (client) {
              const type =
                typeof rest[0] === "string"
                  ? rest[0]
                  : (rest[0] as { type?: string } | undefined)?.type;
              return Promise.resolve(type === "json" ? client : JSON.stringify(client));
            }
          }
          return (target.get as (...args: unknown[]) => unknown)(key, ...rest);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, OAUTH_KV: wrapped };
}

export const oauthHelpers = (env: Env, hostResource?: string | null) => {
  const wrapped = oauthEnv(env);
  return authorizationServer(wrapped, { hostResource }).getOAuthApi(wrapped);
};

export async function tokenIdentity(
  env: Env,
  token: string,
  resource: string,
): Promise<TokenIdentity | null> {
  if (new TextEncoder().encode(token).byteLength > 256) return null;
  const config = configOf(env);
  const mindHost = mindHostResourceOf(config, resource);
  const identityResource = identityResourceOf(config, resource);
  if (!identityResource && !tokenAudiencesOf(config).includes(resource)) return null;
  const validated = await authorizationServer(env, { hostResource: identityResource }).validateToken(
    resource,
    token,
    env,
  );
  if (!validated) return null;
  const props = v.safeParse(TokenProps, validated.props);
  if (!props.success || props.output.userId !== validated.userId) return null;
  // a mind's grant is never the person who approved it (`mindOfToken`, `memberOfToken`)
  if (props.output.clientMind) return null;
  const deadline = deadlineOf(props.output);
  const expiresAt = deadline
    ? Math.min(validated.expiresAt, Math.floor(deadline / 1000))
    : validated.expiresAt;
  const isExternalIdentity = Boolean(identityResource && !mindHost);
  const member = await grantIsMembers(env, props.output);
  if (expiresAt * 1000 <= Date.now() || (!identityResource && !member)) return null;
  // a member is never blocked, so only a host/external identity token asks
  if ((!member || isExternalIdentity) && (await isBlocked(env, props.output.email))) return null;
  // a guest has a name and no address: the key of their row stays here
  if (props.output.method === "guest") {
    if (!mindHost || !(await appOf(env, mindHost))?.signIn.includes("guest")) return null;
    return {
      principal: { actor: props.output.userId },
      grant: props.output.grantId,
      expiresAt,
      member: false,
      method: "guest",
      name: props.output.name,
    };
  }
  if (props.output.method === "mind") {
    const { mind, name } = props.output;
    if (!mindHost || !mind || !(await appOf(env, mindHost))?.signIn.includes("mind"))
      return null;
    return {
      principal: { actor: props.output.userId },
      grant: props.output.grantId,
      expiresAt,
      member: false,
      method: "mind",
      name,
      mind,
    };
  }
  return {
    principal: { actor: props.output.userId, email: props.output.email },
    grant: props.output.grantId,
    expiresAt,
    // External (Clerk-mode) origins never inherit mind-member authority.
    member: isExternalIdentity ? false : member,
    method: props.output.method,
  };
}

async function mindGrantOf(env: Env, token: string, purpose: "meld" | "sign-in") {
  if (new TextEncoder().encode(token).byteLength > 256) return null;
  const resource = mindApiUrlOf(configOf(env).controlPlaneHostname);
  const validated = await authorizationServer(env).validateToken(resource, token, env);
  if (!validated) return null;
  const props = v.safeParse(TokenProps, validated.props);
  if (!props.success || props.output.userId !== validated.userId) return null;
  const { clientMind } = props.output;
  if (clientMind?.for !== purpose || validated.expiresAt * 1000 <= Date.now()) return null;
  if (!(await mindGrantStands(env, props.output))) return null;
  return { grant: props.output, clientMind, expiresAt: validated.expiresAt };
}

export async function mindOfToken(env: Env, token: string) {
  const found = await mindGrantOf(env, token, "meld");
  if (!found) return null;
  return {
    principal: {
      // the id that the mind proved when it asked (`mindOfClient`): its log's, if it publishes one
      actor: found.clientMind.id,
      kind: "mind" as const,
      hostname: found.clientMind.hostname,
    },
    expiresAt: found.expiresAt,
  };
}

export async function memberOfToken(env: Env, token: string) {
  const found = await mindGrantOf(env, token, "sign-in");
  if (!found) return null;
  await oauthHelpers(env).revokeGrant(found.grant.grantId, found.grant.userId);
  return { userId: found.grant.userId, clientMind: found.clientMind };
}

const mindGrantStands = async (env: Env, grant: GrantProps) =>
  grant.installer
    ? true
    : grant.clientMind?.for === "meld" && grant.method === "mind"
      ? grant.mind?.id === grant.clientMind.id
      : grantIsMembers(env, grant);

const grantIsMembers = async (env: Env, grant: GrantProps) =>
  grant.method === "passkey"
    ? isMember(env, grant.email)
    : !grant.standingByMethod &&
      (grant.method === "email" || !grant.method) &&
      isMemberByName(env, grant.email);

const deadlineOf = (grant: GrantProps) =>
  // a mind's grant is no person's session: it has no deadline (`grantLifetimeOf`)
  grant.clientMind
    ? undefined
    : grant.letIn || grant.method === "mind"
      ? grant.deadline || 1
      : undefined;

async function grantLifetime(
  env: Env,
  input: TokenExchangeCallbackOptions<Env>,
  facts: AccountFacts,
): Promise<TokenExchangeCallbackResult> {
  const parsed = v.safeParse(GrantProps, input.props);
  const refused = (reason: string, description: string) => {
    if (parsed.success)
      facts.add(parsed.output.userId, {
        type: "events.iterate.com/account/grant-ended",
        payload: { grantId: input.grantId },
        idempotencyKey: `account/grant-ended/${input.grantId}`,
      });
    return new OAuthError("invalid_grant", {
      description,
      internal: { category: "grant-lifetime", reason },
    });
  };
  if (!parsed.success || parsed.output.userId !== input.userId)
    throw refused("props_invalid", "The session is no longer active.");
  const grant = parsed.output;
  const hostResource = identityResourceOf(configOf(env), input.resource);
  // a mind's grant is for the API alone, and stands by its own rule
  if (grant.clientMind && (hostResource || !(await mindGrantStands(env, grant))))
    throw refused("mind-grant-ended", "The session is no longer active.");
  if (!grant.clientMind && !hostResource && !(await grantIsMembers(env, grant)))
    throw refused("not-member", "The session is no longer active.");
  if (hostResource && (await isBlocked(env, grant.email)))
    throw refused("blocked", "The session is no longer active.");
  const lifetime = grantLifetimeOf(grant, {
    refresh: input.grantType !== GrantType.AUTHORIZATION_CODE,
    host: Boolean(hostResource),
    now: Date.now(),
  });
  if (lifetime === "deadline_passed") throw refused(lifetime, "The session has expired.");
  if (lifetime === "guest_no_refresh")
    throw refused(lifetime, "A guest's session is not renewed here. Open the page again.");
  if (lifetime === "mind_no_refresh")
    throw refused(lifetime, "A sign-in by another mind is not renewed here. Open the page again.");
  if (lifetime === "member_no_refresh")
    throw refused(lifetime, "A sign-in with a mind is asked once. Sign in again.");
  if (lifetime === "let_in_no_refresh")
    throw refused(lifetime, "Being let in cannot be renewed. Ask again.");
  return { accessTokenProps: { ...grant, grantId: input.grantId }, ...lifetime };
}

export function grantLifetimeOf(
  grant: GrantProps,
  exchange: { refresh: boolean; host: boolean; now: number },
):
  | { accessTokenTTL: number; refreshTokenTTL?: number }
  | "deadline_passed"
  | "let_in_no_refresh"
  | "guest_no_refresh"
  | "mind_no_refresh"
  | "member_no_refresh" {
  if (grant.clientMind?.for === "sign-in")
    return exchange.refresh
      ? "member_no_refresh"
      : { accessTokenTTL: MEMBER_ANSWER_SECONDS, refreshTokenTTL: 0 };
  // A MELD lives as any grant that its client keeps refreshing: the other mind's vault does.
  if (grant.clientMind) return { accessTokenTTL: ACCESS_TOKEN_SECONDS };
  const deadline = deadlineOf(grant);
  if (grant.method === "guest" && exchange.refresh) return "guest_no_refresh";
  if (grant.method === "guest" && exchange.host)
    return { accessTokenTTL: GUEST_HOST_ACCESS_TOKEN_SECONDS, refreshTokenTTL: 0 };
  if (grant.method === "mind") {
    const remaining = Math.floor(((deadline || 1) - exchange.now) / 1000);
    if (!exchange.host || remaining < 60) return "deadline_passed";
    if (exchange.refresh) return "mind_no_refresh";
    return { accessTokenTTL: remaining, refreshTokenTTL: 0 };
  }
  if (!deadline && exchange.host) return { accessTokenTTL: HOST_ACCESS_TOKEN_SECONDS };
  if (!deadline) return { accessTokenTTL: ACCESS_TOKEN_SECONDS };
  const remaining = Math.floor((deadline - exchange.now) / 1000);
  // KV's shortest expiry, below which the library refuses a lifetime.
  if (remaining < 60) return "deadline_passed";
  if (exchange.refresh) return "let_in_no_refresh";
  return { accessTokenTTL: remaining, refreshTokenTTL: remaining };
}

export async function tokenEndpointResponse(env: Env, request: Request, ctx: ExecutionContext) {
  const form = await request
    .clone()
    .formData()
    .catch(() => null);
  const facts = new AccountFacts();
  const resource = form?.get("resource");
  const renewal = retiredClient(env, form, request);
  const wrapped = oauthEnv(env, renewal);
  const server = authorizationServer(wrapped, {
    retiredRefresh: !!renewal,
    hostResource: identityResourceOf(configOf(env), typeof resource === "string" ? resource : null),
    facts,
  });
  const token = form?.get("token");
  const [userId, grantId] = typeof token === "string" ? token.split(":") : [];
  if (form?.has("grant_type") || !userId || !grantId)
    return facts.on(await server.fetch(request, wrapped, ctx));
  const helpers = server.getOAuthApi(wrapped);
  const before = await grantHeld(helpers, userId, grantId);
  const response = await server.fetch(request, wrapped, ctx);
  if (before && !(await grantHeld(helpers, userId, grantId)))
    facts.add(userId, {
      type: "events.iterate.com/account/grant-ended",
      payload: { grantId },
      idempotencyKey: `account/grant-ended/${grantId}`,
    });
  return facts.on(response);
}

export async function endGrantsOf(env: Env, userId: string, facts: AccountFacts) {
  const helpers = oauthHelpers(env);
  const grants: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await helpers.listUserGrants(userId, { cursor });
    grants.push(...page.items.map((grant) => grant.id));
    cursor = page.cursor;
  } while (cursor);
  for (const grantId of grants) {
    await helpers.revokeGrant(grantId, userId);
    facts.add(userId, {
      type: "events.iterate.com/account/grant-ended",
      payload: { grantId },
      idempotencyKey: `account/grant-ended/${grantId}`,
    });
  }
}

export type SignIn = {
  id: string;
  userId: string;
  clientId: string;
  clientName: string;
  resource?: string;
  redirectUri?: string;
  goesTo?: string;
  gadget: boolean;
  scopes: string[];
  gadgetModel?: string;
  logoUri?: string;
  clientDomain?: string;
  createdAt: number;
  endsAt?: number;
  renews: boolean;
  renewedAt?: number;
  until?: number;
};

export const SignInMetadata = v.object({
  clientName: v.string(),
  method: v.fallback(v.optional(SignInMethod), undefined),
  resource: v.optional(v.string()),
  logoUri: v.optional(v.string()),
  gadgetModel: v.optional(v.string()),
  until: v.optional(v.number()),
});
export type SignInMetadata = v.InferOutput<typeof SignInMetadata>;
// Only persisted grants may carry the previous model field.
const storedSignIn = v.object({ ...SignInMetadata.entries, deviceModel: v.optional(v.string()) });

export type ClientWithAccess = {
  clientId: string;
  name: string;
  redirectUri?: string;
  goesTo?: string;
  gadget: boolean;
  logoUri?: string;
  clientDomain?: string;
  signIns: SignIn[];
  gadgetPhoto?: GadgetPhoto;
};

export async function sessionsByClientOf(
  env: Env,
  userId: string,
  reach: Reach,
): Promise<ClientWithAccess[]> {
  const clients = new Map<string, ClientWithAccess>();
  for (const signIn of await signInsOf(env, userId, reach)) {
    const client = clients.get(signIn.clientId);
    if (client) {
      client.signIns.push(signIn);
      continue;
    }
    clients.set(signIn.clientId, {
      clientId: signIn.clientId,
      name: signIn.clientName,
      redirectUri: signIn.redirectUri,
      goesTo: signIn.goesTo,
      gadget: signIn.gadget,
      logoUri: signIn.logoUri,
      clientDomain: signIn.clientDomain,
      signIns: [signIn],
    });
  }
  const photo = gadgetPhotos(env);
  const list = [...clients.values()];
  await Promise.all(list.map(async (client) => {
    // A shared installer can sign in different boards under one client.
    const model = client.signIns[0]?.gadgetModel;
    if (client.signIns.some((signIn) => signIn.gadgetModel !== model)) return;
    const image = await photo({ ...client, model });
    if (image) client.gadgetPhoto = image;
  }));
  return list;
}

export async function endAccess(
  env: Env,
  userId: string,
  reach: Reach,
  which: { signIn: string } | { client: string },
  facts: AccountFacts,
): Promise<number> {
  const helpers = oauthHelpers(env);
  const ending = (await signInsOf(env, userId, reach)).filter((signIn) =>
    "signIn" in which ? signIn.id === which.signIn : signIn.clientId === which.client,
  );
  for (const signIn of ending) {
    await helpers.revokeGrant(signIn.id, userId);
    facts.add(userId, {
      type: "events.iterate.com/account/grant-ended",
      payload: { grantId: signIn.id },
      idempotencyKey: `account/grant-ended/${signIn.id}`,
    });
  }
  return ending.length;
}

async function signInsOf(env: Env, userId: string, reach: Reach): Promise<SignIn[]> {
  const helpers = oauthHelpers(env);
  const signIns: SignIn[] = [];
  const origin = gadgetOrigin(env);
  let cursor: string | undefined;
  do {
    const page = await helpers.listUserGrants(userId, { cursor });
    for (const grant of page.items) {
      const parsed = v.safeParse(storedSignIn, grant.metadata);
      const metadata = parsed.success ? parsed.output : undefined;
      if (reach !== "all" && metadata?.method !== reach) continue;
      const renewedAt = grant.expiresAt && grant.expiresAt - SESSION_IDLE_SECONDS;
      const renews =
        !metadata?.until && !!renewedAt && renewedAt >= grant.createdAt - 60;
      const gadget = grant.redirectUri === `${issuerOf(env)}${GADGET_CALLBACK_PATH}`;
      // On old grants the issuer recorded deviceModel for the matching client.
      // Ignore its retired local URL and resolve that target in today's catalogue.
      const retiredPhoto =
        gadget && metadata?.deviceModel && metadata.gadgetModel === undefined &&
        origin && metadata.logoUri?.startsWith(origin + "/") &&
        /^\/device-images\/[a-z0-9_-]{1,90}\.(?:jpg|png|webp)$/.test(metadata.logoUri.slice(origin.length));
      signIns.push({
        id: grant.id,
        userId,
        clientId: grant.clientId,
        // a client that gave no name is kept by its id, which says nothing to a person
        clientName:
          metadata?.clientName && metadata.clientName !== grant.clientId
            ? metadata.clientName
            : "",
        resource: metadata?.resource,
        redirectUri: grant.redirectUri,
        goesTo: URL.canParse(grant.redirectUri || "")
          ? new URL(grant.redirectUri!).host
          : undefined,
        gadget,
        scopes: grant.scope,
        logoUri: retiredPhoto ? undefined : metadata?.logoUri,
        gadgetModel: metadata?.gadgetModel ?? metadata?.deviceModel,
        // as the library says it on the consent page: a client ID that is a document or origin on a domain
        clientDomain: /^https:\/\/[^/]+\/./.test(grant.clientId)
          ? new URL(grant.clientId).hostname
          : originClientOf(grant.clientId)?.clientName,
        createdAt: grant.createdAt,
        endsAt: grant.expiresAt,
        renews,
        renewedAt: renews && renewedAt && renewedAt > grant.createdAt + 60 ? renewedAt : undefined,
        until: metadata?.until,
      });
    }
    cursor = page.cursor;
  } while (cursor);
  return signIns.sort((a, b) => b.createdAt - a.createdAt);
}

async function grantHeld(
  helpers: ReturnType<typeof oauthHelpers>,
  userId: string,
  grantId: string,
): Promise<boolean> {
  let cursor: string | undefined;
  do {
    const page = await helpers.listUserGrants(userId, { cursor });
    if (page.items.some((grant) => grant.id === grantId)) return true;
    cursor = page.cursor;
  } while (cursor);
  return false;
}
