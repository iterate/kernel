// simple-identity.ts — A MIND'S IDENTITY WITH NO KEY, AT THE AUTH WORKER (iterate/simple-identity
// says what it is and why). Four routes, all on the control-plane hostname:
//
//   GET  /.well-known/iterate         ON A SIMPLE MIND ALONE (config `identity: "simple"`): the
//                                     one document. Its id, its owners as hashes, and its OAuth
//                                     client metadata. Nobody signs it: the hostname is the proof.
//                                     A mind with a signed log answers its log there, as before.
//   GET  /.well-known/iterate-client  ON A MIND WITH A SIGNED LOG: its OAuth client metadata, so
//                                     that it too asks another mind for a meld or a sign-in.
//   POST /sign-in/mind/member         ANOTHER MIND ASKS WHOM IT SIGNED IN: `{ token }`, the token
//                                     of a grant for `MIND_SIGN_IN_SCOPE` that a member of this
//                                     mind allowed, → `{ mind, user, member: true }`. Once: the
//                                     grant ends with the answer. No address and no name.
//   GET  /owners/proof?domain=        A PERSON PROVES THAT THEY OWN A SIMPLE MIND: someone signed
//                                     in here with a proven address (a passkey's or a mailed
//                                     code's) asks about the mind at `domain`; this Worker reads
//                                     that mind's document and answers whether it names them.
//
// The meld and the sign-in themselves are this Worker's OAuth server (./authorize.ts, ./oauth.ts)
// and its sign-in with another mind (./mind-sign-in.ts).
import {
  listsOwner,
  mindClientOf,
  type Refused,
  readSimpleIdentity,
  type SimpleIdentity,
  simpleIdentityOf,
} from "iterate/simple-identity";
import { z } from "zod";
import { personSessionOf } from "./cookies.ts";
import { configOf, type Env } from "./env.ts";
import { memberOfToken } from "./oauth.ts";

export const OWNER_PROOF_PATH = "/owners/proof";

type Read = (hostname: string) => Promise<SimpleIdentity | Refused>;
/** What a test replaces: how another mind's document is read. */
export type Deps = { read?: Read };

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
const refused = (error: string, description: string, status = 400) =>
  json({ error, error_description: description }, status);
const notFound = () =>
  new Response("Not found\n", { status: 404, headers: { "cache-control": "no-store" } });

/** GET /.well-known/iterate of a simple mind. A hostname that is not the control plane's answers
 *  404: the document names one hostname. Any site may read it, as it may a mind's log. */
export async function simpleIdentityResponse(env: Env, hostname: string): Promise<Response> {
  const config = configOf(env);
  if (config.identity !== "simple" || hostname !== config.controlPlaneHostname) return notFound();
  return Response.json(await simpleIdentityOf(config), {
    headers: { "cache-control": "no-store", "access-control-allow-origin": "*" },
  });
}

/** GET /.well-known/iterate-client of a mind with a signed log. A simple mind's client metadata
 *  is in its one document, and it is no client by this one (iterate/simple-identity
 *  `mindOfClient`). */
export function mindClientResponse(env: Env, hostname: string): Response {
  const config = configOf(env);
  if (config.identity === "simple" || hostname !== config.controlPlaneHostname) return notFound();
  return json(mindClientOf(config));
}

/** POST /sign-in/mind/member: whom a sign-in's token names. The token is the whole proof, so
 *  nobody is asked who sends; it answers once, within the minute that it lives. */
export async function mindMemberResponse(env: Env, request: Request): Promise<Response> {
  const body = z.object({ token: z.string().min(1).max(512) }).safeParse(
    await request.json().catch(() => null),
  );
  if (!body.success) return refused("invalid_request", "send { token }");
  const member = await memberOfToken(env, body.data.token);
  if (!member) return refused("invalid_token", "no member of this mind allowed that sign-in", 401);
  console.info({ event: "auth.mind-member-named", to: member.clientMind.id });
  return json({ mind: configOf(env).mindId, user: member.userId, member: true });
}

/** GET /owners/proof?domain=<hostname>: whether the person signed in here owns the simple mind
 *  there. A person with no proven address (a guest, a member of another mind) proves nothing:
 *  403. */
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
