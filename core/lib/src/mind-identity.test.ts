import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import {
  canVerifyMlDsa65,
  type IdentityRecord,
  identityHashOf,
  identityKeyIdOf,
  identityRecordText,
  type IdentityState,
  nextIdentity,
  signIdentityRecord,
} from "./mind-identity.ts";
import { base64url, signedBytes } from "./signed.ts";
import { newSshKey, sshsigOf } from "./test-support/ssh-signer.ts";

const encoder = new TextEncoder();
/** 16 signatures, a key id of 43 characters and a signature of 4412 are the most a record has. */
const KEY_ID = "A".repeat(43);

test("a genesis is accepted, and its hash is the mind id", async () => {
  const laptop = await newRawKey("laptop");
  const text = genesisText([laptop]);
  const mind = createHash("sha256").update(text).digest("hex");
  expect(await identityHashOf(text)).toBe(mind);
  // `toEqual`: the answer is exactly the new state and the one signer.
  expect(await nextIdentity(unborn(mind), await signed(text, [laptop]))).toEqual({
    state: { expected: mind, head: mind, position: 1, current: JSON.parse(text) },
    signedBy: [{ key: laptop.id, label: "laptop", algorithm: "ML-DSA-65", signs: "raw" }],
  });
});

test("a record signed with no constant of the library's is accepted: the bytes are pinned here", async () => {
  // Every constant of the format is written out here: the namespace, the payload type, the DSSE
  // framing, the key id and the hash. A change to one of them in the library fails this test.
  const laptop = await newRawKey("laptop");
  const agent = await newSshKey("P-256");
  const device = await newSshKey("Ed25519", "ssh:iterate-mind-root");
  const idOf = (publicKey: Uint8Array) =>
    createHash("sha256").update(publicKey).digest("base64url");
  const text = JSON.stringify({
    version: 1,
    prev: null,
    nonce: "AAECAwQFBgcICQoLDA0ODw",
    rootKeys: [
      { ...laptop.entry, attestation: "AAEC" },
      {
        signs: "sshsig",
        algorithm: "P-256",
        publicKey: base64url(agent.publicKey),
        label: "agent",
      },
      {
        signs: "sshsig",
        algorithm: "Ed25519",
        publicKey: base64url(device.publicKey),
        application: "ssh:iterate-mind-root",
        label: "YubiKey 5C",
      },
    ],
    threshold: 3,
    workingKeys: [],
    hostnames: ["mind.example.com", "example.org"],
    alsoKnownAs: ["did:plc:example", "nostr:npub1example"],
  });
  const textBytes = encoder.encode(text);
  const type = "application/vnd.iterate.mind-identity+json";
  const dsse = encoder.encode(`DSSEv1 ${type.length} ${type} ${textBytes.length} ${text}`);
  const signatures = [
    {
      key: idOf(Buffer.from(laptop.entry.publicKey, "base64url")),
      sig: base64url(
        new Uint8Array(await crypto.subtle.sign({ name: "ML-DSA-65" }, laptop.privateKey, dsse)),
      ),
    },
    {
      key: idOf(agent.publicKey),
      sig: base64url(await sshsigOf(agent, textBytes, "iterate-mind-identity")),
    },
    {
      key: idOf(device.publicKey),
      sig: base64url(await sshsigOf(device, textBytes, "iterate-mind-identity", { flags: 0x05 })),
    },
  ];
  const mind = createHash("sha256").update(textBytes).digest("hex");
  // `toEqual`: the state and the three signers, with nothing more and nothing less.
  expect(await nextIdentity(unborn(mind), { record: text, signatures })).toEqual({
    state: { expected: mind, head: mind, position: 1, current: JSON.parse(text) },
    signedBy: [
      { key: signatures[0]!.key, label: "laptop", algorithm: "ML-DSA-65", signs: "raw" },
      { key: signatures[1]!.key, label: "agent", algorithm: "P-256", signs: "sshsig" },
      {
        key: signatures[2]!.key,
        label: "YubiKey 5C",
        algorithm: "Ed25519",
        signs: "sshsig",
        userVerified: true,
      },
    ],
  });
});

test("a genesis that hashes to another id is refused", async () => {
  const laptop = await newRawKey("laptop");
  const text = genesisText([laptop]);
  const other = await identityHashOf(genesisText([laptop]));
  expect(await nextIdentity(unborn(other), await signed(text, [laptop]))).toEqual({
    reason: "wrong-genesis",
    message: "The genesis does not hash to the expected mind id.",
    signedByCurrentRoot: false,
  });
});

