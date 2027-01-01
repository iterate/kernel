import { cookieTrimmed } from "./lib.ts";

const SECRET_NAME = String.raw`(?!\.\.?(?![a-zA-Z0-9._-]))[a-zA-Z0-9._-]+`;

export const VAULT_EXCHANGE_PATH = "/secrets/oauth/clients";
export function vaultClientUrl(hostname: string, path: string) {
  return "https://" + hostname + VAULT_EXCHANGE_PATH + assertSecretPath(path).slice("/secrets".length);
}
export function vaultClientPath(target: string) {
  const url = new URL(target);
  const path = "/secrets" + url.pathname.slice(VAULT_EXCHANGE_PATH.length);
  if (target !== vaultClientUrl(url.hostname, path)) throw Error("Invalid OAuth vault endpoint");
  return path;
}
export const VAULT_POLICY_HEADER = "x-itx-oauth-policy";
export const SECRET_OAUTH_CALLBACK_PATH = "/secrets/oauth/callback";

export const SECRET_PATH = new RegExp(`^/secrets/${SECRET_NAME}$`);

export function assertSecretPath(path: string): string {
  if (!SECRET_PATH.test(path))
    throw new Error(
      `secrets: a secret's path is /secrets/<name>, the name [a-zA-Z0-9._-]+ and never "." or ".." (what getSecret("/secrets/<name>") can spell), got ${JSON.stringify(path)}`,
    );
  return path;
}

// No adjacent whitespace runs: prevents ReDoS on unclosed getSecret( headers.
const QUOTE = '(?:"|%22)';
const SPACE = "(?:\\s|%20)*";
export const SECRET_PLACEHOLDER = new RegExp(
  `getSecret\\(${SPACE}${QUOTE}(/secrets/${SECRET_NAME})${QUOTE}${SPACE}` +
    `(?:,${SPACE}(?:\\{|%7B)${SPACE}(?:field${SPACE}:${SPACE}${QUOTE}([^"%\\s]+)${QUOTE}|(appJwt)${SPACE}:${SPACE}true)${SPACE}(?:\\}|%7D)${SPACE})?\\)`,
  "g",
);

export const placeholderOf = (path: string, field: string | undefined, appJwt?: string): string =>
  appJwt
    ? `getSecret("${path}", { appJwt: true })`
    : !field
      ? `getSecret("${path}")`
      : `getSecret("${path}", { field: "${field}" })`;

export function secretPathsReferenced(request: Request): string[] {
  const paths = new Set<string>();
  for (const value of [request.url, ...request.headers.values()]) {
    const text = basicCredentialOf(value) ?? value;
    const placeholders = [...text.matchAll(SECRET_PLACEHOLDER)];
    if (text.split("getSecret(").length - 1 > placeholders.length)
      throw new Error(
        'itx.fetch: a getSecret( here is no placeholder: write getSecret("/secrets/<name>"), getSecret("/secrets/<name>", { field: "a.b" }) or getSecret("/secrets/<name>", { appJwt: true }), the key bare and each string in double quotes',
      );
    for (const [, path = ""] of placeholders) paths.add(path);
  }
  return [...paths];
}

export const headerSecretPaths = (value: string): string[] =>
  secretPathsIn(basicCredentialOf(value) ?? value);

export const headerNamesASecret = (value: string): boolean => headerSecretPaths(value).length > 0;

export function basicCredentialOf(value: string): string | null {
  const encoded = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(value)?.[1];
  if (!encoded) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0)),
    );
  } catch {
    return null;
  }
}

export function secretPathsIn(value: string): string[] {
  if (!value.includes("getSecret(")) return [];
  return [...new Set([...value.matchAll(SECRET_PLACEHOLDER)].map(([, path = ""]) => path))];
}

export const SECRET_USE_HEADER = "x-itx-secret-use";

/** THE HEADER OF A WEBSOCKET UPGRADE WHOSE OWN FRAMES CARRY A SECRET, for a service that takes its
 *  key in the socket's first message: the value is the secret's placeholder alone,
 *  `getSecret("/secrets/<name>")`. The placeholder sends the upgrade to the vault, which takes the
 *  header off and fills the secret into each JSON text frame the caller sends with a placeholder
 *  in it, at the fields that the secret's `bodyFields` name for a GET to that URL. Every other
 *  frame, and every frame the service sends, passes as written; a socket without the header never
 *  passes through the vault's code at all. */
export const SECRET_FRAMES_HEADER = "x-itx-secret-frames";

export const VAULT_ANSWER_HEADER = "x-iterate-vault-answer";

export type VaultAnswerKind = "refused" | "held" | "waiting" | "rejected" | "sent-before";

export const SECRET_HELD_HEADER = "x-itx-secret-held";

export function withoutOutsidePlaceholders(request: Request): Request {
  const named = [...request.headers].filter(([, value]) => headerNamesASecret(value));
  if (!named.length) return request;
  const headers = new Headers(request.headers);
  for (const [name, value] of named) {
    const kept = name === "cookie" ? cookiesNamingNoSecret(value) : "";
    if (kept) headers.set(name, kept);
    else headers.delete(name);
  }
  return new Request(request, { headers });
}

function cookiesNamingNoSecret(value: string): string {
  const pairs = value.split(";").filter((pair) => !secretPathsIn(pair).length);
  for (const kept of [pairs, pairs.filter(isHostOnlyCookiePair)]) {
    const text = cookieTrimmed(kept.join(";"));
    if (!headerNamesASecret(text)) return text;
  }
  return "";
}

export const isHostOnlyCookiePair = (pair: string) => {
  const at = pair.indexOf("=");
  return at > 0 && cookieTrimmed(pair.slice(0, at)).startsWith("__Host-");
};

export const meldSecretPathOf = (hostname: string) => `/secrets/meld.${hostname}`;

export const meldAuthorizationOf = (hostname: string) =>
  `Bearer ${placeholderOf(meldSecretPathOf(hostname), "accessToken")}`;
