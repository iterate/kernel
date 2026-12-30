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
  // Timing only. The receiver has a different clock. Never use this for a lease.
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
// Ordinary context reads can spend several seconds behind a cold input lock.
// Give the original its full lease, but don't spend it three times for one lookup.
const CONTEXT_HEDGE_MS = 750;
// On root, reserve the last 900ms for one fresh stub if both earlier paths are wedged.
// An expired short lease or a platform retry must not restart the wait.
const RESCUE_MS = 2_100;
const ROOT_WAIT_MS = 3_000;
// Rate limit extra sends across distinct owners.
const CONTEXT_HEDGE_SPACING_MS = 50;
const MIN_CALL_MS = 500;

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
  owner: ReturnType<typeof ownerRead>;
};

// The foreground clock and send limit survive a change of stubs and
// an expired short lease. Each attempt retains its own lease origin.
type ReadBudget = { blockingDeadline?: number; remaining: number; sent: number; readers: number };

type ScopeReads = {
  active: Map<string, SnapshotRead>;
  foreground: Map<string, { result: Promise<RuleSnapshot>; budget: ReadBudget }>;
};

type Read = {
  (ifVersion: string | undefined, plain?: true, probeAt?: number): Promise<RulesSnapshotAnswer>;
  syncWrites?: () => Promise<void>;
  relay?: (version: string | undefined, probeAt: number) => Promise<RulesSnapshotAnswer> | undefined;
};
type SnapshotMeasure = (
  name: string,
  values: number[],
  outcome: string,
  writeMs: number,
  sent: number,
  readers: number,
  context: string,
) => void;
const readStart = { cold: 1, expired: 2, renewal: 3, prediction: 4, reread: 5, worker: 6, wake: 7 } as const;
// Leave room for the observed two-second dispatch stall. A busy worker
// still waits over half of the five-second lease before starting a renewal.
const WORKER_RENEW_AHEAD_MS = 2_250;

export class RuleSnapshotCache {
  readonly #held = new Map<string, RuleSnapshot>();
  readonly #reading = new WeakMap<object, ScopeReads>();
  readonly #readBehind = new WeakSet<RuleSnapshot>();
  #nextRootHedgeAt = -Infinity;
  #nextContextHedgeAt = -Infinity;
  readonly #recentHedges = new Map<string, number>();
  readonly #blockingRoot = new Set<ReadBudget>();
  readonly #waiting = new Map<string, Set<() => void>>();

