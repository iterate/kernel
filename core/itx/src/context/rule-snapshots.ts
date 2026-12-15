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
import { unpackRootTable, type PackedRootTable } from "./root-table.ts";

export const SNAPSHOT_TTL_MS = 5_000;

export const UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS = 1_000;

export type RulesSnapshotAnswer = {
  version: string;
  rules?: ItxExpressionRewriteRule[];
  routing?: SnapshotRouting;
  packed?: PackedRootTable;
  ttlMs?: number;
  // Root RPC only. The receiver has a different clock. Never use this for a lease.
  handlerAtMs?: number;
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
// Even the slowest blocking cold wake we measured completed in 2,078ms.
// Reserve the last 900ms for one fresh stub if both earlier paths are wedged.
// An expired short lease or a platform retry must not restart the wait.
const ROOT_RESCUE_MS = 2_100;
const ROOT_WAIT_MS = 3_000;
// Once slow, check for other completed reads more often than we send.
const ROOT_RECHECK_MS = 50;
const ROOT_MIN_CALL_MS = 500;

export class StaleTable extends Error {
  readonly table: RulesSnapshotAnswer | undefined;
  constructor(table?: RulesSnapshotAnswer) {
    super("the call was routed by a table that is no longer the context's: route it again");
    this.table = table;
  }
}

type SnapshotRead = {
  answer: Promise<RuleSnapshot | undefined>;
  deadline: number;
  root?: ReturnType<typeof rootRead>;
};

type Read = {
  (ifVersion: string | undefined, plain?: true, probeAt?: number): Promise<RulesSnapshotAnswer>;
  syncWrites?: () => Promise<void>;
};
type RootMeasure = (name: string, values: number[], outcome: string, writeMs: number) => void;
const rootStart = { cold: 1, expired: 2, renewal: 3, prediction: 4, reread: 5, worker: 6 } as const;
// Leave room for the observed two-second dispatch stall. A busy worker
// still waits over half of the five-second lease before starting a renewal.
const WORKER_RENEW_AHEAD_MS = 2_250;

export class RuleSnapshotCache {
  readonly #held = new Map<string, RuleSnapshot>();
  readonly #reading = new WeakMap<object, Map<string, SnapshotRead>>();
  readonly #readBehind = new WeakSet<RuleSnapshot>();
  #nextHedgeAt = -Infinity;

  held(name: string): RuleSnapshot | undefined {
    return this.#held.get(name);
  }

  withInputLock<T>(
    ctx: Pick<DurableObjectState, "blockConcurrencyWhile">,
    measure: Metrics,
    work: () => Promise<T>,
  ): Promise<T> {
    return ctx.blockConcurrencyWhile(() => {
      // The object keeps the same ctx, but the new lock blocks delivery of
      // earlier RPC replies and timers. Joining one here would wait on our
      // own lock. Detach only pending reads, leaving their waiters and all
      // completed leases intact. Readers inside the lock still coalesce.
      const pending = this.#reading.get(ctx);
      this.#reading.delete(ctx);
      if (pending?.size) {
        const root = pending.get("/")?.root;
        measure("rule_snapshot.lock_detached", [
          pending.size,
          Number(!!root),
          Number(root?.blockingDeadline !== undefined),
        ]);
      }
      return work();
    });
  }

  put(name: string, answered: RulesSnapshotAnswer, readAt: number): void {
    this.#keep(name, structuredClone(answered), this.#held.get(name), readAt);
  }

  #readsFor(scope: object) {
    let reads = this.#reading.get(scope);
    if (!reads) this.#reading.set(scope, (reads = new Map()));
    return reads;
  }

  // A previous traversal suggests that the next one might need the root.
  // Only get() can start the shared foreground clock or spend the last send.
  prefetchRoot(
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void,
    measure?: RootMeasure,
  ): void {
    this.#background("/", this.#readsFor(scope), this.#held.get("/"), Date.now(), read, keepAlive, measure);
  }

  // On a hit the worker resolver bypasses get() and its read-behind. Only
  // warm the table. The worker is still resolved again at its own deadline.
  renewRootForWorker(
    worker: { at: string; vouched: boolean; validUntil: number },
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void,
    measure?: RootMeasure,
  ): void {
    if (!worker.vouched || worker.at !== "/") return;
    const now = Date.now();
    if (now >= worker.validUntil || worker.validUntil - now > WORKER_RENEW_AHEAD_MS) return;
    const held = this.#held.get("/");
    if (!held || held.expiresAt !== worker.validUntil || held.expiresAt - held.readAt !== SNAPSHOT_TTL_MS)
      return;
    this.#background("/", this.#readsFor(scope), held, now, read, keepAlive, measure, "worker");
  }

  #background(
    name: string,
    reads: Map<string, SnapshotRead>,
    held: RuleSnapshot | undefined,
    now: number,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void,
    measure?: RootMeasure,
    renewal: "renewal" | "worker" = "renewal",
  ) {
    if (reads.has(name)) return;
    const live = held && now < held.expiresAt;
    if (live) {
      if (now < (held.readAt + held.expiresAt) / 2 || this.#readBehind.has(held)) return;
      this.#readBehind.add(held);
    }
    const reading = this.#read(reads, name, read, held, measure, undefined, live ? renewal : "prediction");
    const behind = this.#answerInTime(reads, name, reading);
    keepAlive(behind.catch((error: unknown) => logReadBehindFailure(name, error)));
  }

  async get(
    name: string,
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void = () => {},
    measure?: RootMeasure,
  ): Promise<RuleSnapshot> {
    const reads = this.#readsFor(scope);
    let rootDeadline: number | undefined;
    for (let tries = 0; tries < SNAPSHOT_REREADS; tries++) {
      const held = this.#held.get(name);
      const now = Date.now();
      if (held && now < held.expiresAt) {
        this.#background(name, reads, held, now, read, keepAlive, measure);
        return held;
      }
      const pending = reads.get(name);
      const reading = pending ?? this.#read(reads, name, read, held, measure, rootDeadline);
      if (reading.root) {
        // A prefetch or renewal can be several seconds old when a caller
        // needs it. Share one foreground deadline from that caller onwards.
        reading.root.blockingDeadline ??= pending ? now + ROOT_WAIT_MS : reading.deadline;
        rootDeadline = Math.min(rootDeadline ?? Infinity, reading.root.blockingDeadline);
      }
      const deadline = Math.min(rootDeadline ?? Infinity, reading.deadline);
      const snapshot = await this.#answerInTime(reads, name, reading, deadline);
      if (snapshot && Date.now() < snapshot.expiresAt) return snapshot;
      if (
        rootDeadline !== undefined &&
        ((!snapshot && !reading.root?.canRefresh()) || rootDeadline - Date.now() < ROOT_MIN_CALL_MS)
      )
        throw unavailableError(
          "overloaded",
          `root rule snapshot could not complete within ${ROOT_WAIT_MS}ms`,
        );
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
    deadline = reading.deadline,
  ): Promise<RuleSnapshot | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now()));
    });
    const snapshot = await Promise.race([reading.answer, timedOut]).finally(() =>
      clearTimeout(timer),
    );
    // A reread can join work that started later. Don't cancel its other waiters.
    if (snapshot || deadline < reading.deadline) return snapshot;
    if (reading.root) {
      if (reads.get(name) === reading) reads.delete(name);
      return reading.root.timeout();
    }
    if (reads.get(name) !== reading) return;
    reads.delete(name);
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
  #slowRoot(held: RuleSnapshot | undefined, allowSend: boolean) {
    const ready = this.#held.get("/");
    const now = Date.now();
    if (ready && ready !== held && now < ready.expiresAt) return ready;
    if (!allowSend) return;
    if (now < this.#nextHedgeAt) return "limited" as const;
    this.#nextHedgeAt = now + ROOT_HEDGE_MS;
    return "send" as const;
  }

  #read(
    reads: Map<string, SnapshotRead>,
    name: string,
    read: Read,
    held: RuleSnapshot | undefined,
    measure: RootMeasure | undefined,
    rootDeadline?: number,
    background?: "renewal" | "prediction" | "worker",
  ): SnapshotRead {
    const readAt = Date.now();
    const deadline = rootDeadline ?? readAt + (name === "/" ? ROOT_WAIT_MS : SNAPSHOT_TTL_MS);
    const send = (plain = false, probeAt?: number) =>
      plain ? read(held?.version, true, probeAt) : read(held?.version);
    const root =
      name === "/"
        ? rootRead(
            send,
            readAt,
            deadline,
            background ?? (rootDeadline !== undefined ? "reread" : held ? "expired" : "cold"),
            (allowSend) => this.#slowRoot(held, allowSend),
            measure,
            read.syncWrites,
          )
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
        // A late RPC may run before its timer after a scheduling pause.
        if (!answered || (root && Date.now() >= deadline)) return root?.timeout();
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
    const reading = { answer, deadline, root };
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

class BadRootReply extends Error {}

// The first read gets at most three sends, including any platform retry.
// Use the same conditional version, lease start and deadline for all legs.
function rootRead(
  send: (plain: boolean, probeAt?: number) => Promise<RulesSnapshotAnswer>,
  started: number,
  deadline: number,
  reason: keyof typeof rootStart,
  slow: (allowSend: boolean) => RuleSnapshot | "send" | "limited" | undefined,
  measure?: RootMeasure,
  syncWrites?: () => Promise<void>,
) {
  const reread = reason === "reread";
  const pending = new Set<Promise<RulesSnapshotAnswer>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let checkDue = deadline;
  let lateBy = 0;
  let handlerAt = -1;
  let winningCall = 0;
  let winningSendMs = -1;
  let body = 0;
  let plainBytes = -1;
  let packedBytes = -1;
  let badReply = false;
  let writeMs = -1;

  // Workers can hold outbound RPC until previous writes are durable. Observe
  // the first send's pending writes once, even with multiple readers/hedges.
  // The callback also includes scheduling delay. Never await or retry it.
  function observeWrites() {
    if (!syncWrites || !measure) return;
    writeMs = -2;
    try {
      void syncWrites().then(
        () => { writeMs = Math.max(0, Date.now() - started); },
        () => { writeMs = -3; },
      );
    } catch {
      writeMs = -3;
    }
  }
  let attempts = 0;
  let hedgeAt: number | undefined;
  let winner = "single";
  let overloaded = false;

  const inTime = () => !reading.finished && Date.now() < deadline;
  const canSend = () => !overloaded && deadline - Date.now() >= ROOT_MIN_CALL_MS;
  async function call(label: string) {
    const number = ++attempts;
    const sentMs = Date.now() - started;
    // Keep the raw workerd RPC promise so finish() can release a pending loser.
    let rpc: Promise<RulesSnapshotAnswer> | undefined;
    try {
      // Keep one leg on the original representation. A decoder failure
      // must never discard an independent valid result or request stale data.
      // A slow read already has an extra call. Only that second leg asks
      // the owner about pending writes, using the caller point's start mark.
      rpc = send(number === 2 || badReply, number === 2 ? started : undefined);
      pending.add(rpc);
      if (number === 1) observeWrites();
      const wire = copyAnswer(await rpc);
      let answered = wire;
      if (wire.packed && inTime()) {
        try {
          answered = unpackRootTable(wire);
        } catch {
          badReply = true;
          throw new BadRootReply("Could not decode the root table");
        }
      }
      return { answered, packed: wire.packed, label, number, sentMs };
    } catch (error) {
      if (failureKind(error) === "overloaded") overloaded = true;
      throw error;
    } finally {
      if (rpc) pending.delete(rpc);
    }
  }

  async function raceCalls() {
    try {
      if (!inTime() || !canSend()) return;
      const first = attempts ? "retry" : reread ? "reread" : "original";
      let active = call(first);
      let interval = ROOT_HEDGE_MS;
      while (inTime()) {
        checkDue = Date.now() + interval;
        const delayed = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), interval);
        });
        const result = await Promise.race([active, delayed]);
        lateBy = Math.max(lateBy, Date.now() - checkDue);
        if (result) {
          handlerAt = result.answered.handlerAtMs ?? -1;
          winningCall = result.number;
          winningSendMs = result.sentMs;
          body = result.packed ? 3 : result.answered.rules ? 2 : 1;
          plainBytes = result.packed?.bytes ?? -1;
          packedBytes = result.packed?.data?.byteLength ?? -1;
          if (result.label !== "original" || hedgeAt !== undefined) winner = result.label;
          return result.answered;
        }
        if (!inTime()) return;
        interval = ROOT_RECHECK_MS;
        // Another request can refresh the lease even after both calls stall.
        // Only a blocking reader can spend the final send, whether the
        // second call was a hedge or a retry after an early disconnect.
        const rescue =
          attempts === 2 &&
          reading.blockingDeadline !== undefined &&
          !reading.canRefresh() &&
          Date.now() - started >= ROOT_RESCUE_MS;
        const next = slow(!reread && canSend() && (attempts === 1 || rescue));
        if (!next) continue;
        if (next === "limited") {
          if (hedgeAt === undefined) winner = next;
          continue;
        }
        if (next !== "send") {
          winner = "reused";
          return { reuse: next };
        }
        const label = rescue ? "rescue" : "hedge";
        hedgeAt ??= Date.now();
        active = firstAnswer(active, call(label));
      }
    } catch (error) {
      if (!reading.finished) throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const reading = {
    async attempt() {
      try {
        return await raceCalls();
      } catch (error) {
        if (error instanceof BadRootReply && attempts === 1 && !reread && reading.canRetry())
          return raceCalls();
        throw error;
      }
    },
    // A disconnect on both legs must not spend the foreground reserve
    // for a prediction or renewal that nobody is waiting for.
    canRetry: (): boolean =>
      attempts < (reading.blockingDeadline === undefined ? 2 : 3) && inTime() && canSend(),
    // When a foreground caller joined a late renewal, reserve the last send
    // for a fresh conditional read after the renewal's own deadline.
    canRefresh: (): boolean =>
      !overloaded && attempts < 3 && (reading.blockingDeadline ?? 0) - deadline >= ROOT_MIN_CALL_MS,
    blockingDeadline: undefined as number | undefined,
    finished: false,
    timeout() {
      // A different scope may have completed after the last polling tick.
      const ready = slow(false);
      if (typeof ready === "object") {
        reading.finish("reused");
        return ready;
      }
      reading.finish(reading.canRefresh() ? "renewal-timeout" : "deadline");
    },
    finish(outcome = winner) {
      if (reading.finished) return;
      reading.finished = true;
      clearTimeout(timer);
      releaseRpcSessions([...pending]);
      pending.clear();
      const now = Date.now();
      const ms = now - started;
      const hedgeMs = hedgeAt === undefined ? -1 : now - hedgeAt;
      // Keep the original columns. Time spent blocking excludes work done
      // ahead of demand and includes any earlier expired read in this lookup.
      const waitUntil = reading.blockingDeadline;
      const blocking = waitUntil !== undefined;
      const waitMs = blocking ? now - (waitUntil - ROOT_WAIT_MS) : -1;
      // The first five columns are stable. Record both clocks in the same
      // point so a long caller can be investigated even when its trace is missing.
      // Lateness measures observed check gaps, not CPU usage or network time.
      // The host inserts reader and age before reply format, decoded bytes,
      // encoded bytes and whether any reply failed to decode.
      measure?.("rule_snapshot.root_ms", [
        ms, attempts, hedgeMs, Number(blocking), waitMs,
        rootStart[reason], started, handlerAt, Math.max(lateBy, now - checkDue),
        winningCall, winningSendMs, body, plainBytes, packedBytes, Number(badReply),
      ], outcome, writeMs);
      if (outcome === "deadline")
        console.warn({
          event: "rule-snapshot.platform-failure-read-deadline",
          name: "rulesSnapshot",
          context: "/",
          waitedMs: blocking ? waitMs : ms,
          writeMs,
          attempts,
          blocking,
        });
      if (hedgeAt !== undefined)
        console.info({
          event: "rule-snapshot.root-hedged",
          ms, hedgeMs, outcome, blocking, attempts, waitMs, writeMs,
        });
    },
  };
  return reading;
}

// A transport error from one leg should not discard a healthy answer from the
// other. Surface a refusal or application error immediately, even after a stall.
async function firstAnswer<T>(a: Promise<T>, b: Promise<T>): Promise<T> {
  const withFallback = (other: Promise<T>) => (error: unknown) => {
    if (!(error instanceof BadRootReply) && !isPlatformFailureKind(failureKind(error))) throw error;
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
