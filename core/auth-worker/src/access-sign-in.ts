import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import * as v from "valibot";
import { AccountFacts } from "./account-facts.ts";
import { isOwner } from "./config.ts";
import { sessionCookie } from "./cookies.ts";
import { isDevMind } from "./dev-mind.ts";
import { enrolmentCookie, FIRST_PASSKEY_PATH } from "./enrolment.ts";
import { configOf, type Env, explicitFirstPasskeyNext, homepageOf } from "./env.ts";
import { isMember } from "./members.ts";
import { errorPage } from "./pages.ts";
import { signInHref } from "./sign-in.ts";
import { userOf } from "./users.ts";
import { seeOther } from "./util.ts";

const AccessClaims = v.object({
  type: v.literal("app"),
  email: v.pipe(v.string(), v.email(), v.toLowerCase()),
});

export async function accessSignInResponse(env: Env, request: Request) {
  const url = new URL(request.url);
  if (url.pathname !== "/sign-in/access" || request.method !== "GET") return null;
  const config = configOf(env);
  const mind = config.controlPlaneHostname;
  const next = explicitFirstPasskeyNext(url.searchParams.get("next"), env) || homepageOf(env);
  const refusal = (outcome: string, words: string) => {
    console.info({ event: "auth.cloudflare-access-proof", outcome });
    return errorPage(words, 403, undefined, [{ href: signInHref(next), label: "Sign in" }]);
  };
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token)
    return refusal(
      "no token",
      "Cloudflare Access sent no proof of an email address with this request, so it signs nobody in. Sign in with your passkey.",
    );
  const team = `https://${config.cloudflareAccessTeamDomain}`;
  const claims = await jwtVerify(token, teamKeysOf(team), {
    algorithms: ["RS256"],
    issuer: team,
    audience: config.cloudflareAccessAudienceTag,
    requiredClaims: ["exp"],
  }).then(
    ({ payload }) => v.safeParse(AccessClaims, payload),
    (error: unknown) => (error instanceof errors.JOSEError ? error : Promise.reject(error)),
  );
  if (claims instanceof errors.JWTExpired)
    return refusal("expired", "Cloudflare's proof of your email address is over. Sign in again.");
  if (claims instanceof errors.JOSEError || !claims.success)
    return refusal(
      claims instanceof errors.JOSEError ? claims.message : "no token of a person's sign-in",
      `This is no proof of an email address that Cloudflare Access made for ${mind}. Sign in again.`,
    );
  if (await isDevMind(env)) {
    const signedIn = await devMindSessionCookie(env, request, claims.output.email);
    if ("refused" in signedIn) return refusal("no owner of a dev mind", signedIn.refused);
    console.info({ event: "auth.cloudflare-access-proof", outcome: "dev mind" });
    const headers = new Headers();
    for (const cookie of signedIn.cookies) headers.append("set-cookie", cookie);
    return signedIn.facts.on(seeOther(next, headers));
  }
  const opened = await enrolmentCookie(env, request, claims.output.email, "cloudflare-access");
  // an address that is no owner's, or an owner who has or had a passkey: the page says which
  if ("refused" in opened) return refusal("no owner with no passkey yet", opened.refused);
  console.info({ event: "auth.cloudflare-access-proof", outcome: "proven" });
  return opened.facts.on(
    seeOther(
      `${FIRST_PASSKEY_PATH}?${new URLSearchParams({ next })}`,
      new Headers({ "set-cookie": opened.setCookie }),
    ),
  );
}

export async function devMindSessionCookie(
  env: Env,
  request: Request,
  email: string,
): Promise<{ cookies: string[]; facts: AccountFacts } | { refused: string }> {
  const mind = configOf(env).controlPlaneHostname;
  if (!isOwner(configOf(env), email) || !(await isMember(env, email)))
    return {
      refused: `${email} is not an owner of ${mind}, and Cloudflare Access signs in an owner alone.`,
    };
  const user = await userOf(env.DB, email);
  const { setCookie, hint, session } = await sessionCookie(env, request, user, null);
  console.info({ event: "auth.signed-in", method: "dev-mind", userId: user.id });
  const facts = new AccountFacts();
  facts.add(user.id, {
    type: "events.iterate.com/account/signed-in",
    payload: { method: "dev-mind", session, at: Date.now() },
  });
  return { cookies: [setCookie, hint], facts };
}

const teamKeys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function teamKeysOf(team: string) {
  const known = teamKeys.get(team) || createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`));
  teamKeys.set(team, known);
  return known;
}
