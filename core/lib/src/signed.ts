import { codedError, ITERATE_CAUSE_HEADER } from "./lib.ts";

export type Statement = {
  mind: string;
  from?: string;
  fromHost?: string;
  path: string;
  type: string;
  payload?: Record<string, unknown>;
  about?: string[];
  at: number;
  expires: number;
  nonce: string;
};

export type Signature =
  | { format: "p256"; key: string; sig: string }
  | { format: "ML-DSA-65"; key: string; sig: string }
  | {
      format: "webauthn";
      key: string;
      sig: string;
      authenticatorData: string;
      clientDataJSON: string;
    };

export type Envelope = { statement: string; signature: Signature };

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const ECDSA_SHA256 = { name: "ECDSA", hash: "SHA-256" } as const;
const ML_DSA_65 = { name: "ML-DSA-65" } as const;
const encoder = new TextEncoder();

export function signedBytes(
  statement: string,
  payloadType = "application/vnd.iterate.statement+json",
): Uint8Array<ArrayBuffer> {
  const body = encoder.encode(statement);
  const head = encoder.encode(
    `DSSEv1 ${encoder.encode(payloadType).length} ${payloadType} ${body.length} `,
  );
  return concat(head, body);
}

export const KEY_TOKEN_STATEMENT_TYPE = "events.iterate.com/account/key-token-requested";
export const KEY_TOKEN_PATH = "/keys/token";
export const STATEMENTS_PATH = "/statements";
export const PLATFORM_NAMESPACES = [
  "itx",
  "mind",
  "email",
  "webhook",
  "mcp",
  "account",
  "secret",
  "approval",
];

export const STACK_KEY_PATH = "/keys/stack.json";

export type StackKeyDocument = {
  mind: string;
  mindId: string;
  key: string;
  publicKey: string;
  algorithm: "ML-DSA-65";
  listed: boolean;
};

export const isMindControlPlaneHostname = (hostname: string) =>
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(hostname);

export const isMindId = (text: string) => /^[0-9a-f]{64}$/.test(text);

export function statementText(fields: Omit<Statement, "nonce">): string {
  return JSON.stringify({
    ...fields,
    nonce: base64url(crypto.getRandomValues(new Uint8Array(16))),
  });
}

export async function signedP256(
  statement: string,
  privateKey: Parameters<typeof crypto.subtle.sign>[1],
  key: string,
): Promise<Envelope> {
  const sig = await crypto.subtle.sign(ECDSA_SHA256, privateKey, signedBytes(statement));
  return { statement, signature: { format: "p256", key, sig: base64url(new Uint8Array(sig)) } };
}

export async function signedMlDsa65(
  statement: string,
  privateKey: Parameters<typeof crypto.subtle.sign>[1],
  key: string,
): Promise<Envelope> {
  const sig = await crypto.subtle.sign(ML_DSA_65, privateKey, signedBytes(statement));
  return {
    statement,
    signature: { format: "ML-DSA-65", key, sig: base64url(new Uint8Array(sig)) },
  };
}

export async function challengeOf(statement: string): Promise<string> {
  return base64url(await sha256(signedBytes(statement)));
}

export async function keyIdOf(publicKey: string): Promise<string> {
  return base64url(await sha256(fromBase64url(publicKey)));
}

export async function statementHashOf(statement: string): Promise<string> {
  return base64url(await sha256(statement));
}

type Site = { origin: string; rpId: string };

