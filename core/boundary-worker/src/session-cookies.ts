import { cookieTrimmed, cookieValueOf } from "iterate/lib";

export const HOST_SESSION_COOKIE = "__Host-iterate-session";
export const FLOW_COOKIE = "__Host-iterate-sign-in";
export const SIGNED_OUT_COOKIE = "__Host-iterate-signed-out";
export const HOST_CODE_COOKIE = "__Host-iterate-host-code";

// Every platform cookie uses `__Host-`; `withoutOutsidePlaceholders` relies on it.
export const PLATFORM_COOKIE_NAMES = [
  HOST_SESSION_COOKIE,
  FLOW_COOKIE,
  SIGNED_OUT_COOKIE,
  HOST_CODE_COOKIE,
] as const;

const isSessionCookie = (name: string) =>
  (PLATFORM_COOKIE_NAMES as readonly string[]).includes(name);

export const sessionTokenOf = (request: Request) =>
  cookieValueOf(request.headers.get("cookie"), HOST_SESSION_COOKIE);

export function flowCookieOf(request: Request): unknown {
  const raw = cookieValueOf(request.headers.get("cookie"), FLOW_COOKIE);
  try {
    return raw ? JSON.parse(decodeURIComponent(raw)) : null;
  } catch {
    return null;
  }
}

export function appCookiesOf(cookieHeader: string | null): string | null {
  const kept = (cookieHeader || "")
    .split(";")
    .map(cookieTrimmed)
    .filter((part) => part && !isSessionCookie(cookieTrimmed(part.slice(0, part.indexOf("=")))));
  return kept.length ? kept.join("; ") : null;
}

export const setsSessionCookie = (setCookie: string) =>
  isSessionCookie(cookieTrimmed(setCookie.slice(0, setCookie.indexOf("="))));

// `SameSite=Lax` so the issuer's redirect back carries the flow cookie.
export const cookie = (name: string, value: string, maxAgeSeconds: number) =>
  `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
