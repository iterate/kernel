import { cookieTrimmed } from "iterate/lib";
import { FLOW_COOKIE, HOST_SESSION_COOKIE } from "./session-cookies.ts";

const THE_EDGES_WORD = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|forwarded$)/;
const OWN_REQUEST_ADDRESS = "192.0.0.8";

// Gross and needs a rethink: sandboxes ride "the mind's own request", so guest, host sign-in
// (note: HOST_SESSION_COOKIE is also a member's host session name), and mailed-code cookies pass
// through until sandboxes have a browser path of their own.
const KEPT_COOKIES = [
  "__Host-iterate-auth-guest-session",
  "__Host-iterate-auth-guest-form",
  FLOW_COOKIE,
  HOST_SESSION_COOKIE,
  "__Host-iterate-auth-code",
  "__Host-iterate-auth-email-session",
];

function keptCookiesOf(header: string): string {
  return header
    .split(";")
    .map(cookieTrimmed)
    .filter((pair) => KEPT_COOKIES.includes(cookieTrimmed(pair.slice(0, pair.indexOf("=")))))
    .join("; ");
}

export function ownRequestHeaders(headers: Headers): Headers {
  const kept = new Headers(
    [...headers].filter(([name]) => name !== "cookie" && !THE_EDGES_WORD.test(name)),
  );
  const cookies = keptCookiesOf(headers.get("cookie") || "");
  if (cookies) kept.set("cookie", cookies);
  kept.set("cf-connecting-ip", OWN_REQUEST_ADDRESS);
  return kept;
}
