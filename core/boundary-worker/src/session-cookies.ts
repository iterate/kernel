import { cookieTrimmed } from "iterate/lib";

export const HOST_SESSION_COOKIE = "__Host-iterate-session";
export const FLOW_COOKIE = "__Host-iterate-sign-in";
export const SIGNED_OUT_COOKIE = "__Host-iterate-signed-out";

// Reserved platform cookie names stripped from inbound/outbound mind host traffic so neither
// stale browser cookies nor hostile userland apps can spoof or inspect them. Every name uses
// `__Host-`; `withoutOutsidePlaceholders` relies on it.
export const PLATFORM_COOKIE_NAMES = [
  HOST_SESSION_COOKIE,
  FLOW_COOKIE,
  SIGNED_OUT_COOKIE,
] as const;

const isSessionCookie = (name: string) =>
  (PLATFORM_COOKIE_NAMES as readonly string[]).includes(name);

export function appCookiesOf(cookieHeader: string | null): string | null {
  const kept = (cookieHeader || "")
    .split(";")
    .map(cookieTrimmed)
    .filter((part) => part && !isSessionCookie(cookieTrimmed(part.slice(0, part.indexOf("=")))));
  return kept.length ? kept.join("; ") : null;
}

export const setsSessionCookie = (setCookie: string) =>
  isSessionCookie(cookieTrimmed(setCookie.slice(0, setCookie.indexOf("="))));
