import type { ItxExpression } from "iterate/expression";
import { errorCode, releaseRpcSessions, reportIssue } from "iterate/lib";
import {
  failureKind,
  isPlatformFailureKind,
  ONCE_NOW,
  retryPlatformFailures,
} from "iterate/platform-retry";
import type { FetchRouteTable } from "../fetch-routes.ts";
import type { Metrics } from "../metrics.ts";
import { unavailable, unavailableError } from "../unavailable.ts";
import type { ItxExpressionRewriteRule } from "./itx-expression-rewriting.ts";

export const SNAPSHOT_TTL_MS = 5_000;

export const UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS = 1_000;

export type RulesSnapshotAnswer = {
  version: string;
  rules?: ItxExpressionRewriteRule[];
  routing?: SnapshotRouting;
  ttlMs?: number;
};

type SnapshotRouting = { fetchRoutes: FetchRouteTable; ingressTarget: ItxExpression | null };

export type RuleSnapshot = {
  version: string;
  rules: readonly ItxExpressionRewriteRule[];
  routing: SnapshotRouting;
  readAt: number;
  expiresAt: number;
};

export const SNAPSHOT_REREADS = 3;

// Above the measured p99 of calls to /, including intercontinental calls. The lease
// bounds how long we can use an answer, not how long to wait on a single RPC session.
const ROOT_HEDGE_MS = 350;

export class StaleTable extends Error {
  readonly table: RulesSnapshotAnswer | undefined;
  constructor(table?: RulesSnapshotAnswer) {
    super("the call was routed by a table that is no longer the context's: route it again");
    this.table = table;
  }
}

type SnapshotRead = {
  answer: Promise<RuleSnapshot | undefined>;
  expiresAt: number;
  root?: ReturnType<typeof rootRead>;
};

type Read = (ifVersion: string | undefined) => Promise<RulesSnapshotAnswer>;

export class RuleSnapshotCache {
  readonly #held = new Map<string, RuleSnapshot>();
  readonly #reading = new WeakMap<object, Map<string, SnapshotRead>>();
  readonly #readBehind = new WeakSet<RuleSnapshot>();
  #nextHedgeAt = -Infinity;

  held(name: string): RuleSnapshot | undefined {
    return this.#held.get(name);
  }

  put(name: string, answered: RulesSnapshotAnswer, readAt: number): void {
    this.#keep(name, structuredClone(answered), this.#held.get(name), readAt);
  }

