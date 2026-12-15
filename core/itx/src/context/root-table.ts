import { isDeepStrictEqual } from "node:util";
import { gzipSync, gunzipSync } from "node:zlib";
import type { RulesSnapshotAnswer } from "./rule-snapshots.ts";

// The caller opts in. During a rolling deploy either end may still
// expect the ordinary structured result. Never cache a lease or a timestamp.
export const ROOT_TABLE_FORMAT = "gzip-v1";
export type PackedRootTable = { data: Uint8Array; bytes: number };
const MIN_BYTES = 16 * 1024;
const MAX_BYTES = 256 * 1024;

function pack(answer: RulesSnapshotAnswer): PackedRootTable | undefined {
  try {
    const body = { rules: answer.rules, routing: answer.routing };
    const json = JSON.stringify(body);
    if (json.length > MAX_BYTES || json.length * 3 < MIN_BYTES) return;
    const bytes = new TextEncoder().encode(json);
    if (bytes.length < MIN_BYTES || bytes.length > MAX_BYTES) return;
    // Expressions can carry arguments. Only use JSON if every value and
    // every own key of this particular table survives exactly.
    if (!isDeepStrictEqual(body, JSON.parse(json))) return;
    const data = gzipSync(bytes, { level: 1 });
    if (data.length < bytes.length * 0.75) return { data: new Uint8Array(data), bytes: bytes.length };
  } catch {
    // A table that cannot be encoded still travels over the original RPC.
  }
}

export class RootTableEncoding {
  // The same version used by conditional reads covers the context life,
  // rule rows, ingress target and fetch routes. Drop the prior body on change.
  #latest?: { version: string; packed?: PackedRootTable };

  encode(answer: RulesSnapshotAnswer): RulesSnapshotAnswer {
    if (!answer.rules || !answer.routing) return answer;
    if (this.#latest?.version !== answer.version)
      this.#latest = { version: answer.version, packed: pack(answer) };
    const { packed } = this.#latest;
    if (!packed) return answer;
    const { version, ttlMs, handlerAtMs } = answer;
    return { version, ttlMs, handlerAtMs, packed };
  }
}

export function unpackRootTable(answer: RulesSnapshotAnswer): RulesSnapshotAnswer {
  if (!answer.packed) return answer;
  const { data, bytes } = answer.packed;
  if (
    answer.rules !== undefined ||
    answer.routing !== undefined ||
    !(data instanceof Uint8Array) ||
    !Number.isSafeInteger(bytes) ||
    bytes > MAX_BYTES ||
    bytes < MIN_BYTES ||
    data.byteLength >= bytes
  )
    throw new Error("Invalid packed root table");
  const plain = gunzipSync(data, { maxOutputLength: bytes });
  if (plain.length !== bytes) throw new Error("Wrong root table size");
  const { rules, routing } = JSON.parse(plain.toString("utf8"));
  if (!Array.isArray(rules) || !routing?.fetchRoutes || !Object.hasOwn(routing, "ingressTarget"))
    throw new Error("Incomplete root table");
  const { version, ttlMs, handlerAtMs } = answer;
  return { version, ttlMs, handlerAtMs, rules, routing };
}