test("a later record with too few signatures of the old keys is refused", async () => {
  const [laptop, words, fresh] = await Promise.all(["laptop", "words", "fresh"].map(newRawKey));
  const state = await born([laptop!, words!], 2);
  const text = laterText(state, { rootKeys: [laptop!.entry, fresh!.entry], threshold: 1 });
  expect(await nextIdentity(state, await signed(text, [laptop!, fresh!]))).toEqual({
    reason: "too-few-old-signatures",
    message: "Too few root keys of the last accepted record signed.",
    signedByCurrentRoot: true,
  });
});

test("a later record with too few signatures of its own keys is refused", async () => {
  const [laptop, fresh] = await Promise.all(["laptop", "fresh"].map(newRawKey));
  const state = await born([laptop!]);
  const text = laterText(state, { rootKeys: [laptop!.entry, fresh!.entry], threshold: 2 });
  expect(await nextIdentity(state, await signed(text, [laptop!]))).toMatchObject({
    reason: "too-few-new-signatures",
  });
});

test("a later record needs an ML-DSA-65 signature on the old side and on the new side", async () => {
  const [laptop, fresh] = await Promise.all(["laptop", "fresh"].map(newRawKey));
  const yubikey = await newFidoKey("YubiKey");
  const state = await born([laptop!, yubikey]);
  const text = laterText(state, { rootKeys: [yubikey.entry, fresh!.entry] });
  // The device counts on both sides; the ML-DSA-65 key that signs is on one side only.
  expect(await nextIdentity(state, await signed(text, [yubikey, fresh!]))).toMatchObject({
    reason: "no-ml-dsa-old-signature",
  });
  expect(await nextIdentity(state, await signed(text, [yubikey, laptop!]))).toMatchObject({
    reason: "no-ml-dsa-new-signature",
  });
  expect(await nextIdentity(state, await signed(text, [yubikey, laptop!, fresh!]))).toMatchObject({
    state: { position: 2 },
    signedBy: [
      { label: "laptop", signs: "raw" },
      { label: "YubiKey", algorithm: "Ed25519", signs: "sshsig", userVerified: false },
      { label: "fresh", signs: "raw" },
    ],
  });
});

test("one signature of a key that stays counts on both sides", async () => {
  const [laptop, fresh] = await Promise.all(["laptop", "fresh"].map(newRawKey));
  const state = await born([laptop!]);
  const text = laterText(state, {
    rootKeys: [{ ...laptop!.entry, label: "old laptop" }, fresh!.entry],
  });
  // `toEqual`: one signer, named once, with the label that this record gives it.
  expect(await nextIdentity(state, await signed(text, [laptop!]))).toEqual({
    state: {
      expected: state.expected,
      head: await identityHashOf(text),
      position: 2,
      current: JSON.parse(text),
    },
    signedBy: [{ key: laptop!.id, label: "old laptop", algorithm: "ML-DSA-65", signs: "raw" }],
  });
});

test("one key's signature twice does not reach a threshold of two", async () => {
  const [laptop, words] = await Promise.all(["laptop", "words"].map(newRawKey));
  const state = await born([laptop!, words!], 2);
  const text = laterText(state, { hostnames: ["mind.example.org"] });
  const once = await laptop!.sign(text);
  expect(await nextIdentity(state, { record: text, signatures: [once, once] })).toMatchObject({
    reason: "signer-twice",
    signedByCurrentRoot: false,
  });
  expect(await nextIdentity(state, { record: text, signatures: [once] })).toMatchObject({
    reason: "too-few-old-signatures",
    signedByCurrentRoot: true,
  });
});

test("a FIDO key's signature says whether the person was verified, and needs a touch", async () => {
  const laptop = await newRawKey("laptop");
  const yubikey = await newFidoKey("YubiKey");
  const state = await born([laptop, yubikey]);
  const text = laterText(state, { hostnames: ["mind.example.org"] });
  const signaturesWith = async (flags: number) => ({
    record: text,
    signatures: [await laptop.sign(text), await yubikey.sign(text, { flags })],
  });
  expect(await nextIdentity(state, await signaturesWith(0x05))).toMatchObject({
    signedBy: [{ label: "laptop" }, { label: "YubiKey", userVerified: true }],
  });
  expect(await nextIdentity(state, await signaturesWith(0x04))).toMatchObject({
    reason: "bad-signature",
  });
});

test("the threshold falls only by a record that the old threshold signed", async () => {
  const [laptop, words] = await Promise.all(["laptop", "words"].map(newRawKey));
  const state = await born([laptop!, words!], 2);
  const lower = laterText(state, { threshold: 1 });
  expect(await nextIdentity(state, await signed(lower, [laptop!]))).toMatchObject({
    reason: "too-few-old-signatures",
  });
  const lowered = await accepted(state, await signed(lower, [laptop!, words!]));
  const alone = laterText(lowered, { hostnames: ["mind.example.org"] });
  expect(await nextIdentity(lowered, await signed(alone, [words!]))).toMatchObject({
    state: { position: 3, current: { threshold: 1, hostnames: ["mind.example.org"] } },
  });
});