  // Only a change notification crosses scopes. The reader still checks its
  // own lease and deadline, and never joins another request's in-flight I/O.
  #listen(name: string, wake: () => void) {
    let waiting = this.#waiting.get(name);
    if (!waiting) this.#waiting.set(name, (waiting = new Set()));
    waiting.add(wake);
    return () => {
      waiting.delete(wake);
      if (!waiting.size) this.#waiting.delete(name);
    };
  }

  #changed(name: string) {
    for (const wake of this.#waiting.get(name) ?? []) wake();
  }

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
      const pending = this.#reading.get(ctx)?.active;
      this.#reading.delete(ctx);
      if (pending?.size) {
        const root = pending.get("/")?.owner;
        measure("rule_snapshot.lock_detached", [
          pending.size,
          Number(!!root),
          Number(root?.budget.blockingDeadline !== undefined),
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
    if (!reads) this.#reading.set(scope, (reads = { active: new Map(), foreground: new Map() }));
    return reads;
  }

  // A previous traversal suggests that the next one might need the root.
  // Only get() can start the shared foreground clock or spend the last send.
  prefetchRoot(
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void,
    measure?: SnapshotMeasure,
    trigger?: "wake",
  ): number | undefined {
    return this.#background(
      "/", this.#readsFor(scope), this.#held.get("/"), Date.now(), read, keepAlive, measure, trigger,
    );
  }

  // On a hit the worker resolver bypasses get() and its read-behind. Only
  // warm the table. The worker is still resolved again at its own deadline.
  renewRootForWorker(
    worker: { at: string; vouched: boolean; validUntil: number },
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void,
    measure?: SnapshotMeasure,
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
    group: ScopeReads,
    held: RuleSnapshot | undefined,
    now: number,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void,
    measure?: SnapshotMeasure,
    trigger: "renewal" | "worker" | "wake" = "renewal",
  ) {
    const reads = group.active;
    if (reads.has(name) || group.foreground.has(name)) return;
    const live = held && now < held.expiresAt;
    if (live) {
      if (trigger === "wake") return;
      if (now < (held.readAt + held.expiresAt) / 2 || this.#readBehind.has(held)) return;
      this.#readBehind.add(held);
    }
    const reason = live || trigger === "wake" ? trigger : "prediction";
    const reading = this.#read(reads, name, read, held, measure, undefined, reason);
    const behind = this.#answerInTime(reads, name, reading);
    keepAlive(behind.catch((error: unknown) => logReadBehindFailure(name, error)));
    return reading.owner.started;
  }

  get(
    name: string,
    scope: object,
    read: Read,
    keepAlive: (reading: Promise<unknown>) => void = () => {},
    measure?: SnapshotMeasure,
  ): Promise<RuleSnapshot> {
    const group = this.#readsFor(scope);
    const held = this.#held.get(name);
    const now = Date.now();
    if (held && now < held.expiresAt) {
      this.#background(name, group, held, now, read, keepAlive, measure);
      return Promise.resolve(held);
    }
    // Share the full wait, including failures, only within this scope and
    // for this exact owner. A new input lock gets a different group.
    const pending = group.foreground.get(name);
    if (pending) {
      pending.budget.readers++;
      return pending.result;
    }
    const budget = group.active.get(name)?.owner.budget ?? { remaining: 3, sent: 0, readers: 0 };
    budget.readers++;
    const result = this.#lookup(group.active, name, read, measure, budget).finally(() => {
      group.foreground.delete(name);
      if (name === "/" && this.#blockingRoot.delete(budget) && !this.#blockingRoot.size)
        this.#changed("/");
    });
    group.foreground.set(name, { result, budget });
    return result;
  }

  async #lookup(
    reads: Map<string, SnapshotRead>,
    name: string,
    read: Read,
    measure: SnapshotMeasure | undefined,
    budget: ReadBudget,
  ): Promise<RuleSnapshot> {
    const waitMs = name === "/" ? ROOT_WAIT_MS : SNAPSHOT_TTL_MS;
    for (let tries = 0; tries < SNAPSHOT_REREADS; tries++) {
      const held = this.#held.get(name);
      const now = Date.now();
      if (held && now < held.expiresAt) return held;
      const pending = reads.get(name);
      const reading = pending ?? this.#read(reads, name, read, held, measure, budget);
      // A prefetch can be several seconds old. Use one clock starting
      // from the first foreground reader, even if the prediction expires.
      budget.blockingDeadline ??= pending ? now + waitMs : reading.deadline;
      if (name === "/") {
        this.#expireRootWaiters(now);
        this.#blockingRoot.add(budget);
      }
      if (pending) reading.owner.wake();
      const deadline = Math.min(budget.blockingDeadline, reading.deadline);
      const snapshot = await this.#answerInTime(reads, name, reading, deadline);
      if (snapshot && Date.now() < snapshot.expiresAt) return snapshot;
      if (
        budget.remaining === 0 ||
        (!snapshot && !reading.owner.canRefresh()) ||
        budget.blockingDeadline - Date.now() < MIN_CALL_MS
      )
        throw unavailableError(
          "overloaded",
          `${name === "/" ? "root" : "context"} rule snapshot could not complete within ${waitMs}ms`,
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
    if (reads.get(name) === reading) reads.delete(name);
    return reading.owner.timeout();
  }

  // The isolate can outlive a cancelled caller and its finally block.
  #expireRootWaiters(now: number): void {
    for (const budget of this.#blockingRoot) {
      if (budget.blockingDeadline! > now) break;
      this.#blockingRoot.delete(budget);
    }
  }

  // An isolate may have many unrelated waiters. Reuse only completed, live
  // answers, never another request's I/O. Space the extra calls even on a cold
  // burst. A cancelled request cannot leave a permanent slot occupied.
  #slowRead(name: string, held: RuleSnapshot | undefined, allowSend: boolean, blocking: boolean) {
    const ready = this.#held.get(name);
    const now = Date.now();
    if (ready && ready !== held && now < ready.expiresAt) return ready;
    if (!allowSend) return;
    // A batch of slow child lookups or unblocked background renewals must not
    // spend the root's spare read while a foreground reader is waiting.
    if (name === "/") {
      if (!blocking) this.#expireRootWaiters(now);
      if (!blocking && this.#blockingRoot.size > 0) return Infinity;
      if (now < this.#nextRootHedgeAt) return this.#nextRootHedgeAt;
      this.#nextRootHedgeAt = now + ROOT_HEDGE_MS;
    } else {
      // Keep a single busy owner at the root's rate. Give unrelated owners
      // a turn every 50ms. At most seven entries can be live at this rate.
      const available = Math.max(this.#nextContextHedgeAt, this.#recentHedges.get(name) ?? -Infinity);
      if (now < available) return available;
      for (const [key, until] of this.#recentHedges)
        if (until <= now) this.#recentHedges.delete(key);
      this.#recentHedges.set(name, now + ROOT_HEDGE_MS);
      this.#nextContextHedgeAt = now + CONTEXT_HEDGE_SPACING_MS;
    }
    return "send" as const;
  }

  #read(
    reads: Map<string, SnapshotRead>,
    name: string,
    read: Read,
    held: RuleSnapshot | undefined,
    measure: SnapshotMeasure | undefined,
    budget?: ReadBudget,
    background?: "renewal" | "prediction" | "worker" | "wake",
  ): SnapshotRead {
    const readAt = Date.now();
    const deadline = budget?.blockingDeadline ?? readAt + (name === "/" ? ROOT_WAIT_MS : SNAPSHOT_TTL_MS);
    const send = (plain = false, probeAt?: number) =>
      plain ? read(held?.version, true, probeAt) : read(held?.version);
    const relay = read.relay;
    const owner = ownerRead(
      name,
      send,
      readAt,
      deadline,
      background ?? (budget?.blockingDeadline !== undefined ? "reread" : held ? "expired" : "cold"),
      // A joined prediction can have spent both sends before demand.
      budget ?? { remaining: 4, sent: 0, readers: 0 },
      (allowSend, blocking) => this.#slowRead(name, held, allowSend, blocking),
      (wake) => this.#listen(name, wake),
      measure,
      read.syncWrites,
      name === "/" && relay ? () => relay(held?.version, readAt) : undefined,
    );
    const answer = retryPlatformFailures<RulesSnapshotAnswer | { reuse: RuleSnapshot } | undefined>(
      owner.attempt,
      {
        area: "rule-snapshot",
        schedule: ONCE_NOW,
        idempotent: owner.canRetry,
        kind: failureKind,
        describe: () => ({ name: "rulesSnapshot", context: name }),
      },
    )
      .then((answered) => {
        if (owner.finished) return;
        // A late RPC may run before its timer after a scheduling pause.
        if (!answered || Date.now() >= deadline) return owner.timeout();
        const snapshot =
          "reuse" in answered ? answered.reuse : this.#keep(name, answered, held, readAt);
        owner.finish(Date.now() >= snapshot.expiresAt ? "expired" : undefined);
        return snapshot;
      })
      .catch((error: unknown) => {
        owner.finish("error");
        throw unavailable(error);
      })
      .finally(() => {
        if (reads.get(name) === reading) reads.delete(name);
      });
    const reading = { answer, deadline, owner };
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
    if (snapshot.expiresAt > Date.now()) this.#changed(name);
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
function ownerRead(
  name: string,
  send: (plain: boolean, probeAt?: number) => Promise<RulesSnapshotAnswer>,
  started: number,
  deadline: number,
  reason: keyof typeof readStart,
  budget: ReadBudget,
  slow: (allowSend: boolean, blocking: boolean) => RuleSnapshot | "send" | number | undefined,
  listen: (wake: () => void) => () => void,
  measure?: SnapshotMeasure,
  syncWrites?: () => Promise<void>,
  relay?: () => Promise<RulesSnapshotAnswer> | undefined,
) {
  const root = name === "/";
  const waitLimit = root ? ROOT_WAIT_MS : SNAPSHOT_TTL_MS;
  const hedgeDelay = root ? ROOT_HEDGE_MS : CONTEXT_HEDGE_MS;
  const reread = reason === "reread";
  const pending = new Set<Promise<RulesSnapshotAnswer>>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wake: (() => void) | undefined;
  let unlisten: (() => void) | undefined;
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
  let relayState: "sent" | "depth" | undefined;
  let attempts = 0;
  let hedgeAt: number | undefined;
  let winner = "single";

  const inTime = () => !reading.finished && Date.now() < deadline;
  const canSend = () => budget.remaining > 0 && deadline - Date.now() >= MIN_CALL_MS;
  async function call(label: string) {
    budget.remaining--;
    budget.sent++;
    const number = ++attempts;
    const sentMs = Date.now() - started;
    // Keep the raw workerd RPC promise so finish() can release a pending loser.
    let rpc: Promise<RulesSnapshotAnswer> | undefined;
    try {
      // Keep one leg on the original representation. A decoder failure
      // must never discard an independent valid result or request stale data.
      // A slow read already has an extra call. Only that second leg asks
      // the owner about pending writes, using the caller point's start mark.
      // Only replace a foreground hedge. Keep direct sends for retries,
      // background reads, malformed replies and the final rescue.
      if (
        relay && number === 2 && label === "hedge" &&
        !badReply && budget.blockingDeadline !== undefined
      ) {
        relayState = "sent";
        rpc = relay();
        if (!rpc) relayState = undefined;
      }
      rpc ??= send(root && (number === 2 || badReply), number === 2 ? started : undefined);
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
      // An extra Worker hop can exceed the depth limit even when a direct
      // read fits. Object callers still have their scheduled direct rescue.
      if (
        !reading.finished && number === 2 && relayState && error instanceof Error &&
        !errorCode(error) && error.message.startsWith("Subrequest depth limit exceeded.")
      ) {
        relayState = "depth";
        if (!syncWrites) budget.remaining = 0;
        throw unavailableError("overloaded", error.message);
      }
      if (!reading.finished && failureKind(error) === "overloaded") budget.remaining = 0;
      throw error;
    } finally {
      if (rpc) pending.delete(rpc);
    }
  }

  async function raceCalls() {
    try {
      if (!inTime()) return;
      if (attempts > 0) {
        const ready = slow(false, budget.blockingDeadline !== undefined);
        if (ready && typeof ready === "object") {
          winner = "reused";
          return { reuse: ready };
        }
      }
      if (!canSend()) return;
      const first = attempts ? "retry" : reread ? "reread" : "original";
      let active = call(first);
      checkDue = Date.now() + hedgeDelay;
      while (inTime()) {
        const delayed = new Promise<undefined>((resolve) => {
          wake = () => resolve(undefined);
          // #answerInTime owns the hard deadline. Only arm a timer here
          // when a specific hedge, rescue or rate-limit slot becomes due.
          if (checkDue < deadline)
            timer = setTimeout(wake, Math.max(0, checkDue - Date.now()));
        });
        const result = await Promise.race([active, delayed]);
        clearTimeout(timer);
        wake = undefined;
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
        unlisten ??= listen(() => wake?.());
        checkDue = deadline;
        // Another request can refresh the lease even after both calls stall.
        // Only a blocking reader can spend the final send, whether the
        // second call was a hedge or a retry after an early disconnect.
        const rescue =
          attempts === 2 &&
          budget.blockingDeadline !== undefined &&
          !reading.canRefresh() &&
          Date.now() - started >= RESCUE_MS;
        const next = slow(
          (root || budget.blockingDeadline !== undefined) &&
          !reread && canSend() && (attempts === 1 || rescue),
          budget.blockingDeadline !== undefined,
        );
        if (next === undefined) {
          if (attempts === 2 && !reread && !reading.canRefresh() &&
              budget.blockingDeadline !== undefined && started + RESCUE_MS > Date.now())
            checkDue = started + RESCUE_MS;
          continue;
        }
        if (typeof next === "number") {
          if (hedgeAt === undefined) winner = "limited";
          checkDue = Math.min(deadline, next);
          continue;
        }
        if (next !== "send") {
          winner = "reused";
          return { reuse: next };
        }
        const label = rescue ? "rescue" : "hedge";
        hedgeAt ??= Date.now();
        active = firstAnswer(active, call(label));
        if (!rescue && budget.blockingDeadline !== undefined && !reading.canRefresh())
          checkDue = started + RESCUE_MS;
      }
    } catch (error) {
      if (!reading.finished) throw error;
    } finally {
      clearTimeout(timer);
      unlisten?.();
      unlisten = undefined;
      wake = undefined;
    }
  }

  const reading = {
    wake() { if (unlisten) wake?.(); },
    started,
    async attempt() {
      try {
        return await raceCalls();
      } catch (error) {
        if (error instanceof BadRootReply && attempts === 1 && !reread && reading.canRetry())
          return raceCalls();
        // A disconnect in the last 500ms of a prediction cannot be
        // retried on that clock. The waiting caller can still have a
        // full send left. Never turn a refusal or overload into a retry.
        const kind = failureKind(error);
        if ((kind === "disconnected" || kind === "deploy-reset") && inTime() && !reading.canRetry()) {
          const ready = slow(false, budget.blockingDeadline !== undefined);
          if (ready && typeof ready === "object") {
            winner = "reused";
            return { reuse: ready };
          }
        }
        if (
          (kind === "disconnected" || kind === "deploy-reset") &&
          !canSend() &&
          reading.canRefresh()
        ) {
          reading.finish("renewal-disconnect");
          return;
        }
        throw error;
      }
    },
    // A disconnect on both legs must not spend the foreground reserve
    // for a prediction or renewal that nobody is waiting for.
    canRetry: (): boolean =>
      attempts < (budget.blockingDeadline === undefined ? 2 : 3) && inTime() && canSend(),
    // When a foreground caller joined a late renewal, reserve the last send
    // for a fresh conditional read after the renewal's own deadline.
    canRefresh: (): boolean =>
      budget.remaining > 0 && attempts < 3 &&
      (budget.blockingDeadline ?? 0) - deadline >= MIN_CALL_MS,
    budget,
    finished: false,
    timeout() {
      // A different scope may have completed before this timeout ran.
      const ready = slow(false, budget.blockingDeadline !== undefined);
      if (typeof ready === "object") {
        reading.finish("reused");
        return ready;
      }
      reading.finish(reading.canRefresh() ? "renewal-timeout" : "deadline");
    },
    finish(outcome = winner) {
      if (reading.finished) return;
      reading.finished = true;
      wake?.();
      unlisten?.();
      unlisten = undefined;
      clearTimeout(timer);
      releaseRpcSessions([...pending]);
      pending.clear();
      const now = Date.now();
      const ms = now - started;
      const hedgeMs = hedgeAt === undefined ? -1 : now - hedgeAt;
      // Keep the original columns. Time spent blocking excludes work done
      // ahead of demand and includes any earlier expired read in this lookup.
      const waitUntil = budget.blockingDeadline;
      const blocking = waitUntil !== undefined;
      const waitMs = blocking ? now - (waitUntil - waitLimit) : -1;
      // The first five columns are stable. Record both clocks in the same
      // point so a long caller can be investigated even when its trace is missing.
      // Lateness measures observed check gaps, not CPU usage or network time.
      // The host inserts reader and age before reply format, decoded bytes,
      // encoded bytes and whether any reply failed to decode.
      if (!root && ms < CONTEXT_HEDGE_MS && outcome === "single") return;
      measure?.(root ? "rule_snapshot.root_ms" : "rule_snapshot.context_ms", [
        ms, attempts, hedgeMs, Number(blocking), waitMs,
        readStart[reason], started, handlerAt, Math.max(lateBy, now - checkDue),
        winningCall, winningSendMs, body, plainBytes, packedBytes, Number(badReply),
      ], outcome, writeMs, budget.sent, budget.readers, name);
      if (outcome === "deadline")
        console.warn({
          event: "rule-snapshot.platform-failure-read-deadline",
          name: "rulesSnapshot",
          context: name,
          waitedMs: blocking ? waitMs : ms,
          writeMs,
          totalSends: budget.sent,
          readers: budget.readers,
          attempts,
          blocking,
        });
      if (root && hedgeAt !== undefined)
        console.info({
          event: "rule-snapshot.root-hedged",
          ms, hedgeMs, outcome, blocking, attempts, waitMs, writeMs,
          ...(relayState && { relay: relayState, lookupStartMs: started }),
          totalSends: budget.sent, readers: budget.readers,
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