  async get(
    name: string,
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void = () => {},
    measure?: Metrics,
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
          const reading = this.#read(reads, name, read, held, measure, "behind");
          const behind = this.#answerInTime(reads, name, reading);
          keepAlive(behind.catch((error: unknown) => logReadBehindFailure(name, error)));
        }
        return held;
      }
      const reading =
        reads.get(name) || this.#read(reads, name, read, held, measure, tries ? "reread" : "wait");
      if (reading.root) reading.root.blocking = true;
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
    reading.root?.finish("deadline");
    console.warn({
      event: "rule-snapshot.platform-failure-read-deadline",
      name: "rulesSnapshot",
      context: name,
      waitedMs: SNAPSHOT_TTL_MS,
    });
    return undefined;
  }

  // An isolate may have many unrelated waiters. Reuse only completed, live
  // answers, never another request's I/O. Space the extra calls even on a cold
  // burst. A cancelled request cannot leave a permanent slot occupied.
  #slowRoot(held: RuleSnapshot | undefined) {
    const ready = this.#held.get("/");
    const now = Date.now();
    if (ready && ready !== held && now < ready.expiresAt) return ready;
    if (now < this.#nextHedgeAt) return "limited" as const;
    this.#nextHedgeAt = now + ROOT_HEDGE_MS;
    return "send" as const;
  }

  #read(
    reads: Map<string, SnapshotRead>,
    name: string,
    read: Read,
    held: RuleSnapshot | undefined,
    measure: Metrics | undefined,
    mode: "wait" | "behind" | "reread",
  ): SnapshotRead {
    const readAt = Date.now();
    const expiresAt = readAt + SNAPSHOT_TTL_MS;
    const send = () => read(held?.version);
    const root =
      name === "/"
        ? rootRead(send, readAt, mode === "reread" ? undefined : () => this.#slowRoot(held), measure)
        : undefined;
    const answer = retryPlatformFailures<RulesSnapshotAnswer | { reuse: RuleSnapshot } | undefined>(
      root?.attempt ?? (() => send().then(copyAnswer)),
      {
        area: "rule-snapshot",
        schedule: ONCE_NOW,
        idempotent: root?.canRetry ?? true,
        kind: failureKind,
        describe: () => ({ name: "rulesSnapshot", context: name }),
      },
    )
      .then((answered) => {
        if (root?.finished) return;
        if (!answered) {
          root?.finish("deadline");
          return;
        }
        const snapshot =
          "reuse" in answered ? answered.reuse : this.#keep(name, answered, held, readAt);
        root?.finish(Date.now() >= snapshot.expiresAt ? "expired" : undefined);
        return snapshot;
      })
      .catch((error: unknown) => {
        root?.finish("error");
        throw unavailable(error);
      })
      .finally(() => {
        if (reads.get(name) === reading) reads.delete(name);
      });
    const reading = { answer, expiresAt, root };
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
    if (!rules || !routing)
      throw new Error(
        `the rule snapshot of ${name} answered version ${answered.version} without its rows`,
      );
    const snapshot = {
      version: answered.version,
      rules,
      routing,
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

function copyAnswer(result: RulesSnapshotAnswer): RulesSnapshotAnswer {
  try {
    return structuredClone(result);
  } finally {
    releaseRpcSessions([result]);
  }
}

// At most one extra RPC on the first read. A transport failure can still use
// the existing unhedged platform retry, including when a deploy resets both.
function rootRead(
  send: () => Promise<RulesSnapshotAnswer>,
  started: number,
  slow: (() => RuleSnapshot | "send" | "limited") | undefined,
  measure?: Metrics,
) {
  const pending = new Set<Promise<RulesSnapshotAnswer>>();
  let attempts = 0;
  let hedgeAt: number | undefined;
  let winner = "single";
  let overloaded = false;

  const inTime = () => !reading.finished && Date.now() < started + SNAPSHOT_TTL_MS;
  async function call(label: string) {
    attempts++;
    // Keep the raw workerd RPC promise so finish() can release a pending loser.
    let rpc: Promise<RulesSnapshotAnswer> | undefined;
    try {
      rpc = send();
      pending.add(rpc);
      return { answered: copyAnswer(await rpc), label };
    } catch (error) {
      if (failureKind(error) === "overloaded") overloaded = true;
      throw error;
    } finally {
      if (rpc) pending.delete(rpc);
    }
  }

  async function attempt() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!inTime()) return;
      if (attempts || !slow) {
        winner = attempts ? "retry" : "reread";
        return (await call(winner)).answered;
      }
      const original = call("original");
      while (inTime()) {
        const delayed = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ROOT_HEDGE_MS);
        });
        const early = await Promise.race([original, delayed]);
        if (early) return early.answered;
        if (!inTime()) return;
        const next = slow();
        if (next === "limited") {
          // A different scope just hedged. Recheck the completed cache on the
          // next tick rather than waiting out the full lease on a stuck call.
          winner = next;
          continue;
        }
        if (next !== "send") {
          winner = "reused";
          return { reuse: next };
        }
        // Fresh stub, same conditional version, original lease start. Only the
        // winner can reach the cache, even if the loser resolves after disposal.
        hedgeAt = Date.now();
        const result = await firstAnswer(original, call("hedge"));
        winner = result.label;
        return result.answered;
      }
    } catch (error) {
      if (!reading.finished) throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const reading = {
    attempt,
    canRetry: () => !overloaded && inTime(),
    blocking: false,
    finished: false,
    finish(outcome = winner) {
      if (reading.finished) return;
      reading.finished = true;
      releaseRpcSessions([...pending]);
      pending.clear();
      const now = Date.now();
      const ms = now - started;
      const hedgeMs = hedgeAt === undefined ? -1 : now - hedgeAt;
      const blocking = reading.blocking;
      measure?.("rule_snapshot.root_ms", [ms, attempts, hedgeMs, Number(blocking)], outcome);
      if (hedgeAt !== undefined)
        console.info({ event: "rule-snapshot.root-hedged", ms, hedgeMs, outcome, blocking });
    },
  };
  return reading;
}

// A transport error from one leg should not discard a healthy answer from the
// other. Surface a refusal or application error immediately, even after a stall.
async function firstAnswer<T>(a: Promise<T>, b: Promise<T>): Promise<T> {
  const withFallback = (other: Promise<T>) => (error: unknown) => {
    if (!isPlatformFailureKind(failureKind(error))) throw error;
    return other;
  };
  return Promise.race([a.catch(withFallback(b)), b.catch(withFallback(a))]);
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
