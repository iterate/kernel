import { cookieTrimmed } from "iterate/lib";

const THE_EDGES_WORD = /^(cf-|x-forwarded-|x-real-ip$|true-client-ip$|forwarded$)/;
const OWN_REQUEST_ADDRESS = "192.0.0.8";

// Two mailed-code cookies pass through for sandbox email sign-in; email sessions are never members.
export const MAILED_CODE_COOKIES = [
  "__Host-iterate-auth-code",
  "__Host-iterate-auth-email-session",
];

function keptCookiesOf(header: string): string {
  return header
    .split(";")
    .map(cookieTrimmed)
    .filter((pair) => MAILED_CODE_COOKIES.includes(cookieTrimmed(pair.slice(0, pair.indexOf("=")))))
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
