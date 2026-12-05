// host-session.ts — A MEMBER'S SESSION ON THIS HOST WITH NO NAVIGATION, for a page's script. The
// script never holds a token: the session is the boundary's `HttpOnly` cookie.
import { MEMBER_HINT_COOKIE } from "../principal.ts";
import { HOST_CODE_BEGIN_PATH, HOST_CODE_PATH } from "../workers.ts";

/** Whether this browser says that a member may be signed in at the mind's issuer. It proves
 *  nothing: a page that shows a member's things asks the server, which reads the session. */
export const hasMemberHint = (cookies: string) =>
  cookies.split(";").some((pair) => pair.trim() === `${MEMBER_HINT_COOKIE}=1`);

type Browser = {
  cookies: string;
  fetch: typeof fetch;
  /** Runs `asked` while no other tab of this origin runs its own. Absent where the browser has no
   *  Web Locks. */
  alone?: (asked: () => Promise<boolean>) => Promise<boolean>;
};

const LOCK = "iterate-host-session";

/** WHETHER THIS HOST HAS A SESSION NOW, after asking for one when the hint is there: true for a
 *  session that was there or was just set. The issuer takes a hint that was wrong away, so the
 *  next page asks nothing. A host whose app is for anyone, and one that the person signed out of,
 *  give none this way: their sign-in is a navigation.
 *
 *  TABS THAT ASK TOGETHER SHARE ONE VERIFIER COOKIE, and each one's begin replaces it. So one tab
 *  asks at a time, and each next one hears at its begin that the session is there. Where the
 *  browser has no Web Locks, the tab whose code was refused asks once more. */
export async function hostSession(
  browser: Browser = {
    cookies: document.cookie,
    fetch: (input, init) => fetch(input, init),
    alone: navigator.locks && ((asked) => navigator.locks.request(LOCK, asked)),
  },
): Promise<boolean> {
  if (!hasMemberHint(browser.cookies)) return false;
  const asked = async () => (await askedOnce(browser)) ?? (await askedOnce(browser)) ?? false;
  return browser.alone ? browser.alone(asked) : asked();
}

/** Null when the host refused the code: another tab's begin may have replaced the verifier. */
async function askedOnce({ fetch }: Browser): Promise<boolean | null> {
  const begun = await fetch(HOST_CODE_BEGIN_PATH, { method: "POST" });
  if (begun.status === 204) return true;
  if (!begun.ok) return false;
  const { ask, challenge } = (await begun.json()) as { ask: string; challenge: string };
  // a form's content type keeps this a request that the browser sends with no preflight
  const given = await fetch(ask, {
    method: "POST",
    credentials: "include",
    body: new URLSearchParams({ challenge }),
  });
  if (!given.ok) return false;
  const { code } = (await given.json()) as { code: string };
  const taken = await fetch(HOST_CODE_PATH, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code }),
  });
  return taken.ok || null;
}
