// own-request.ts — WHAT THE MIND'S OWN REQUEST TO ONE OF ITS HOSTS CARRIES IN. The door hands such
// a request to the boundary's own handler (./door.ts), since a fetch inside the zone fails. It is
// nobody's request: no session rides in on it, and it says nothing about where it came from.
// Cloudflare sets a visitor's address on a request from outside (`cf-connecting-ip`), and the auth
// Worker counts its limits by that header (codes by email, passkey tries, device sign-ins). The
// mind's own code could name any address there, and so pass those limits or spend another
// visitor's. So every header that is the edge's word about a caller is dropped, and the boundary
// says the one thing it knows: the request is the mind's own. All such requests carry one fixed
// address, so they share one client's limit, and cannot use up the stack's limits, which would
// stop the members' sign-ins.
//
// TWO COOKIES STAY: A GUEST'S. THIS WHOLE THING IS GROSS AND NEEDS A RETHINK (Jonas, 1 Dec 2026,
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
// and so the mind's code may be one too. Every other cookie is dropped: no person's session, no
// member's, no app's.
import { cookieTrimmed } from "iterate/lib";

const THE_EDGES_WORD = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|forwarded$)/;

/** The auth Worker's two cookies of a guest (core/auth-worker/src/cookies.ts `GUEST_COOKIE`,
 *  `GUEST_FORM_COOKIE`): the only cookies that the mind's own request keeps. Gross: see above. */
export const GUEST_COOKIES = [
  "__Host-iterate-auth-guest-session",
  "__Host-iterate-auth-guest-form",
];

/** A `Cookie` header's guest pairs alone, or "" when it has none. */
function guestCookiesOf(header: string): string {
  return header
    .split(";")
    .map(cookieTrimmed)
    .filter((pair) => GUEST_COOKIES.includes(cookieTrimmed(pair.slice(0, pair.indexOf("=")))))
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
  // gross, and needs a rethink (the head of this file): a guest's two cookies, and no other
  const guest = guestCookiesOf(headers.get("cookie") || "");
  if (guest) kept.set("cookie", guest);
  kept.set("cf-connecting-ip", OWN_REQUEST_ADDRESS);
  return kept;
}
