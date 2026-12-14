import * as v from "valibot";
import { sha256Hex } from "./acts.ts";
import { base64url, fromBase64url, keyIdOf, signedBytes } from "./signed.ts";
import { sshVerifyKeyOf, verifySshsig } from "./sshsig.ts";

export const IdentityHash = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
const bytes = (maxLength: number) =>
  v.pipe(v.string(), v.check(text => text.length <= maxLength && /^[A-Za-z0-9_-]+$/.test(text) &&
    text.length % 4 !== 1 && base64url(fromBase64url(text)) === text));
const Label = v.pipe(v.string(), v.minLength(1), v.maxLength(80), v.check((label) => label.isWellFormed()));
export const IdentityHostname = v.pipe(v.string(), v.regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/));

const RawKey = v.strictObject({
  signs: v.literal("raw"),
  algorithm: v.picklist(["ML-DSA-65"]),
  publicKey: bytes(2603),
  label: Label,
  attestation: v.optional(bytes(22_000)),
});
const SshKey = v.strictObject({
  signs: v.literal("sshsig"),
  algorithm: v.picklist(["Ed25519", "P-256"]),
  publicKey: bytes(87),
  application: v.optional(v.pipe(v.string(), v.regex(/^ssh:[!-~]{0,60}$/))),
  label: Label,
  attestation: v.optional(bytes(22_000)),
});
const RootKey = v.variant("signs", [RawKey, SshKey]);
const WorkingKey = v.strictObject({ ...RawKey.entries,  purpose: v.pipe(v.string(), v.regex(/^[a-z][a-z0-9-]{0,31}$/)) });

export const IdentityRecord = v.strictObject({
  version: v.literal(1),
  prev: v.nullable(IdentityHash),
  nonce: v.optional(bytes(22)),
  rootKeys: v.pipe(v.array(RootKey), v.minLength(1), v.maxLength(8)),
  threshold: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(8)),
  workingKeys: v.pipe(v.array(WorkingKey), v.maxLength(8)),
  hostnames: v.pipe(v.array(IdentityHostname), v.minLength(1), v.maxLength(8)),
  alsoKnownAs: v.pipe(v.array(v.pipe(v.string(), v.regex(/^[a-z][a-z0-9+.-]*:[!-~]{1,500}$/))), v.maxLength(16)),
});
export type IdentityRecord = v.InferOutput<typeof IdentityRecord>;

export const RECORD_MAX_BYTES = 64 * 1024;

export const SignedRecord = v.strictObject({
  record: v.pipe(v.string(), v.maxLength(RECORD_MAX_BYTES)),
  signatures: v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(16), v.array(v.strictObject({ key: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{43}$/)), sig: bytes(4412) }))),
});
export type SignedRecord = v.InferOutput<typeof SignedRecord>;

export const IDENTITY_SSHSIG_NAMESPACE = "iterate-mind-identity";

const IDENTITY_PAYLOAD_TYPE = "application/vnd.iterate.mind-identity+json";

const ML_DSA_65 = { name: "ML-DSA-65" } as const;

const IdentityState = v.union([
  v.strictObject({
    expected: IdentityHash,
    head: v.null(),
    position: v.literal(0),
    current: v.null(),
  }),
  v.strictObject({
    expected: IdentityHash,
    head: IdentityHash,
    position: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    current: IdentityRecord,
  }),
]);
export type IdentityState = v.InferOutput<typeof IdentityState>;

export type IdentitySigner = Pick<v.InferOutput<typeof RootKey>, "label" | "algorithm" | "signs"> & {
  key: string;
  userVerified?: boolean;
};

const REFUSALS = {
  "state-not-valid": "The state of the log that the check was given is not a consistent state.",
  "no-ml-dsa-runtime": "This runtime cannot verify ML-DSA-65, so it can check no record.",
  "check-failed": "The check itself failed, which says nothing about the record.",
  "not-a-signed-record": "The value is not a record with its signatures, or it is too large.",
  "signer-twice": "Two signatures name the same key.",
  "text-not-canonical": "The record's text is not what JSON.stringify writes for its value.",
  "record-not-valid": "The record has a missing, an unknown or a wrong field.",
  "not-next": "The record's `prev` is not the hash of the last accepted record.",
  "wrong-genesis": "The genesis does not hash to the expected mind id.",
  nonce: "A genesis has a nonce of 16 bytes, and no later record has a nonce.",
  "genesis-working-key": "A genesis lists no working key.",
  "threshold-unreachable": "The threshold is higher than the number of root keys.",
  "no-ml-dsa-root-key": "No root key is an ML-DSA-65 key.",
  "key-length": "A public key has the wrong length for its algorithm.",
  "key-not-valid": "A public key is not a real key of its algorithm.",
  "key-twice": "A key is listed twice.",
  "key-changed": "A root key that stays is listed with another way to sign than before.",
  "unknown-signer": "A signature names no root key of the last accepted record or of this one.",
  "bad-signature": "A signature does not verify under the key that it names.",
  "too-few-old-signatures": "Too few root keys of the last accepted record signed.",
  "no-ml-dsa-old-signature": "No ML-DSA-65 root key of the last accepted record signed.",
  "too-few-new-signatures": "Too few of the record's own root keys signed.",
  "no-ml-dsa-new-signature": "No ML-DSA-65 root key of the record's own signed.",
} as const;

