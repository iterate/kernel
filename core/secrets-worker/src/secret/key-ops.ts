import type { SecretMaterial } from "iterate/api";
import { codedError } from "iterate/lib";
import {
  base64url,
  type Envelope,
  fromBase64url,
  keyIdOf,
  signedP256,
  statementText,
} from "iterate/signed";
import { z } from "zod";
import { SecretKeyDerivationInput, secretMaterialStringOf } from "../secrets.ts";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
const SigningMaterial = z.object({ privateKey: z.string() });
const PrivateJwk = z.object({
  kty: z.literal("EC"),
  crv: z.literal("P-256"),
  x: z.string().min(1),
  y: z.string().min(1),
  d: z.string().min(1),
});

function privateJwkOf(material: unknown) {
  const held = SigningMaterial.safeParse(material);
  try {
    return PrivateJwk.safeParse(held.success ? JSON.parse(held.data.privateKey) : undefined).data;
  } catch {
    return undefined;
  }
}

export async function signingKeyOf(material: unknown) {
  const jwk = privateJwkOf(material);
  if (!jwk)
    throw new Error(
      'key-ops: a signing secret\'s material is { privateKey: "<a P-256 private JWK, as JSON>" }',
    );
  const { kty, crv, x, y, d } = jwk;
  const privateKey = await crypto.subtle.importKey("jwk", { kty, crv, x, y, d }, P256, false, [
    "sign",
  ]);
  const spki = await crypto.subtle.exportKey(
    "spki",
    await crypto.subtle.importKey("jwk", { kty, crv, x, y }, P256, true, ["verify"]),
  );
  if (!(spki instanceof ArrayBuffer)) throw new Error("key-ops: an spki export answers bytes");
  const publicKey = base64url(new Uint8Array(spki));
  const keyId = await keyIdOf(publicKey);
  const text = JSON.stringify({ kty, crv, x, y, d });
  return { privateKey, publicKey, keyId, material: { privateKey: text, publicKey, keyId } };
}

export async function generatedSigningMaterial(): Promise<{ privateKey: string }> {
  const pair = (await crypto.subtle.generateKey(P256, true, ["sign", "verify"])) as CryptoKeyPair;
  const { kty, crv, x, y, d } = (await crypto.subtle.exportKey(
    "jwk",
    pair.privateKey,
  )) as JsonWebKey;
  return { privateKey: JSON.stringify({ kty, crv, x, y, d }) };
}

const DAY_SECONDS = 24 * 3600;
export const SecretStatementInput = z.object({
  mind: z.string().min(1),
  path: z.string().startsWith("/"),
  type: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
  about: z.array(z.string().min(1)).optional(),
  expiresInSeconds: z.number().int().min(1).max(DAY_SECONDS).optional(),
});

export async function signedStatement(
  material: unknown,
  input: z.infer<typeof SecretStatementInput>,
): Promise<Envelope> {
  const { expiresInSeconds = 300, ...fields } = input;
  const { privateKey, keyId } = await signingKeyOf(material);
  const at = Date.now();
  return signedP256(
    statementText({ ...fields, at, expires: at + expiresInSeconds * 1000 }),
    privateKey,
    keyId,
  );
}

export function underStatementPaths(path: string, paths: readonly string[]): boolean {
  const segments = path.split("/").slice(1);
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) return false;
  return paths.some((prefix) => {
    const root = prefix.replace(/\/+$/, "");
    return path === root || path.startsWith(`${root}/`);
  });
}

async function derivedKey(material: SecretMaterial, field: string | undefined, info: string) {
  const d = privateJwkOf(material)?.d;
  const text = secretMaterialStringOf(material, field);
  const bytes = d ? fromBase64url(d) : text && new TextEncoder().encode(text);
  if (!bytes) return null;
  const root = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveBits"]);
  const salt = new Uint8Array();
  const infoBytes = new TextEncoder().encode(info);
  const bits = { name: "HKDF", hash: "SHA-256", salt, info: infoBytes };
  return new Uint8Array(await crypto.subtle.deriveBits(bits, root, 256));
}

export async function hmacKeyOf(
  material: SecretMaterial,
  input: { field?: string; derive?: { info: string } },
): Promise<string | Uint8Array | null> {
  return input.derive
    ? derivedKey(material, input.field, input.derive.info)
    : secretMaterialStringOf(material, input.field);
}

export const SecretSealInput = SecretKeyDerivationInput.extend({
  plaintext: z.string(),
  field: z.string().min(1).optional(),
});
export const SecretUnsealInput = SecretKeyDerivationInput.extend({
  sealed: z.string(),
  field: z.string().min(1).optional(),
});

async function sealKeyOf(material: SecretMaterial, field: string | undefined, info: string) {
  const bytes = await derivedKey(material, field, info);
  if (!bytes) throw codedError("SECRET_NOT_SET", "seal: this secret holds no key at that field");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealedText(
  material: SecretMaterial,
  { info, plaintext, field }: z.infer<typeof SecretSealInput>,
): Promise<string> {
  const key = await sealKeyOf(material, field, info);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const text = new TextEncoder().encode(plaintext);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, text);
  return `sealed.${base64url(iv)}.${base64url(new Uint8Array(sealed))}`;
}

export async function unsealedText(
  material: SecretMaterial,
  { info, sealed, field }: z.infer<typeof SecretUnsealInput>,
): Promise<string> {
  const key = await sealKeyOf(material, field, info);
  const [, iv = "", text = ""] = sealed.split(".");
  try {
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64url(iv) },
      key,
      fromBase64url(text),
    );
    // ignoreBOM: a plaintext that starts with U+FEFF keeps it
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(opened);
  } catch {
    throw codedError("INVALID_INPUT", "unseal: the value does not open under this secret and info");
  }
}
