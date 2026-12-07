import { AccountFacts } from "./account-facts.ts";
import {
  clearGuestCookie,
  clearMindCookie,
  clearSessionCookies,
  endThisSession,
} from "./cookies.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import { honouredNext } from "./key-rules.ts";
import { errorPage } from "./pages.ts";
import { seeOther } from "./util.ts";

export const SIGN_IN_PATH = "/sign-in";

export const AFTER_SIGN_OUT = "signed-out";

export const signInHref = (next: string) => `${SIGN_IN_PATH}?${new URLSearchParams({ next })}`;

export async function signOutResponse(env: Env, request: Request) {
  if (request.headers.get("origin") !== issuerOf(env))
    return errorPage("Sign out from this site's own page.", 403);
  const form = await request.formData().catch(() => null);
  const next = honouredNext(String(form?.get("next") || ""), configOf(env)) || "/";
  const facts = new AccountFacts();
  await endThisSession(env, request, facts);
  const headers = new Headers();
  for (const cleared of clearSessionCookies(env)) headers.append("set-cookie", cleared);
  // the guest this browser was ends too (./guest-sign-in.ts)
  headers.append("set-cookie", clearGuestCookie);
  headers.append("set-cookie", clearMindCookie);
  return facts.on(seeOther(`${signInHref(next)}&${AFTER_SIGN_OUT}=1`, headers));
}
