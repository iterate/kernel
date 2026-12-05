// host-code.ts — A MEMBER'S SESSION ON A HOST OF THE MIND WITH NO NAVIGATION. A page's script on
// the host asks this Worker, with the member's session cookie (the host is same-site, so a
// `SameSite=Lax` cookie rides its fetch), for a code, and posts the code to the boundary on its
// own host, which gets the host's session for it over its binding (`hostSessionOf`).
//
// THE CODE IS NO OAUTH CODE: the token endpoint does not take it. Only the boundary redeems it,
// and the token goes into the host's `HttpOnly` cookie, so no script holds a token at any point.
// It is for one host, one use and one minute, and for the browser that holds the verifier of its
// challenge, which the boundary keeps in a cookie of that host: a code that another browser was
// given opens nothing.
//
// THE PAGE'S SCRIPT CAN READ THE CODE'S PAYLOAD: the member's address and the id of their session
// here. Neither opens anything: the page is the member's own, and a session's id is no cookie.
import { calculatePKCECodeChallenge, generateRandomCodeVerifier } from "oauth4webapi";
import { z } from "zod";
import { type AskingApp, appOf } from "./asking-app.ts";
import { hostSignInCode, once } from "./authorize.ts";
import {
  clearMemberHintCookie,
  keyOf,
  passkeySessionById,
  sessionOf,
  signed,
  tokenClaimsOf,
} from "./cookies.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import { isMemberSession } from "./members.ts";
import { authorizationServer, hostCallbackOf, mindHostResourceOf, TOKEN_ENDPOINT } from "./oauth.ts";

const CODE_SECONDS = 60;
const AUDIENCE = "host-code";

/** WHICH HOSTS GIVE A MEMBER A SESSION WITH NO PRESS: those whose app says that it is for the
 *  mind's members. On any other host every script of every page could open the member's session
 *  there, so such a host still asks by a navigation, which the member sees. A page of such a host
 *  shows a member's things in a frame of a members' host of the mind, which gets its session
 *  here. `() => true` is every host. */
const givesWithNoPress = (app: Pick<AskingApp, "members">) => app.members;

const Claims = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  session: z.string().min(1),
  host: z.string().min(1),
  challenge: z.string().min(1),
  jti: z.string().min(1),
  exp: z.number(),
});

/** `POST ISSUER_HOST_CODE_PATH` from a page of a mind host, with `challenge` (S256 of a verifier) as a form
 *  field: `{ code }` for a member. The answer is readable by an origin of THIS MIND'S ZONES alone:
 *  another mind's host can be same-site (two minds under one registrable domain), and its fetch
 *  carries the cookie too. A browser with no member's session loses its hint, so a hint that is
 *  stale or forged costs one request. */
export async function hostCodeResponse(env: Env, request: Request): Promise<Response> {
  const origin = mindHostResourceOf(configOf(env), request.headers.get("origin"));
  if (!origin) return Response.json({ error: "origin" }, { status: 403, headers: NO_STORE });
  const headers = new Headers({
    ...NO_STORE,
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    vary: "Origin",
  });
  const refused = (error: string, status: number) =>
    Response.json({ error }, { status, headers });
  const form = await request.formData().catch(() => null);
  const challenge = form?.get("challenge");
  if (typeof challenge !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(challenge))
    return refused("challenge", 400);
  const session = await sessionOf(env, request);
  if (!session || !(await isMemberSession(env, { ...session, method: "passkey" }))) {
    headers.append("set-cookie", clearMemberHintCookie(env));
    return refused("no_member", 401);
  }
  const app = await appOf(env, origin);
  if (!app) return refused("too_many", 429);
  if (!givesWithNoPress(app)) return refused("host", 403);
  const code = await signed(env, AUDIENCE, {
    email: session.email,
    session: session.id,
    host: app.host,
    challenge,
  })
    .setSubject(session.userId)
    .setJti(crypto.randomUUID())
    .setExpirationTime(`${CODE_SECONDS}s`)
    .sign(keyOf(env));
  return Response.json({ code }, { headers });
}

const NO_STORE = { "cache-control": "no-store" };

/** THE HOST'S SESSION FOR A CODE: an access token for the host at `origin`, as the host's own
 *  sign-in gives one, or null. Everything is asked again as the code is taken: the session's row
 *  is live, its person is a member, and the host still gives a session with no press. */
export async function hostSessionOf(
  env: Env,
  ctx: ExecutionContext,
  input: { code: string; verifier: string; origin: string },
): Promise<{ token: string; expiresIn: number } | null> {
  const hostResource = mindHostResourceOf(configOf(env), input.origin);
  const claims = Claims.safeParse(await tokenClaimsOf(env, input.code, AUDIENCE));
  if (!hostResource || !claims.success) return null;
  const { sub, email, session: id, host, challenge, jti, exp } = claims.data;
  if (host !== new URL(hostResource).host) return null;
  if ((await calculatePKCECodeChallenge(input.verifier)) !== challenge) return null;
  if (!(await once(env, `host-code:${jti}`, exp * 1000))) return null;
  const session = await passkeySessionById(env, { session: id, userId: sub, email });
  if (!session || !(await isMemberSession(env, session))) return null;
  const app = await appOf(env, hostResource);
  if (!app || !givesWithNoPress(app)) return null;
  const verifier = generateRandomCodeVerifier();
  const { clientId, code } = await hostSignInCode(
    env,
    session,
    hostResource,
    await calculatePKCECodeChallenge(verifier),
  );
  const answer = await authorizationServer(env, { hostResource }).fetch(
    new Request(`${issuerOf(env)}${TOKEN_ENDPOINT}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: hostCallbackOf(hostResource),
        client_id: clientId,
        code_verifier: verifier,
        resource: hostResource,
      }),
    }),
    env,
    ctx,
  );
  const tokens = z
    .object({ access_token: z.string().min(1), expires_in: z.number() })
    .safeParse(await answer.json().catch(() => null));
  return tokens.success
    ? { token: tokens.data.access_token, expiresIn: tokens.data.expires_in }
    : null;
}