export type NextIdentity =
  | { state: IdentityState; signedBy: IdentitySigner[] }
  | { known: string }
  | { reason: keyof typeof REFUSALS; message: string; signedByCurrentRoot: boolean };

export async function nextIdentity(before: IdentityState, signed: unknown): Promise<NextIdentity> {
  let signedByCurrentRoot = false;
  const refused = (reason: keyof typeof REFUSALS) => ({
    reason,
    message: REFUSALS[reason],
    signedByCurrentRoot,
  });
  try {
    const state = identityStateFrom(before);
    if (!state) return refused("state-not-valid");
    const envelope = readAs(SignedRecord, signed);
    if (!envelope || !envelope.record.isWellFormed()) return refused("not-a-signed-record");
    const { record: text, signatures } = envelope;
    const textBytes = utf8(text);
    if (textBytes.length > RECORD_MAX_BYTES) return refused("not-a-signed-record");
    if (new Set(signatures.map(({ key }) => key)).size !== signatures.length)
      return refused("signer-twice");

    if (!(await canVerifyMlDsa65())) return refused("no-ml-dsa-runtime");
    const hash = await sha256Hex(textBytes);
    if (hash === state.head) return { known: hash };

    const message = { sshsig: textBytes, raw: signedBytes(text, IDENTITY_PAYLOAD_TYPE) };
    const verified = new Map<string, { userVerified?: boolean } | false>();
    const old = await votesOf(state.current?.rootKeys || [], signatures, message, verified);
    signedByCurrentRoot = old.signers.length > 0;

    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return refused("text-not-canonical");
    }
    const record = readAs(IdentityRecord, value);
    if (!record) return refused("record-not-valid");
    if (JSON.stringify(value) !== text) return refused("text-not-canonical");

    if (record.prev !== state.head) return refused("not-next");
    if (!state.head && hash !== state.expected) return refused("wrong-genesis");

    const nonceBytes = record.nonce ? fromBase64url(record.nonce).length : 0;
    if (nonceBytes !== (state.head ? 0 : 16)) return refused("nonce");
    if (!state.head && record.workingKeys.length > 0) return refused("genesis-working-key");
    if (record.threshold > record.rootKeys.length) return refused("threshold-unreachable");
    if (!record.rootKeys.some((key) => key.algorithm === "ML-DSA-65"))
      return refused("no-ml-dsa-root-key");
    const keys = [...record.rootKeys, ...record.workingKeys];
    const lengths = { "ML-DSA-65": 1952, Ed25519: 32, "P-256": 65 };
    if (keys.some((key) => fromBase64url(key.publicKey).length !== lengths[key.algorithm]))
      return refused("key-length");
    for (const key of record.rootKeys) {
      if (key.signs !== "sshsig") continue;
      if (!(await sshVerifyKeyOf(key.algorithm, fromBase64url(key.publicKey))))
        return refused("key-not-valid");
    }
    if (new Set(keys.map((key) => key.publicKey)).size !== keys.length) return refused("key-twice");
    const waysBefore = new Map(
      (state.current?.rootKeys || []).map((key) => [key.publicKey, wayOf(key)]),
    );
    if (record.rootKeys.some((key) => (waysBefore.get(key.publicKey) || wayOf(key)) !== wayOf(key)))
      return refused("key-changed");

    const own = await votesOf(record.rootKeys, signatures, message, verified);
    if (signatures.some(({ key }) => !old.keyIds.has(key) && !own.keyIds.has(key)))
      return refused("unknown-signer");
    if (old.bad || own.bad) return refused("bad-signature");

    if (state.current) {
      if (old.signers.length < state.current.threshold) return refused("too-few-old-signatures");
      if (!old.signers.some((signer) => signer.algorithm === "ML-DSA-65"))
        return refused("no-ml-dsa-old-signature");
    }
    if (own.signers.length < record.threshold) return refused("too-few-new-signatures");
    if (!own.signers.some((signer) => signer.algorithm === "ML-DSA-65"))
      return refused("no-ml-dsa-new-signature");

    const signedBy = new Map(
      [...old.signers, ...own.signers].map((signer) => [signer.key, signer]),
    );
    return {
      state: {
        expected: state.expected,
        head: hash,
        position: state.position + 1,
        current: record,
      },
      signedBy: [...signedBy.values()],
    };
  } catch {
    return refused("check-failed");
  }
}