test("the writer puts the fields in the schema's order, and refuses a record that does not fit", async () => {
  const laptop = await newRawKey("laptop");
  const record: IdentityRecord = JSON.parse(genesisText([laptop]));
  const shuffled: IdentityRecord = JSON.parse(
    JSON.stringify(Object.fromEntries(Object.entries(record).reverse())),
  );
  expect(identityRecordText(shuffled)).toBe(identityRecordText(record));
  expect(() => identityRecordText(unchecked<IdentityRecord>({ ...record, version: 2 }))).toThrow();
});

test("a text with a lone surrogate has no hash and no signature", async () => {
  const laptop = await newRawKey("laptop");
  const text = genesisText([laptop]) + String.fromCharCode(0xd800);
  await expect(identityHashOf(text)).rejects.toThrow("lone surrogate");
  await expect(laptop.sign(text)).rejects.toThrow("lone surrogate");
});

type RawKey = Awaited<ReturnType<typeof newRawKey>>;
type FidoKey = Awaited<ReturnType<typeof newFidoKey>>;
type GenesisKeys = {
  laptop: RawKey;
  yubikey: FidoKey;
  working: IdentityRecord["workingKeys"][number];
};
type LaterKeys = { laptop: RawKey; yubikey: FidoKey };
type ExtraSigners = {
  laptop: RawKey;
  words: RawKey;
  fresh: RawKey;
  stranger: RawKey;
  text: string;
};
type Posters = { laptop: RawKey; stranger: RawKey; fork: string };
type Envelope = Awaited<ReturnType<typeof signed>>;

/** A value as a type that it does not have: what a caller with no types can pass. The one cast
 *  of this file's tests. */
const unchecked = <Type>(value: unknown) => value as Type;

/** A log with no record yet, which must start with the genesis that hashes to `expected`. */
const unborn = (expected: string) =>
  ({ expected, head: null, position: 0, current: null }) as const;

const genesisText = (keys: { entry: IdentityRecord["rootKeys"][number] }[], threshold = 1) =>
  identityRecordText({
    version: 1,
    prev: null,
    nonce: base64url(crypto.getRandomValues(new Uint8Array(16))),
    rootKeys: keys.map((key) => key.entry),
    threshold,
    workingKeys: [],
    hostnames: ["mind.example.com"],
    alsoKnownAs: [],
  });

/** The text of the record after `state`'s last one: that record, with `change`. */
const laterText = (state: IdentityState, change: Partial<IdentityRecord>) =>
  identityRecordText({ ...state.current!, nonce: undefined, prev: state.head, ...change });

type Signer = { sign: (text: string) => Promise<{ key: string; sig: string }> };

const signed = async (record: string, keys: Signer[]) => ({
  record,
  signatures: await Promise.all(keys.map((key) => key.sign(record))),
});

async function accepted(before: IdentityState, value: unknown) {
  const next = await nextIdentity(before, value);
  if (!("state" in next)) throw new Error(`not accepted: ${JSON.stringify(next)}`);
  return next.state;
}

/** The state after a genesis that every one of `keys` signed. */
async function born(
  keys: (Signer & { entry: IdentityRecord["rootKeys"][number] })[],
  threshold = 1,
) {
  const text = genesisText(keys, threshold);
  return accepted(unborn(await identityHashOf(text)), await signed(text, keys));
}

/** A person's ML-DSA-65 key, made as the test runs. */
async function newRawKey(label: string) {
  // WebCrypto's types answer a key or a pair for an algorithm they do not know by name, and
  // list no `raw-public` format yet; a signature algorithm makes a pair.
  const pair = (await crypto.subtle.generateKey({ name: "ML-DSA-65" }, false, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const publicKey = base64url(
    new Uint8Array(await crypto.subtle.exportKey("raw-public" as "raw", pair.publicKey)),
  );
  const id = await identityKeyIdOf(publicKey);
  return {
    entry: { signs: "raw", algorithm: "ML-DSA-65", publicKey, label } as const,
    id,
    privateKey: pair.privateKey,
    sign: (text: string) => signIdentityRecord(text, pair.privateKey, id),
  };
}

/** A software key that signs as a FIDO device does through `ssh-keygen -Y sign`. */
async function newFidoKey(label: string) {
  const key = await newSshKey("Ed25519", "ssh:iterate-mind-root");
  const publicKey = base64url(key.publicKey);
  const id = await identityKeyIdOf(publicKey);
  return {
    entry: {
      signs: "sshsig",
      algorithm: "Ed25519",
      publicKey,
      application: key.application,
      label,
    } as const,
    id,
    sign: async (text: string, spoiled?: Parameters<typeof sshsigOf>[3]) => ({
      key: id,
      sig: base64url(await sshsigOf(key, encoder.encode(text), "iterate-mind-identity", spoiled)),
    }),
  };
}
