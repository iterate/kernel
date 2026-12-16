import type { TokenIdentity } from "iterate/workers";
import { mindApiUrlOf } from "iterate/mind-api";
import { SignInMethod } from "iterate/principal";
import { jwtVerify, SignJWT } from "jose";
import * as v from "valibot";
import { formOf, oauthError } from "./gadget/protocol.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import { isMember, isMemberByName } from "./members.ts";
import { mindHostResourceOf, tokenIdentity } from "./oauth.ts";

export const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

const LEAST_SECONDS = 60;

// The Worker's one signing key (./cookies.ts, ./key-tokens.ts). A host token's audience is a mind
// hostname's origin, which is never a cookie's word or the API's URL.
const signingKey = (env: Env) => new TextEncoder().encode(configOf(env).signingKey.exposeSecret());

const Claims = v.object({
  kind: v.literal("host-token"),
  sub: v.pipe(v.string(), v.startsWith("user_")),
  grant: v.pipe(v.string(), v.minLength(1)),
  email: v.pipe(v.string(), v.minLength(1)),
  method: SignInMethod,
  exp: v.number(),
});

const ExchangeForm = v.object({
  grant_type: v.literal(TOKEN_EXCHANGE_GRANT),
  subject_token: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  subject_token_type: v.literal(ACCESS_TOKEN_TYPE),
  requested_token_type: v.optional(v.literal(ACCESS_TOKEN_TYPE)),
  resource: v.pipe(v.string(), v.minLength(1)),
});

export async function hostTokenResponse(env: Env, request: Request): Promise<Response | null> {
  const fields = await formOf(request.clone());
  if (fields.grant_type !== TOKEN_EXCHANGE_GRANT) return null;
  const form = v.safeParse(ExchangeForm, fields);
  if (!form.success)
    return refused(
      "invalid_request",
      "A token exchange here takes subject_token (an access token of this mind's API), subject_token_type and resource (the origin of a hostname of this mind).",
    );
  const config = configOf(env);
  const resource = mindHostResourceOf(config, form.output.resource);
  if (!resource)
    return refused("invalid_target", "The resource is not the origin of a hostname of this mind.");
  // a member's own session for the API: never a key's token, and never a token for another resource
  const subject = await tokenIdentity(
    env,
    form.output.subject_token,
    mindApiUrlOf(config.controlPlaneHostname),
  );
  if (!subject?.member || !subject.principal.email)
    return refused("invalid_request", "The subject token is not a member's live sign-in.");
  // a hostname stamps a person by how they signed in (core/boundary-worker/src/stamp.ts)
  if (!subject.method)
    return refused(
      "invalid_request",
      "This sign-in is older than the hostnames' sign-in and names no way of signing in. Sign in again.",
    );
  const seconds = subject.expiresAt - Math.floor(Date.now() / 1000);
  if (seconds < LEAST_SECONDS)
    return refused("invalid_request", "The subject token is about to end. Renew it first.");
  const token = await new SignJWT({
    kind: "host-token",
    grant: subject.grant,
    email: subject.principal.email,
    method: subject.method,
  } satisfies Omit<v.InferOutput<typeof Claims>, "sub" | "exp">)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuerOf(env))
    .setAudience(resource)
    .setSubject(subject.principal.actor)
    .setIssuedAt()
    .setExpirationTime(subject.expiresAt)
    .sign(signingKey(env));
  console.info({
    event: "auth.host-token-issued",
    actor: subject.principal.actor,
    grant: subject.grant,
    resource,
    seconds,
  });
  return Response.json(
    {
      access_token: token,
      issued_token_type: ACCESS_TOKEN_TYPE,
      token_type: "Bearer",
      expires_in: seconds,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

export async function hostTokenIdentity(
  env: Env,
  token: string,
  resource: string,
): Promise<TokenIdentity | null> {
  if (token.split(".").length !== 3 || !mindHostResourceOf(configOf(env), resource)) return null;
  const claims = await jwtVerify(token, signingKey(env), {
    issuer: issuerOf(env),
    audience: resource,
    algorithms: ["HS256"],
  }).then(
    ({ payload }) => {
      const claims = v.safeParse(Claims, payload);
      return claims.success ? claims.output : undefined;
    },
    () => undefined,
  );
  if (!claims) return null;
  const member =
    claims.method === "passkey"
      ? await isMember(env, claims.email)
      : await isMemberByName(env, claims.email);
  if (!member || !(await grantKept(env, claims.sub, claims.grant))) return null;
  return {
    principal: { actor: claims.sub, email: claims.email },
    grant: claims.grant,
    expiresAt: claims.exp,
    member: true,
    method: claims.method,
  };
}

// Direct KV get (not listUserGrants, which is eventually consistent); key format verified by host-tokens.test.ts.
const grantKept = async (env: Env, userId: string, grantId: string) =>
  (await env.OAUTH_KV.get(`grant:${userId}:${grantId}`)) !== null;

function refused(error: "invalid_request" | "invalid_target", description: string) {
  console.info({ event: "auth.host-token-refused", error, description });
  return oauthError(error, description);
}
