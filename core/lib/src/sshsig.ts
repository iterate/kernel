import { concat } from "./signed.ts";

type SshsigKey = {
  algorithm: "Ed25519" | "P-256";
  publicKey: Uint8Array<ArrayBuffer>;
  application?: string;
};

export async function verifySshsig({
  blob,
  message,
  namespace,
  key,
}: {
  blob: Uint8Array<ArrayBuffer>;
  message: Uint8Array<ArrayBuffer>;
  namespace: string;
  key: SshsigKey;
}): Promise<{ userVerified?: boolean } | { refused: string }> {
  const { publicKey, application } = key;
  const ed25519 = key.algorithm === "Ed25519";
  const verifyKey = await sshVerifyKeyOf(key.algorithm, publicKey);
  if (!verifyKey || application === "") return { refused: "the expected key is not a real key" };
  const type = utf8(KEY_TYPES[key.algorithm][application ? "fido" : "plain"]);
  const expectedKey = concat(
    sshString(type),
    ...(ed25519 ? [] : [sshString(utf8("nistp256"))]),
    sshString(publicKey),
    ...(application ? [sshString(utf8(application))] : []),
  );
  try {
    const outer = reader(blob);
    const magic = outer.take(6);
    if (!equal(magic, utf8("SSHSIG")) || outer.uint32() !== 1)
      return { refused: "not an SSHSIG of version 1" };
    const embeddedKey = outer.string();
    const embeddedNamespace = outer.string();
    const reserved = outer.string();
    const hash = outer.string();
    const inner = reader(outer.string());
    if (!outer.done()) return { refused: "bytes follow the signature" };
    if (!equal(embeddedKey, expectedKey)) return { refused: "the signature is another key's" };
    if (!equal(embeddedNamespace, utf8(namespace)))
      return { refused: "the signature is for another namespace" };
    if (reserved.length > 0) return { refused: "the reserved field is not empty" };
    if (!equal(hash, utf8("sha512"))) return { refused: "the hash is not sha512" };

    if (!equal(inner.string(), type)) return { refused: "the signature's type is not the key's" };
    const encoded = inner.string();
    let signed = concat(
      magic,
      sshString(embeddedNamespace),
      sshString(reserved),
      sshString(hash),
      sshString(await digest("SHA-512", message)),
    );
    let answer: { userVerified?: boolean } = {};
    if (application) {
      const flags = inner.take(1);
      const counter = inner.take(4);
      if (!(flags[0]! & 0x01)) return { refused: "the authenticator reports no touch" };
      answer = { userVerified: Boolean(flags[0]! & 0x04) };
      signed = concat(
        await digest("SHA-256", utf8(application)),
        flags,
        counter,
        await digest("SHA-256", signed),
      );
    }
    if (!inner.done()) return { refused: "bytes follow the signature" };

    let signature = encoded;
    if (!ed25519) {
      const scalars = reader(encoded);
      const r = scalarOf(scalars.string());
      const s = scalarOf(scalars.string());
      if (!r || !s || !scalars.done()) return { refused: "malformed ECDSA signature" };
      signature = concat(r, s);
    }
    if (signature.length !== 64) return { refused: "the signature has a wrong length" };
    if (ed25519 && !isEd25519Point(signature.subarray(0, 32)))
      return { refused: "the signature's R is not a point that a signature may have" };
    const valid = await crypto.subtle.verify(
      ed25519 ? "Ed25519" : { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      signature,
      signed,
    );
    if (!valid) return { refused: "the signature is not this key's" };
    return answer;
  } catch {
    return { refused: "malformed signature" };
  }
}

export async function sshVerifyKeyOf(
  algorithm: SshsigKey["algorithm"],
  publicKey: Uint8Array<ArrayBuffer>,
) {
  const ed25519 = algorithm === "Ed25519";
  const sound = ed25519
    ? publicKey.length === 32 && isEd25519Point(publicKey)
    : publicKey.length === 65 && publicKey[0] === 4;
  if (!sound) return null;
  return crypto.subtle
    .importKey(
      "raw",
      publicKey,
      ed25519 ? "Ed25519" : { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    )
    .catch(() => null);
}

function isEd25519Point(bytes: Uint8Array): boolean {
  let y = 0n;
  for (let at = 31; at >= 0; at--)
    y = (y << 8n) | BigInt(at === 31 ? bytes[at]! & 0x7f : bytes[at]!);
  if (y >= ED25519_PRIME) return false;
  const yy = (y * y) % ED25519_PRIME;
  if (yy <= 1n) return false;
  if ((ED25519_D * yy * yy + 2n * yy - 1n) % ED25519_PRIME === 0n) return false;
  const xx = (yy - 1n) * (ED25519_D * yy + 1n);
  return powModPrime(xx, (ED25519_PRIME - 1n) / 2n) === 1n;
}

const ED25519_PRIME = 2n ** 255n - 19n;
const ED25519_D =
  ((ED25519_PRIME - 121665n) * powModPrime(121666n, ED25519_PRIME - 2n)) % ED25519_PRIME;

function powModPrime(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = base % ED25519_PRIME;
  for (let bits = exponent; bits > 0n; bits >>= 1n) {
    if (bits & 1n) result = (result * square) % ED25519_PRIME;
    square = (square * square) % ED25519_PRIME;
  }
  return result;
}

const KEY_TYPES = {
  Ed25519: { plain: "ssh-ed25519", fido: "sk-ssh-ed25519@openssh.com" },
  // allow-high-entropy-next-line: the name of an OpenSSH key type, not a key
  "P-256": { plain: "ecdsa-sha2-nistp256", fido: "sk-ecdsa-sha2-nistp256@openssh.com" },
};

const encoder = new TextEncoder();
const utf8 = (text: string) => new Uint8Array(encoder.encode(text));

function sshString(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length);
  return concat(length, bytes);
}

function reader(bytes: Uint8Array<ArrayBuffer>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let at = 0;
  const take = (length: number) => {
    if (length > bytes.length - at) throw new Error("a length runs past the end");
    at += length;
    return bytes.subarray(at - length, at);
  };
  const uint32 = () => {
    take(4);
    return view.getUint32(at - 4);
  };
  return { take, uint32, string: () => take(uint32()), done: () => at === bytes.length };
}

function scalarOf(mpint: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> | null {
  if (mpint.length === 0 || mpint[0]! & 0x80) return null;
  const padded = mpint[0] === 0;
  if (padded && (mpint.length < 2 || !(mpint[1]! & 0x80))) return null;
  const magnitude = padded ? mpint.subarray(1) : mpint;
  if (magnitude.length > 32) return null;
  return concat(new Uint8Array(32 - magnitude.length), magnitude);
}

async function digest(algorithm: "SHA-256" | "SHA-512", bytes: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest(algorithm, bytes));
}

const equal = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);