export function identityStateFrom(value: unknown): IdentityState | null {
  const state = readAs(IdentityState, value);
  if (!state?.current) return state;
  const genesisIsHead = state.head === state.expected;
  if (genesisIsHead !== (state.position === 1) || genesisIsHead !== !state.current.prev)
    return null;
  return state;
}

export async function canVerifyMlDsa65(): Promise<boolean> {
  return mlDsa65VerifyKeyOf(new Uint8Array(1952)).then(
    () => true,
    () => false,
  );
}

export function identityRecordText(record: IdentityRecord): string {
  return JSON.stringify(v.parse(IdentityRecord, record));
}

export async function identityHashOf(text: string): Promise<string> {
  return sha256Hex(wellFormedBytesOf(text));
}

export const identityKeyIdOf = keyIdOf;

export async function signIdentityRecord(
  record: string,
  privateKey: Parameters<typeof crypto.subtle.sign>[1],
  key: string,
): Promise<SignedRecord["signatures"][number]> {
  wellFormedBytesOf(record);
  const sig = await crypto.subtle.sign(
    ML_DSA_65,
    privateKey,
    signedBytes(record, IDENTITY_PAYLOAD_TYPE),
  );
  return { key, sig: base64url(new Uint8Array(sig)) };
}

async function votesOf(
  rootKeys: IdentityRecord["rootKeys"],
  signatures: SignedRecord["signatures"],
  message: SignedMessage,
  verified: Map<string, { userVerified?: boolean } | false>,
) {
  const keyIds = new Set<string>();
  const signers: IdentitySigner[] = [];
  let bad = false;
  for (const rootKey of rootKeys) {
    const key = await identityKeyIdOf(rootKey.publicKey);
    keyIds.add(key);
    const signature = signatures.find((candidate) => candidate.key === key);
    if (!signature) continue;
    if (!verified.has(key)) verified.set(key, await verifiedBy(rootKey, signature.sig, message));
    const vote = verified.get(key);
    if (!vote) {
      bad = true;
      continue;
    }
    const { label, algorithm, signs } = rootKey;
    signers.push({ key, label, algorithm, signs, ...vote });
  }
  return { keyIds, signers, bad };
}

type SignedMessage = { sshsig: Uint8Array<ArrayBuffer>; raw: Uint8Array<ArrayBuffer> };

async function verifiedBy(
  rootKey: IdentityRecord["rootKeys"][number],
  sig: string,
  message: SignedMessage,
): Promise<{ userVerified?: boolean } | false> {
  if (rootKey.signs === "sshsig") {
    const answer = await verifySshsig({
      blob: fromBase64url(sig),
      message: message.sshsig,
      namespace: IDENTITY_SSHSIG_NAMESPACE,
      key: {
        algorithm: rootKey.algorithm,
        publicKey: fromBase64url(rootKey.publicKey),
        application: rootKey.application,
      },
    });
    if ("refused" in answer) return false;
    return answer;
  }
  const verifyKey = await mlDsa65VerifyKeyOf(fromBase64url(rootKey.publicKey)).catch(() => null);
  if (!verifyKey) return false;
  const valid = await crypto.subtle.verify(ML_DSA_65, verifyKey, fromBase64url(sig), message.raw);
  if (!valid) return false;
  return {};
}

function mlDsa65VerifyKeyOf(publicKey: Uint8Array<ArrayBuffer>) {
  return crypto.subtle.importKey(
    "raw-public" as "raw",
    publicKey,
    ML_DSA_65,
    false,
    ["verify"],
  );
}

const wayOf = (key: IdentityRecord["rootKeys"][number]) =>
  [key.signs, key.algorithm, key.signs === "sshsig" ? key.application : undefined].join(" ");

function readAs<Schema extends v.GenericSchema>(schema: Schema, value: unknown): v.InferOutput<Schema> | null {
  try {
    const read = v.safeParse(schema, value);
    if (!read.success) return null;
    return read.output;
  } catch {
    return null;
  }
}

const encoder = new TextEncoder();
const utf8 = (text: string) => new Uint8Array(encoder.encode(text));

function wellFormedBytesOf(text: string): Uint8Array<ArrayBuffer> {
  if (!text.isWellFormed()) throw new Error("the text has a lone surrogate: it has no UTF-8 bytes");
  return utf8(text);
}
