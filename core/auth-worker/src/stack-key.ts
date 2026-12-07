import { codedError } from "iterate/lib";
import { identityKeyIdOf } from "iterate/mind-identity";
import { publishedMindOf } from "iterate/mind-identity-log";
import {
  base64url,
  type Envelope,
  fromBase64url,
  isMindControlPlaneHostname,
  isMindId,
  MIND_FETCH_STATEMENT_TYPE,
  signedMlDsa65,
  type StackKeyDocument,
  statementText,
} from "iterate/signed";
import type { AuthService } from "iterate/workers";
import { configOf, type Env } from "./env.ts";
import { identityOf } from "./identity.ts";
import { canonicalPath } from "./key-rules.ts";

const ML_DSA_65 = { name: "ML-DSA-65" } as const;
// TS lib lacks ML-DSA raw-public/raw-seed formats; runtime receives these strings.
const RAW_PUBLIC = "raw-public" as "raw";
const RAW_SEED = "raw-seed" as "raw";
const DEFAULT_SECONDS = 5 * 60;
const MAX_SECONDS = 24 * 3600;

type StackKey = { key: string; publicKey: string; privateKey: CryptoKey };

const importedById = new Map<string, CryptoKey>();

export async function stackKeyOf(env: Env): Promise<StackKey> {
  const row = (await keptRow(env)) || (await madeRow(env));
  let privateKey = importedById.get(row.key);
  if (!privateKey) {
    // a failure throws here and keeps nothing: the next use tries again
    privateKey = await crypto.subtle.importKey(
      RAW_SEED,
      fromBase64url(row.seed),
      ML_DSA_65,
      false,
      ["sign"],
    );
    importedById.set(row.key, privateKey);
  }
  return { key: row.key, publicKey: row.public_key, privateKey };
}

type StackKeyRow = { key: string; public_key: string; seed: string };

const keptRow = (env: Env) =>
  env.DB.prepare(`select key, public_key, seed from stack_key where id = 1`).first<StackKeyRow>();

async function madeRow(env: Env): Promise<StackKeyRow> {
  const pair = (await crypto.subtle.generateKey(ML_DSA_65, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  // The Workers' types answer bytes or a JSON Web Key for any format: these are bytes.
  const exported = async (format: "raw", key: CryptoKey) =>
    base64url(new Uint8Array((await crypto.subtle.exportKey(format, key)) as ArrayBuffer));
  const publicKey = await exported(RAW_PUBLIC, pair.publicKey);
  await env.DB.prepare(
    `insert into stack_key (id, key, public_key, seed) values (1, ?1, ?2, ?3)
     on conflict do nothing`,
  )
    .bind(await identityKeyIdOf(publicKey), publicKey, await exported(RAW_SEED, pair.privateKey))
    .run();
  const row = await keptRow(env);
  if (!row) throw new Error("the stack's key was not kept");
  return row;
}

export async function stackKeyResponse(env: Env): Promise<Response> {
  const { stack, listed } = await stackKeyListing(env);
  const document: StackKeyDocument = {
    mind: configOf(env).controlPlaneHostname,
    mindId: configOf(env).mindId,
    key: stack.key,
    publicKey: stack.publicKey,
    algorithm: "ML-DSA-65",
    listed,
  };
  return Response.json(document, { headers: { "cache-control": "no-store" } });
}

export async function stackKeyIsListed(env: Env): Promise<boolean> {
  return (await stackKeyListing(env)).listed;
}

async function stackKeyListing(env: Env): Promise<{ stack: StackKey; listed: boolean }> {
  const [{ current }, stack] = await Promise.all([identityOf(env), stackKeyOf(env)]);
  const listed = !!current?.workingKeys.some(
    (key) =>
      key.purpose === "statements" &&
      key.algorithm === "ML-DSA-65" &&
      key.publicKey === stack.publicKey,
  );
  return { stack, listed };
}

export async function signedByStack(
  env: Env,
  input: Parameters<AuthService["sign"]>[0],
): Promise<Envelope> {
  const { mind, path, type, payload, about, expiresInSeconds = DEFAULT_SECONDS } = input;
  const { mindId, controlPlaneHostname: own } = configOf(env);
  const { stack, listed } = await stackKeyListing(env);
  // Uncoded Error so subscription delivery retries instead of halting permanently.
  if (!listed)
    throw new Error(
      "the mind's identity lists no working key of this stack yet, so the mind signs nothing as itself",
    );
  const requestToItself = type === MIND_FETCH_STATEMENT_TYPE;
  if (
    mind &&
    ((!isMindId(mind) && !isMindControlPlaneHostname(mind)) ||
      ([mindId, own].includes(mind) && !requestToItself))
  )
    throw codedError(
      "INVALID_INPUT",
      "a statement for another mind names its id, or its control-plane hostname, lowercase",
    );
  if (!path.startsWith("/"))
    throw codedError("INVALID_INPUT", "a statement's path is a context's path, starting with /");
  if (!type) throw codedError("INVALID_INPUT", "a statement needs a type");
  if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > MAX_SECONDS)
    throw codedError("INVALID_INPUT", "a statement expires between a second and a day ahead");
  const peer = !mind || isMindId(mind) ? mind : mind === own ? mindId : await mindIdAt(mind);
  if (peer === mindId && !requestToItself)
    throw codedError("INVALID_INPUT", `${mind} is this mind`);
  const at = Date.now();
  const statement = statementText({
    ...(peer ? { mind: peer, from: mindId, fromHost: own } : { mind: own }),
    path,
    type,
    payload,
    about,
    at,
    expires: at + expiresInSeconds * 1000,
  });
  return signedMlDsa65(statement, stack.privateKey, stack.key);
}

async function mindIdAt(hostname: string): Promise<string> {
  const published = await publishedMindOf(hostname, (request) => fetch(request));
  if ("why" in published) throw new Error(`${hostname} gave no identity: ${published.why}`);
  return published.expected;
}

const DELIVERY_PATH = /^\/integrations\/[^/]+\/[^/]+$/;

export async function signedDeliveryByStack(
  env: Env,
  input: {
    mind: string;
    path: string;
    type: string;
    payload?: Record<string, unknown>;
    about?: string[];
    expiresInSeconds?: number;
  },
): Promise<Envelope> {
  const { mind, path, type, payload, about, expiresInSeconds } = input;
  if (!mind) throw codedError("INVALID_INPUT", "a delivery names the mind it is for");
  if (!DELIVERY_PATH.test(path) || !canonicalPath(path))
    throw codedError("INVALID_INPUT", "a delivery's path is /integrations/<provider>/<account>");
  return signedByStack(env, {
    mind,
    path: `/minds/${configOf(env).mindId}${path}`,
    type,
    payload,
    about,
    expiresInSeconds,
  });
}