export async function verifySignature(
  envelope: Envelope,
  publicKey: string,
  site: Site,
): Promise<{ userVerified?: boolean } | { refused: string }> {
  try {
    if (envelope.signature.format === "ML-DSA-65") {
      const key = await crypto.subtle.importKey(
        "raw-public" as "raw",
        fromBase64url(publicKey),
        ML_DSA_65,
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify(
        ML_DSA_65,
        key,
        fromBase64url(envelope.signature.sig),
        signedBytes(envelope.statement),
      );
      return valid ? {} : { refused: "the signature is not this key's" };
    }
    const key = await crypto.subtle.importKey("spki", fromBase64url(publicKey), P256, false, [
      "verify",
    ]);
    const bytes = signedBytes(envelope.statement);
    const { signature } = envelope;
    if (signature.format === "p256") {
      const valid = await crypto.subtle.verify(
        ECDSA_SHA256,
        key,
        fromBase64url(signature.sig),
        bytes,
      );
      return valid ? {} : { refused: "the signature is not this key's" };
    }
    if (signature.format !== "webauthn") return { refused: "unknown signature format" };
    const clientDataBytes = fromBase64url(signature.clientDataJSON);
    const clientData: unknown = JSON.parse(new TextDecoder().decode(clientDataBytes));
    if (typeof clientData !== "object" || !clientData) return { refused: "malformed client data" };
    const { type, challenge, origin } = clientData as Record<string, unknown>;
    if (type !== "webauthn.get") return { refused: "the client data is not an assertion" };
    if (challenge !== (await challengeOf(envelope.statement)))
      return { refused: "the assertion is for another statement" };
    if (origin !== site.origin) return { refused: "the assertion was made on another origin" };
    const authenticatorData = fromBase64url(signature.authenticatorData);
    if (authenticatorData.length < 37) return { refused: "malformed authenticator data" };
    const rpIdHash = base64url(authenticatorData.subarray(0, 32));
    if (rpIdHash !== base64url(await sha256(site.rpId)))
      return { refused: "the assertion is for another relying party" };
    const flags = authenticatorData[32]!;
    if (!(flags & 0x01)) return { refused: "the person was not present" };
    const raw = rawOfDer(fromBase64url(signature.sig));
    if (!raw) return { refused: "malformed DER signature" };
    const valid = await crypto.subtle.verify(
      ECDSA_SHA256,
      key,
      raw,
      concat(authenticatorData, await sha256(clientDataBytes)),
    );
    return valid
      ? { userVerified: Boolean(flags & 0x04) }
      : { refused: "the signature is not this key's" };
  } catch {
    return { refused: "malformed key or signature" };
  }
}

export function envelopeOf(value: unknown): Envelope | null {
  const fields = (object: unknown) =>
    typeof object === "object" && !!object ? (object as Record<string, unknown>) : {};
  const { statement, signature } = fields(value);
  const { format, key, sig, authenticatorData, clientDataJSON } = fields(signature);
  if (typeof statement !== "string" || typeof key !== "string" || typeof sig !== "string")
    return null;
  if (format === "p256" || format === "ML-DSA-65")
    return { statement, signature: { format, key, sig } };
  if (
    format === "webauthn" &&
    typeof authenticatorData === "string" &&
    typeof clientDataJSON === "string"
  )
    return { statement, signature: { format, key, sig, authenticatorData, clientDataJSON } };
  return null;
}

export const ITERATE_STATEMENT_HEADER = "iterate-auth-statement";

export const VAULT_EXCHANGE = "events.iterate.com/secret/oauth-exchange";
export const MIND_FETCH_STATEMENT_TYPE = "events.iterate.com/mind/fetch-requested";

export function mindFetchStatements(size: number) {
  const kept = new Map<string, { header: string; expires: number }>();
  return async (
    sign: (input: {
      mind: string;
      path: string;
      type: string;
      payload: { method: string; url: string };
      expiresInSeconds: number;
    }) => Promise<Envelope>,
    { from, mind, method, url }: { from: string; mind: string; method: string; url: string },
  ): Promise<string> => {
    const upper = method.toUpperCase();
    const key = `${from} ${mind} ${upper} ${url}`;
    const memo = kept.get(key);
    if (memo && memo.expires - Date.now() > 60_000) return memo.header;
    const envelope = await sign({
      mind,
      path: "/",
      type: MIND_FETCH_STATEMENT_TYPE,
      payload: { method: upper, url },
      expiresInSeconds: 300,
    });
    const header = statementHeaderOf(envelope);
    if (header.length > STATEMENT_HEADER_MAX_CHARACTERS)
      throw codedError(
        "INVALID_INPUT",
        `itx.fetch: the signed statement for this URL is over ${STATEMENT_HEADER_MAX_CHARACTERS / 1024} KiB, more than ${mind} takes; send a shorter URL`,
      );
    const signed = statementOf(envelope.statement);
    if ("refused" in signed) throw new Error(`the stack signed no statement: ${signed.refused}`);
    kept.delete(key);
    kept.set(key, { header, expires: signed.expires });
    if (kept.size > size) kept.delete(kept.keys().next().value ?? "");
    return header;
  };
}

export function signedRequestHeaders(headers: Headers): Headers {
  const cause = ITERATE_CAUSE_HEADER.toLowerCase();
  return new Headers(
    [...headers].filter(
      ([name]) =>
        name === cause ||
        !(name.startsWith("x-itx-") || name.startsWith("x-iterate-") || name === "host"),
    ),
  );
}

export const statementHeaderOf = (envelope: Envelope) =>
  base64url(encoder.encode(JSON.stringify(envelope)));

export const STATEMENT_HEADER_MAX_CHARACTERS = 16 * 1024;

export function envelopeOfStatementHeader(value: string): Envelope | null {
  if (value.length > STATEMENT_HEADER_MAX_CHARACTERS) return null;
  try {
    return envelopeOf(JSON.parse(new TextDecoder().decode(fromBase64url(value))));
  } catch {
    return null;
  }
}

export function statementOf(text: string): Statement | { refused: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { refused: "the statement is not JSON" };
  }
  if (typeof parsed !== "object" || !parsed || Array.isArray(parsed))
    return { refused: "the statement is not an object" };
  const s = parsed as Record<string, unknown>;
  const string = (value: unknown) => typeof value === "string" && value.length > 0;
  const valid =
    string(s.mind) &&
    (!("from" in s) || string(s.from)) &&
    (!("fromHost" in s) || (string(s.from) && string(s.fromHost))) &&
    string(s.path) &&
    (s.path as string).startsWith("/") &&
    string(s.type) &&
    (!("payload" in s) ||
      (typeof s.payload === "object" && !!s.payload && !Array.isArray(s.payload))) &&
    (!("about" in s) || (Array.isArray(s.about) && s.about.every(string))) &&
    Number.isSafeInteger(s.at) &&
    Number.isSafeInteger(s.expires) &&
    string(s.nonce);
  return valid
    ? (parsed as Statement)
    : { refused: "the statement lacks a field, or has a wrong one" };
}

function rawOfDer(der: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const raw = new Uint8Array(64);
  let at = 2;
  for (const offset of [0, 32]) {
    const length = der[at + 1];
    if (der[at] !== 0x02 || length === undefined || length < 1 || length > 33) return null;
    let integer = der.subarray(at + 2, at + 2 + length);
    if (integer.length !== length) return null;
    if (integer[0] === 0 && length > 1) {
      if (!(integer[1]! & 0x80)) return null;
      integer = integer.subarray(1);
    }
    if (integer.length > 32) return null;
    raw.set(integer, offset + 32 - integer.length);
    at += 2 + length;
  }
  return at === der.length ? raw : null;
}

async function sha256(data: Uint8Array<ArrayBuffer> | string): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(text)) throw new Error("not base64url");
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (character) =>
    character.charCodeAt(0),
  );
}
