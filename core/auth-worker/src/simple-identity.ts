import {
  listsOwner,
  mindClientOf,
  type Refused,
  readSimpleIdentity,
  type SimpleIdentity,
  simpleIdentityOf,
} from "iterate/simple-identity";
import * as v from "valibot";
import { personSessionOf } from "./cookies.ts";
import { configOf, type Env } from "./env.ts";
import { memberOfToken } from "./oauth.ts";
import { noStoreJson as json } from "./util.ts";

export const OWNER_PROOF_PATH = "/owners/proof";

type Read = (hostname: string) => Promise<SimpleIdentity | Refused>;
export type Deps = { read?: Read };

const refused = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);
const notFound = () =>
  new Response("Not found\n", { status: 404, headers: { "cache-control": "no-store" } });

export async function simpleIdentityResponse(env: Env, hostname: string): Promise<Response> {
  const config = configOf(env);
  if (config.identity !== "simple" || hostname !== config.controlPlaneHostname) return notFound();
  return Response.json(await simpleIdentityOf(config), {
    headers: { "cache-control": "no-store", "access-control-allow-origin": "*" },
  });
}

export function mindClientResponse(env: Env, hostname: string): Response {
  const config = configOf(env);
  if (config.identity === "simple" || hostname !== config.controlPlaneHostname) return notFound();
  return json(mindClientOf(config));
}

export async function mindMemberResponse(env: Env, request: Request): Promise<Response> {
  const body = v.safeParse(
    v.object({ token: v.pipe(v.string(), v.minLength(1), v.maxLength(512)) }),
    await request.json().catch(() => null),
  );
  if (!body.success) return refused("invalid_request", "send { token }");
  const member = await memberOfToken(env, body.output.token);
  if (!member) return refused("invalid_token", "no member of this mind allowed that sign-in", 401);
  console.info({ event: "auth.mind-member-named", to: member.clientMind.id });
  return json({ mind: configOf(env).mindId, user: member.userId, member: true });
}

export async function ownerProofResponse(
  env: Env,
  request: Request,
  { read = (hostname: string) => readSimpleIdentity(hostname) }: Deps = {},
): Promise<Response> {
  const session = await personSessionOf(env, request);
  if (!session) return refused("login_required", "sign in first", 401);
  if (session.method !== "passkey" && session.method !== "email")
    return refused("access_denied", "this sign-in proved no address", 403);
  const domain = new URL(request.url).searchParams.get("domain") || "";
  const identity = await read(domain);
  if ("refused" in identity) return refused("not_found", identity.refused, 404);
  return json({
    mind: identity.mind,
    hostname: domain,
    owner: await listsOwner(identity, session.email),
  });
}
