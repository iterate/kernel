// own-request.ts — WHAT THE MIND'S OWN REQUEST TO ONE OF ITS HOSTS CARRIES IN. The door hands such
// a request to the boundary's own handler (./door.ts), since a fetch inside the zone fails. It
// says nothing about where it came from, and no session on the issuer rides in on it.
// Cloudflare sets a visitor's address on a request from outside (`cf-connecting-ip`), and the auth
// Worker counts its limits by that header (codes by email, passkey tries, device sign-ins). The
// mind's own code could name any address there, and so pass those limits or spend another
// visitor's. So every header that is the edge's word about a caller is dropped, and the boundary
// says the one thing it knows: the request is the mind's own. All such requests carry one fixed
// address, so they share one client's limit, and cannot use up the stack's limits, which would
// stop the members' sign-ins.
//
// FOUR COOKIES STAY. TWO ARE A GUEST'S. THIS WHOLE THING IS GROSS AND NEEDS A RETHINK (Jonas, 1 Dec 2026,
// on the card "Find why a sandbox's request loses its Cookie header to the mind's own host":
// "Yes, the two guest cookies alone but only if you add comments saying the whole thing is gross
// and needs a rethink"). What is gross: a sandbox's curl, an agent's script and the mind's worker
// are one caller here, "the mind's own request", told apart by nothing; who that caller may be is
// decided by a list of cookie names in the boundary, which repeats names that the auth Worker
// owns (core/auth-worker/src/cookies.ts); and the list exists so that a sandbox can prove a guest
// page with curl, which is a matter of testing and not of the boundary. A rethink would give a
// sandbox a way to be a browser of its own (a request that is not the mind's), and leave no
// cookie here at all. Until then: a guest proves nothing and is never a member
// (core/auth-worker/src/guest-sign-in.ts), anyone on the internet can be one from any machine,
// and so the mind's code may be one too.
//
// TWO MORE STAY: THE HOST'S OWN, OF A SIGN-IN INTO AN APP'S HOST. JUST AS GROSS, AND THE SAME
// RETHINK (Jonas, 1 Dec 2026, on the card "Decide whether a sandbox may finish a sign-in into an
// app's host": "Let the two host cookies through"). With the guest's two alone a sandbox kept the
// guest form's state on the issuer, and still could not finish the sign-in on the app's host
// (meet.<domain>): the host's 302 sets `__Host-iterate-sign-in` (the flow's state and PKCE
// verifier), `/.iterate/callback` reads it, and every later request rides on
// `__Host-iterate-session` (./session-cookies.ts). NOTE WHAT THAT NAME IS:
// `__Host-iterate-session` IS ALSO A MEMBER'S SESSION ON AN APP'S HOST, the same name as a
// guest's, and the boundary cannot tell the two apart by the name. So the mind's code that holds
// a member's host session can now use it on that host, as that member. The cookie is HttpOnly and
// the boundary never hands it to an app (./session-cookies.ts `appCookiesOf`), so the mind's code
// gets one only by a sign-in of its own; but nothing here checks that. That is the price Jonas
// took, and one more reason for the rethink.
//
// TWO MORE STAY: A MAILED CODE'S. JUST AS GROSS, AND THE SAME RETHINK (Jonas, 4 Dec 2026, on the
// card "E-mail sign-in loses its challenge in a headless browser in a sandbox": "Code cookie and
// an e-mail session cookie of its own"). A browser in a sandbox asked for a code and was sent
// back to the address page: the code's cookie (`__Host-iterate-auth-code`) was dropped here, and
// after it the session that a right code opens. That session has a cookie of its own for this
// (core/auth-worker/src/cookies.ts `EMAIL_SESSION_COOKIE`), which is never a member's: a code
// signs in no member, and the auth Worker takes no passkey's session under that name. So the
// mind's code can be a person of the mind's apps for any mailbox that it reads, and no more.
//
// Every other cookie is dropped: no session on the issuer of a member or a mind, and no app's
// cookie.
import { cookieTrimmed } from "iterate/lib";
import { FLOW_COOKIE, HOST_SESSION_COOKIE } from "./session-cookies.ts";

const THE_EDGES_WORD = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|forwarded$)/;

/** The auth Worker's two cookies of a guest (core/auth-worker/src/cookies.ts `GUEST_COOKIE`,
 *  `GUEST_FORM_COOKIE`). Gross: see above. */
export const GUEST_COOKIES = [
  "__Host-iterate-auth-guest-session",
  "__Host-iterate-auth-guest-form",
];

/** The boundary's two cookies of a sign-in into an app's host: the flow's, and the host session,
 *  which is a member's session name there as much as a guest's. Gross: see above. */
export const HOST_SIGN_IN_COOKIES = [FLOW_COOKIE, HOST_SESSION_COOKIE];

/** The auth Worker's two cookies of a mailed code: the code's own
 *  (core/auth-worker/src/email-sign-in.ts `COOKIE`), and the session that a right code opens
 *  (core/auth-worker/src/cookies.ts `EMAIL_SESSION_COOKIE`). Gross: see above. */
export const MAILED_CODE_COOKIES = [
  "__Host-iterate-auth-code",
  "__Host-iterate-auth-email-session",
];

/** The only cookies that the mind's own request keeps. */
const KEPT_COOKIES = [...GUEST_COOKIES, ...HOST_SIGN_IN_COOKIES, ...MAILED_CODE_COOKIES];

/** A `Cookie` header's kept pairs alone, or "" when it has none. */
function keptCookiesOf(header: string): string {
  return header
    .split(";")
    .map(cookieTrimmed)
    .filter((pair) => KEPT_COOKIES.includes(cookieTrimmed(pair.slice(0, pair.indexOf("=")))))
    .join("; ");
}

/** The address every request of the mind's own carries: IANA's IPv4 dummy address (RFC 7600),
 *  which no visitor has. */
export const OWN_REQUEST_ADDRESS = "192.0.0.8";

export function ownRequestHeaders(headers: Headers): Headers {
  // Iterated header names are lowercase.
  const kept = new Headers(
    [...headers].filter(([name]) => name !== "cookie" && !THE_EDGES_WORD.test(name)),
  );
  // gross, and needs a rethink (the head of this file): a guest's two cookies, the two of a
  // sign-in into an app's host, a mailed code's two, and no other
  const cookies = keptCookiesOf(headers.get("cookie") || "");
  if (cookies) kept.set("cookie", cookies);
  kept.set("cf-connecting-ip", OWN_REQUEST_ADDRESS);
  return kept;
}
