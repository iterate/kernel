import type { PersonsPolicy } from "iterate/api";
import type { ItxExpression } from "iterate/expression";
import { errorCode, releaseRpcSessions, reportIssue } from "iterate/lib";
import {
  failureKind,
  isPlatformFailureKind,
  ONCE_NOW,
  retryPlatformFailures,
} from "iterate/platform-retry";
import type { FetchRouteTable } from "../fetch-routes.ts";
import { unavailable, unavailableError } from "../unavailable.ts";
import type { ItxExpressionRewriteRule } from "./itx-expression-rewriting.ts";

export const SNAPSHOT_TTL_MS = 5_000;

export const UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS = 1_000;

export type RulesSnapshotAnswer = {
  version: string;
  rules?: ItxExpressionRewriteRule[];
  routing?: SnapshotRouting;
  /** Facets on this context whose processor row names a `persons` admission policy. */
  personFacets?: Record<string, PersonsPolicy>;
  ttlMs?: number;
};

type SnapshotRouting = { fetchRoutes: FetchRouteTable; ingressTarget: ItxExpression | null };

export type RuleSnapshot = {
  version: string;
  rules: readonly ItxExpressionRewriteRule[];
  routing: SnapshotRouting;
  personFacets?: Record<string, PersonsPolicy>;
  readAt: number;
  expiresAt: number;
};

export const SNAPSHOT_REREADS = 3;

export class StaleTable extends Error {
  readonly table: RulesSnapshotAnswer | undefined;
  constructor(table?: RulesSnapshotAnswer) {
    super("the call was routed by a table that is no longer the context's: route it again");
    this.table = table;
  }
}

type SnapshotRead = { answer: Promise<RuleSnapshot>; expiresAt: number };

class RuleSnapshotCache {
  readonly #held = new Map<string, RuleSnapshot>();
  readonly #reading = new WeakMap<object, Map<string, SnapshotRead>>();
  readonly #readBehind = new WeakSet<RuleSnapshot>();
  held(name: string): RuleSnapshot | undefined {
    return this.#held.get(name);
  }

  put(name: string, answered: RulesSnapshotAnswer, readAt: number): void {
    this.#keep(name, structuredClone(answered), this.#held.get(name), readAt);
  }

  async get(
    name: string,
    scope: object,
    read: (ifVersion: string | undefined) => Promise<RulesSnapshotAnswer>,
    keepAlive: (reading: Promise<unknown>) => void = () => {},
  ): Promise<RuleSnapshot> {
    let reads = this.#reading.get(scope);
    if (!reads) this.#reading.set(scope, (reads = new Map()));
    for (let tries = 0; tries < SNAPSHOT_REREADS; tries++) {
      const held = this.#held.get(name);
      const now = Date.now();
      if (held && now < held.expiresAt) {
        const halfLife = (held.readAt + held.expiresAt) / 2;
        if (now >= halfLife && !this.#readBehind.has(held) && !reads.has(name)) {
          this.#readBehind.add(held);
          const behind = this.#answerInTime(reads, name, this.#read(reads, name, read, held));
          keepAlive(behind.catch((error: unknown) => logReadBehindFailure(name, error)));
        }
        return held;
      }
      const reading = reads.get(name) || this.#read(reads, name, read, held);
      const snapshot = await this.#answerInTime(reads, name, reading);
      if (snapshot && Date.now() < snapshot.expiresAt) return snapshot;
    }
    throw unavailableError(
      "overloaded",
      `the rule snapshot of ${name} arrived expired ${SNAPSHOT_REREADS} times: its owner answers slower than a snapshot lasts`,
    );
  }

  async #answerInTime(
    reads: Map<string, SnapshotRead>,
    name: string,
    reading: SnapshotRead,
  ): Promise<RuleSnapshot | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lifetimeOver = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, reading.expiresAt - Date.now()));
    });
    const snapshot = await Promise.race([reading.answer, lifetimeOver]).finally(() =>
      clearTimeout(timer),
    );
    if (snapshot || reads.get(name) !== reading) return snapshot;
    reads.delete(name);
    console.warn({
      event: "rule-snapshot.platform-failure-read-deadline",
      name: "rulesSnapshot",
      context: name,
      waitedMs: SNAPSHOT_TTL_MS,
    });
    return undefined;
  }

  #read(
    reads: Map<string, SnapshotRead>,
    name: string,
    read: (ifVersion: string | undefined) => Promise<RulesSnapshotAnswer>,
    held: RuleSnapshot | undefined,
  ): SnapshotRead {
    const readAt = Date.now();
    const expiresAt = readAt + SNAPSHOT_TTL_MS;
    const answer = retryPlatformFailures(() => read(held?.version), {
      area: "rule-snapshot",
      schedule: ONCE_NOW,
      idempotent: true,
      kind: failureKind,
      describe: () => ({ name: "rulesSnapshot", context: name }),
    })
      .catch((error: unknown) => {
        throw unavailable(error);
      })
      .then((result): RuleSnapshot => {
        const answered = structuredClone(result);
        releaseRpcSessions([result]);
        return this.#keep(name, answered, held, readAt);
      })
      .finally(() => {
        if (reads.get(name) === reading) reads.delete(name);
      });
    const reading = { answer, expiresAt };
    reads.set(name, reading);
    return reading;
  }

  #keep(
    name: string,
    answered: RulesSnapshotAnswer,
    held: RuleSnapshot | undefined,
    readAt: number,
  ): RuleSnapshot {
    const unchanged = answered.version === held?.version ? held : undefined;
    const rules = answered.rules || unchanged?.rules;
    const routing = answered.routing || unchanged?.routing;
    const personFacets = answered.personFacets ?? unchanged?.personFacets;
    if (!rules || !routing)
      throw new Error(
        `the rule snapshot of ${name} answered version ${answered.version} without its rows`,
      );
    const snapshot = {
      version: answered.version,
      rules,
      routing,
      ...(personFacets && { personFacets }),
      readAt,
      expiresAt: readAt + (answered.ttlMs ?? SNAPSHOT_TTL_MS),
    };
    if ((this.#held.get(name)?.readAt ?? -Infinity) >= readAt) return snapshot;
    this.#held.delete(name);
    this.#held.set(name, snapshot);
    if (this.#held.size > 1_000) this.#held.delete(this.#held.keys().next().value!);
    return snapshot;
  }
}

function logReadBehindFailure(name: string, error: unknown): void {
  const kind = failureKind(error);
  if (isPlatformFailureKind(kind)) return;
  if (kind === "refused")
    console.info({
      event: "rule-snapshot.read-behind-refused",
      context: name,
      code: errorCode(error),
      message: String(error),
    });
  else reportIssue("rule-snapshot.read-behind", error, { context: name });
}

export const ruleSnapshots = new RuleSnapshotCache();
