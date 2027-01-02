// Retries ride the DO alarm because facets have no alarm (workerd#6810).

import type { ItxExpression } from "iterate/expression";
import { codedError, errorCode, jsonEqual, releaseRpcSessions, reportIssue, withTimeout } from "iterate/lib";
import {
  durableLadderDelayMs,
  failureKind,
  isPlatformFailureKind,
  logPlatformFailure,
} from "iterate/platform-retry";
import type { StreamPage } from "iterate/api";
import { type StreamEvent, consumesEvent, type ScannedRange } from "iterate/stream/processor";
import { causeOfDelivery, deepestCause, recordRefusal, type Cause } from "../cause.ts";
import { awaitAnswerReleasedIfRejected, callOn, walkSteps, FacetHandle, holdsRpcSession, RpcStubHandle } from "../context/dispatch.ts";
import type { Metrics } from "../metrics.ts";
import {
  type CoreState,
  type EventCopy,
  rowsPushingFacet,
  type Subscription,
  subscriptionRowFromEvent,
  targetIsAnotherService,
  targetIsLentCallback,
  targetOwnsProgress,
} from "./core-processor.ts";
import { evaluateFilter, evaluatePayload } from "./event-expressions.ts";
import {
  RECENT_EPHEMERALS_BUDGET_CHARS,
  type Stream,
  type SubscriptionCursor,
  type FanOutDeliveryRecord,
} from "./stream.ts";

const CURSOR_DELIVERY_CALL_WATCHDOG_MS = 20_000;
const DELIVERY_MAX_ATTEMPTS = 15;
const SLOW_FACET_DELIVERY_MS = 750;

// Zero denotes a returned call. Keep timeouts and restarts distinct even
// when the subscription heals immediately and the next call is fast.
function deliveryFailure(error: unknown): number {
  const code = errorCode(error);
  if (code === "TIMEOUT") return 2;
  if (code === "FACET_RESTARTED" || code === "FACET_ABORTED") return 3;
  if (code === "LOOP_LIMIT") return 4;
  return 1;
}

const DELIVERY_IN_FLIGHT_BUDGET_CHARS = 8 * 1024 * 1024;
const CURSOR_READ_PAGE_CHARS = 8 * 1024 * 1024;
const CURSOR_READ_BUDGET_CHARS =
  CURSOR_READ_PAGE_CHARS + RECENT_EPHEMERALS_BUDGET_CHARS + 1024 * 1024;
const PENDING_PUSHES_TOTAL_BUDGET_CHARS = 8 * 1024 * 1024;

const FAN_OUT_CALLS_IN_FLIGHT = 8;
const LONG_LADDER_CAP_MS = 4 * 60 * 60_000;
const FAN_OUT_PAUSE_AFTER_DISTINCT_FAILURES = 3;

const deterministicFailure = (error: unknown): boolean =>
  [
    "PERMANENT_FAILURE",
    "NOT_A_METHOD",
    "EVENT_TOO_LARGE",
    "FORBIDDEN", // a retry cannot change who the caller is
  ].includes(errorCode(error) ?? "");

export const TARGET_FAILURE_CODES: ReadonlySet<string> = new Set([
  "NO_ITX_EXPRESSION_MATCH",
  "NOT_A_METHOD",
  "FORBIDDEN",
  "GONE",
]);

type PendingPush = {
  queuedAt: number;
  // Evicted prefix slots before start are cleared and compacted lazily, then made dense on detach.
  events: (StreamEvent | undefined)[];
  eventChars: number[];
  start: number;
  order: number;
  range: ScannedRange;
  chars: number;
  droppedEvents: number;
};

type PendingTarget = { pending: PendingPush; events: StreamEvent[]; next: number };

const canDropPending = (pending: PendingPush): boolean =>
  pending.events.length - pending.start > 1;

// Find the earliest eligible queue with the largest char count in record order.
// When maxBound is known, resume from firstAtMax and rescan only after that tier is exhausted.
function findLargestPendingIndex(
  pendingList: PendingPush[],
  maxBound: number,
  firstAtMax: number,
): number {
  if (maxBound > 0) {
    for (let i = firstAtMax; i < pendingList.length; i++) {
      const candidate = pendingList[i]!;
      if (canDropPending(candidate) && candidate.chars === maxBound) return i;
    }
  }
  let bestIndex = -1;
  let bestChars = 0;
  for (let i = 0; i < pendingList.length; i++) {
    const candidate = pendingList[i]!;
    if (canDropPending(candidate) && candidate.chars > bestChars) {
      bestChars = candidate.chars;
      bestIndex = i;
    }
  }
  return bestIndex;
}

const serializedChars = (events: StreamEvent[]): number =>
  events.reduce((n, event) => n + JSON.stringify(event).length, 0);

type FanOutRow = {
  onDrained?: () => void;
  configuredAtOffset: number;
  admittedThroughOffset: number;
  slots: Set<number>;
  overdue: Set<number>;
  outcomes: Set<Promise<void>>;
  aloneOffset: number | undefined;
  dangling: boolean;
  refusedUntil: number | undefined;
  pumping: boolean;
  pumpAgain: boolean;
  waitingForRoom: boolean;
  preferRetry: boolean;
  deliveredSinceTiming: number;
  longestWaitMs: number;
};

type FanOutCall = { event: StreamEvent; chars: number; attempt: number };

type FanOutFailure = { type: string; offset: number; attempts: number; error: unknown };

type SubscriptionDeliveryRecord = {
  deliveryChain: Promise<unknown>;
  pendingPush?: PendingPush;
  pushing?: boolean;
  recovering?: boolean;
  // A normal in-flight push is silent. On restart only the durable cursor remains.
  guardedPush?: SubscriptionCursor;
  lastDeliveredThroughOffset?: number;
  cursor?: SubscriptionCursor;
  evaluatedTargetHead?: {
    configuredAtOffset: number;
    rewriteRulesRef: object;
  } & EvaluatedTargetHead;
  deliveries: Map<number, FanOutDeliveryRecord>;
  fanOut?: FanOutRow;
};

function facetBusy(record: SubscriptionDeliveryRecord): boolean {
  return !!(record.pushing || record.recovering ||
    (record.pendingPush && record.guardedPush === record.cursor));
}

// A method's receiver can be a native stub returned by a remote factory. Its
// lookup owns a running RPC until disposal, even after the method has replied.
// Kernel facet and callback handles are reusable and own no such session.
const receiverOf = (head: unknown): Disposable | undefined =>
  holdsRpcSession(head) ? { [Symbol.dispose]: () => releaseRpcSessions([head]) } : undefined;

type EvaluatedTargetHead = {
  head: unknown;
  validUntil: number;
  routedTo: string;
  call: (events: StreamEvent[], range: ScannedRange) => Promise<void>;
  deliverEvent: (event: StreamEvent) => Promise<void>;
};

// A call larger than the whole budget takes it when nothing is held, so it never deadlocks.
class DeliveryCharsBudget {
  readonly #budgetChars: number;
  #heldChars = 0;
  readonly #waiters: (() => void)[] = [];

  constructor(budgetChars: number) {
    this.#budgetChars = budgetChars;
  }

  get heldChars(): number {
    return this.#heldChars;
  }

  async acquire(chars: number): Promise<void> {
    while (!this.tryTake(chars)) await new Promise<void>((resolve) => this.#waiters.push(resolve));
  }

  release(chars: number): void {
    this.#heldChars -= chars;
    for (const wake of this.#waiters.splice(0)) wake();
  }

  tryTake(chars: number): boolean {
    if (this.#heldChars > 0 && this.#heldChars + chars > this.#budgetChars) return false;
    this.#heldChars += chars;
    return true;
  }

  whenReleased(): Promise<void> {
    return new Promise<void>((resolve) => this.#waiters.push(resolve));
  }
}

// Local only. Never persist a callback or pass it through a facet RPC.
export type FacetDelivery = {
  name: string;
  configuredAtOffset: number;
  after: number;
  stillOwed?: () => boolean;
};

type SubscriptionDeliveryDeps = {
  stream: Stream;
  evaluateItxExpression: (
    expression: ItxExpression,
  ) => Promise<{ value: unknown; validUntil: number; routedTo: string }>;
  pushEventBatchToFacet: (
    facetHandle: FacetHandle,
    events: StreamEvent[],
    range: ScannedRange,
    cause: Cause,
    delivery: FacetDelivery,
  ) => Promise<unknown>;
  catchUpFacetFromLog: (
    facetHandle: FacetHandle,
    cause: Cause | undefined,
    delivery?: FacetDelivery,
    reportProgress?: true,
  ) => Promise<unknown>;
  reconcileAlarm: (protectAt?: number) => void;
  runAsDelivery: <T>(
    events: StreamEvent[],
    call: () => Promise<T>,
    delivery?: string,
  ) => Promise<T>;
  appendCopy: (path: string, copy: EventCopy) => Promise<void>;
  abortIncarnation: (reason: string) => void;
  metrics: Metrics;
};

export type DeliveryDeadline = { name: string; at: number; attempt: number };

export class SubscriptionDelivery {
  readonly #stream: Stream;
  readonly #evaluateItxExpression: SubscriptionDeliveryDeps["evaluateItxExpression"];
  readonly #pushEventBatchToFacet: SubscriptionDeliveryDeps["pushEventBatchToFacet"];
  readonly #catchUpFacetFromLog: SubscriptionDeliveryDeps["catchUpFacetFromLog"];
  readonly #reconcileAlarm: SubscriptionDeliveryDeps["reconcileAlarm"];
  readonly #runAsDelivery: SubscriptionDeliveryDeps["runAsDelivery"];
  readonly #appendCopy: SubscriptionDeliveryDeps["appendCopy"];
  readonly #abortIncarnation: SubscriptionDeliveryDeps["abortIncarnation"];
  readonly #metrics: Metrics;
  readonly #deliveryRecordByName = new Map<string, SubscriptionDeliveryRecord>();
  // In-memory rows for ephemeral live-callback subscriptions: never persisted to SQLite;
  // restored across DO hibernation from the pager WebSocket's attachment.
  readonly #liveSubscriptions = new Map<string, Subscription>();
  readonly #cursorDeliveryLoops = new Map<string, Promise<void>>();
  #checkBusyAt = 0;
  readonly #deliveryCharsInFlight = new DeliveryCharsBudget(DELIVERY_IN_FLIGHT_BUDGET_CHARS);
  readonly #cursorReadCharsInFlight = new DeliveryCharsBudget(CURSOR_READ_BUDGET_CHARS);

  constructor(deps: SubscriptionDeliveryDeps) {
    this.#stream = deps.stream;
    this.#evaluateItxExpression = deps.evaluateItxExpression;
    this.#pushEventBatchToFacet = deps.pushEventBatchToFacet;
    this.#catchUpFacetFromLog = deps.catchUpFacetFromLog;
    this.#reconcileAlarm = deps.reconcileAlarm;
    this.#runAsDelivery = deps.runAsDelivery;
    this.#appendCopy = deps.appendCopy;
    this.#abortIncarnation = deps.abortIncarnation;
    this.#metrics = deps.metrics;
    for (const [name, cursor] of this.#stream.storage.listSubscriptionCursors())
      this.#deliveryRecordFor(name).cursor = cursor;
    for (const [name, delivery] of this.#stream.storage.listSubscriptionDeliveries())
      this.#deliveryRecordFor(name).deliveries.set(delivery.offset, delivery);
  }

  liveSubscriptions(): ReadonlyMap<string, Subscription> {
    return this.#liveSubscriptions;
  }

  restoreLiveSubscriptions(entries: readonly { name: string; row: Subscription }[]): void {
    const durable = this.#stream.coreReducedState.subscriptions;
    for (const { name, row } of entries)
      if (!Object.hasOwn(durable, name)) this.#liveSubscriptions.set(name, row);
  }

  #subscription(name: string): Subscription | undefined {
    return this.#stream.coreReducedState.subscriptions[name] ?? this.#liveSubscriptions.get(name);
  }

  #allSubscriptionEntries(): [string, Subscription][] {
    const durable = this.#stream.coreReducedState.subscriptions;
    const entries: [string, Subscription][] = Object.entries(durable);
    for (const [name, row] of this.#liveSubscriptions)
      if (!Object.hasOwn(durable, name)) entries.push([name, row]);
    return entries;
  }

  #deliveryRecordFor(name: string): SubscriptionDeliveryRecord {
    let record = this.#deliveryRecordByName.get(name);
    if (!record) {
      record = { deliveryChain: Promise.resolve(), deliveries: new Map() };
      this.#deliveryRecordByName.set(name, record);
    }
    return record;
  }

  // A single recheck for the whole object. Only live owners can defer a
  // deadline. Restored rows keep the original cursor, due time and attempts.
  #cursorDeadline(name: string, record: SubscriptionDeliveryRecord): number | undefined {
    const at = record.cursor?.nextAttemptAtMs;
    return at !== undefined && at < this.#checkBusyAt &&
      (record.cursor?.facetCatchUpOwed ? facetBusy(record) : this.#cursorDeliveryLoops.has(name))
      ? this.#checkBusyAt : at;
  }

  deadlines(): DeliveryDeadline[] {
    const state = this.#stream.coreReducedState;
    const now = Date.now();
    const deadlines: DeliveryDeadline[] = [];
    for (const [name, record] of this.#deliveryRecordByName) {
      const row = state.subscriptions[name];
      if (!row || row.halted) continue;
      const at = this.#cursorDeadline(name, record);
      if (at !== undefined) deadlines.push({ name, at, attempt: record.cursor!.attempt });
      for (const delivery of record.deliveries.values()) {
        const claim = fanOutClaim(record, delivery, now);
        if (claim !== undefined) deadlines.push({ name, at: claim, attempt: delivery.attempt });
      }
    }
    return deadlines.sort((a, b) => a.at - b.at);
  }

  owedCause(dueBy: number): Cause | undefined {
    const state = this.#stream.coreReducedState;
    const now = Date.now();
    let owed: Cause | undefined;
    const owe = (events: StreamEvent[]) => {
      owed = deepestCause([owed, ...events.map((event) => event.source?.cause)]);
    };
    for (const [name, record] of this.#deliveryRecordByName) {
      const row = state.subscriptions[name];
      if (!row || row.halted) continue;
      const cursor = record.cursor;
      if (
        cursor &&
        (this.#cursorDeadline(name, record) ?? 0) <= dueBy &&
        cursor.confirmedOffset < this.#stream.highestDurableOffset()
      )
        try {
          owe(this.#stream.read(cursor.confirmedOffset, 100).events);
        } catch {
        }
      for (const delivery of record.deliveries.values()) {
        const claim = fanOutClaim(record, delivery, now);
        if (claim !== undefined && claim <= dueBy) owe(this.#readFanOutEvent(delivery.offset));
      }
    }
    return owed && { ...owed, at: now };
  }

  onCommit(freshEvents: StreamEvent[], afterOffset: number, throughOffset: number): boolean {
    const state = this.#stream.coreReducedState;
    const rows = state.subscriptions;
    const durable = freshEvents.some((event) => !event.ephemeral);
    let mayHaveClaimed = false;
    for (const event of freshEvents) {
      switch (event.type) {
        case "events.iterate.com/itx/subscription-delivery-resumed": {
          mayHaveClaimed = true;
          const name = (event.payload as { name: string }).name;
          const row = rows[name];
          if (!row || isFanOutRow(state, row)) break;
          void (
            targetOwnsProgress(state, row)
              ? this.#catchUpFacetRow(name, row)
              : this.#deliverFromCursor(name)
          ).catch((error) => this.#reportFacetRowFailure("resume", name, row, error));
          break;
        }
        case "events.iterate.com/itx/subscription-configured": {
          const payload = event.payload as {
            name: string;
            target: unknown;
            ifConfiguredAtOffset?: number;
          };
          const name = payload.name;
          if (event.ephemeral) {
            if (Object.hasOwn(rows, name)) break;
            if (payload.target === null) {
              const existing = this.#liveSubscriptions.get(name);
              if (
                existing &&
                (!("ifConfiguredAtOffset" in payload) ||
                  existing.configuredAtOffset === payload.ifConfiguredAtOffset)
              ) {
                this.#liveSubscriptions.delete(name);
                this.#deliveryRecordByName.delete(name);
              }
            } else {
              const row = subscriptionRowFromEvent(state, event);
              if (row) {
                this.#liveSubscriptions.set(name, row);
                this.#deliveryRecordByName.delete(name);
              }
            }
            break;
          }
          // The core reducer has already applied this batch. If a row remains,
          // an old handle's conditional teardown cannot own its delivery state.
          // Still deliver the event itself to any observers below.
          if (payload.target === null && "ifConfiguredAtOffset" in payload && this.#subscription(name))
            break;
          this.#liveSubscriptions.delete(name);
          mayHaveClaimed = true;
          this.#forgetSubscription(name);
          const row = rows[name];
          if (!row) break;
          if (targetOwnsProgress(state, row))
            this.#deliveryRecordFor(name).deliveryChain = this.#catchUpFacetRow(name, row).catch(
              (error) => {
                if (errorCode(error) === "NO_FACET" && this.#isStillTheRow(name, row)) return;
                this.#reportFacetRowFailure("configured", name, row, error);
              },
            );
          else if (row.afterOffset !== undefined && !isFanOutRow(state, row))
            void this.#deliverFromCursor(name).catch((error) =>
              reportIssue("subscription-delivery.configured", error, this.#issueOf(name)),
            );
          break;
        }
      }
    }
    const pendingPushes: PendingTarget[] = [];
    for (const [name, row] of this.#allSubscriptionEntries()) {
      if (row.halted) continue;
      const record = this.#deliveryRecordFor(name);
      const events = freshEvents.filter((event) => rowTakes(row, event));
      if (targetOwnsProgress(state, row)) {
        if (record.cursor && !record.cursor.facetCatchUpOwed) {
          record.cursor = undefined;
          this.#stream.storage.deleteSubscriptionCursor(name);
        }
        if (record.deliveries.size > 0) {
          record.deliveries.clear();
          this.#stream.storage.deleteSubscriptionDeliveries(name);
        }
        if (events.length === 0) {
          // Only durable commits reserve their offsets across restarts. A facet
          // can checkpoint range.through, so never extend it over a transient tail.
          const pending = record.pendingPush;
          if (
            durable &&
            pending &&
            pending.events.length > pending.start &&
            throughOffset > pending.range.through
          ) {
            pending.range.through = throughOffset;
            record.lastDeliveredThroughOffset = throughOffset;
          } else if (
            record.lastDeliveredThroughOffset === undefined &&
            afterOffset >= row.configuredAtOffset
          ) {
            // Keep the gap before the first skipped commit, even if ephemeral.
            record.lastDeliveredThroughOffset = afterOffset;
          }
          continue;
        }
        const after = record.lastDeliveredThroughOffset ?? afterOffset;
        record.lastDeliveredThroughOffset = throughOffset;
        const range = { after, through: throughOffset };
        // onCommit runs in the append's synchronous storage turn. If the object
        // dies before a callback returns, its rejection handler may never run.
        // A filtered processor might not see the next wake or any other event.
        if (
          row.target.at(-1) === "processEventBatch" &&
          state.subscriptions[name] === row &&
          events.some((e) => !e.ephemeral && e.type !== "events.iterate.com/itx/woken") &&
          !record.cursor?.facetCatchUpOwed
        ) {
          this.#oweFacetCatchUp(name, row, events, range);
          record.guardedPush = record.cursor;
        }
        pendingPushes.push({ pending: this.#ensurePendingPush(name, range), events, next: 0 });
        continue;
      }
      if (row.ordered === false) {
        if (!durable) continue;
        this.#fanOutRowFor(name, row).dangling = false;
        this.#pumpFanOut(name);
        continue;
      }
      if (events.length === 0) {
        const cursor = record.cursor || {
          confirmedOffset: row.afterOffset ?? row.configuredAtOffset,
          attempt: 0,
        };
        if (
          !this.#cursorDeliveryLoops.has(name) &&
          cursor.nextAttemptAtMs === undefined &&
          cursor.confirmedOffset >= afterOffset
        ) {
          this.#adoptCursor(name, { ...cursor, confirmedOffset: throughOffset }, durable);
          continue;
        }
        if (!durable) continue;
      }
      mayHaveClaimed = true;
      void this.#deliverFromCursor(name).catch((error) =>
        reportIssue("subscription-delivery.cursor", error, this.#issueOf(name)),
      );
    }
    if (pendingPushes.length > 0) this.#enqueuePendingEvents(freshEvents, pendingPushes);
    return mayHaveClaimed;
  }

  async #catchUpFacetRow(name: string, row: Subscription, alarmAttempt?: number): Promise<number | undefined> {
    const started = Date.now();
    const { head } = await this.#evaluateItxExpressionTargetHead(name, row);
    using receiver = receiverOf(head);
    if (!this.#isStillTheRow(name, row)) return;
    if (!(head instanceof FacetHandle)) return;
    const owed = this.cursor(name);
    const called = Date.now();
    let failure = 0;
    try {
      const result = await this.#catchUpFacetFromLog(
        head,
        this.#causeAt(row.configuredAtOffset),
        alarmAttempt === 1 && owed?.facetCatchUpOwed && owed.attempt === 1 &&
          owed.facetProgressThrough === undefined
          ? {
              name,
              configuredAtOffset: row.configuredAtOffset,
              after: owed.confirmedOffset,
              stillOwed: () => this.cursor(name) === owed && this.#isStillTheRow(name, row),
            }
          : undefined,
        alarmAttempt === undefined ? undefined : true,
      );
      if (alarmAttempt !== undefined && result && typeof result === "object" && "moreThrough" in result) {
        const mark = result.moreThrough;
        if (
          typeof mark !== "number" || !Number.isSafeInteger(mark) ||
          mark <= (owed?.facetProgressThrough ?? 0) || mark > this.#stream.highestDurableOffset()
        ) throw new Error("facet catch-up returned a checkpoint outside its remaining log");
        return mark;
      }
    } catch (error) {
      failure = deliveryFailure(error);
      if (deterministicFailure(error)) {
        this.#haltRow(name, row.configuredAtOffset, row.configuredAtOffset, 1, error);
        return;
      }
      const code = errorCode(error);
      if (alarmAttempt === undefined && (code === "FACET_ABORTED" || code === "FACET_RESTARTED"))
        return this.#catchUpFacetRow(name, row);
      throw error;
    } finally {
      const end = Date.now();
      if (failure || owed?.facetCatchUpOwed || end - started >= SLOW_FACET_DELIVERY_MS)
        this.#metrics(
          "subscription.facet_catch_up_ms",
          [
            end - started,
            started,
            called - started,
            end - called,
            failure,
            row.configuredAtOffset,
            owed?.confirmedOffset ?? -1,
            owed?.attempt ?? -1,
          ],
          name,
        );
    }
  }

  pushWakeAtHead(): void {
    const state = this.#stream.coreReducedState;
    const head = this.#stream.highestDurableOffset();
    const wake = { type: "events.iterate.com/itx/woken" } as StreamEvent;
    for (const [name, row] of this.#allSubscriptionEntries()) {
      if (row.halted || !targetOwnsProgress(state, row) || !rowTakes(row, wake)) continue;
      const record = this.#deliveryRecordFor(name);
      const through = Math.max(record.lastDeliveredThroughOffset ?? head, head);
      record.lastDeliveredThroughOffset = through;
      this.#ensurePendingPush(name, { after: through, through });
    }
  }

  #ensurePendingPush(name: string, range: ScannedRange): PendingPush {
    const record = this.#deliveryRecordFor(name);
    const pending = record.pendingPush;
    if (pending) {
      pending.range.through = range.through;
      return pending;
    }
    // A coalesced batch measures the first enqueue, including an empty wake.
    const queuedAt = Date.now();
    const owed = record.cursor;
    // On restart the alarm can itself commit a wake before claiming the
    // outstanding read. Running both makes the push fill the entire gap
    // ahead of the bounded alarm page. Remember who owned it at enqueue:
    // claiming the alarm moves its deadline forward.
    const due = owed?.facetCatchUpOwed && owed !== record.guardedPush &&
      owed.attempt < DELIVERY_MAX_ATTEMPTS && (owed.nextAttemptAtMs ?? 0) <= queuedAt;
    const created: PendingPush = {
      queuedAt,
      events: [],
      eventChars: [],
      start: 0,
      order: 0,
      range,
      chars: 0,
      droppedEvents: 0,
    };
    record.pendingPush = created;
    record.deliveryChain = record.deliveryChain
      .then(async () => {
        const current = this.#deliveryRecordByName.get(name);
        if (current !== record) return;
        const push = current.pendingPush;
        current.pendingPush = undefined;
        const row = this.#subscription(name);
        if (!push || !row || row.halted) return;
        if (push.start > 0) {
          push.events = push.events.slice(push.start);
          push.start = 0;
        }
        push.eventChars.length = 0;
        const events = push.events as StreamEvent[];
        // An alarm reads durable wakes from the log. Never defer a real
        // input coalesced with the wake, an ephemeral, or a dropped batch.
        if (
          due && current.cursor?.facetCatchUpOwed && push.droppedEvents === 0 &&
          row.target.at(-1) === "processEventBatch" &&
          events.every((event) => !event.ephemeral && isWake(event))
        ) {
          this.#metrics("subscription.wake_deferred", [
            push.range.through, owed.confirmedOffset, owed.facetProgressThrough ?? -1, owed.attempt,
          ], name);
          return;
        }
        if (push.droppedEvents > 0)
          console.warn({
            event: "delivery.pending-push.dropped",
            namespace: "subscription-delivery",
            message:
              "a subscriber did not keep up: the oldest pending events were dropped (a facet heals durables from the log; the span's ephemerals are lost)",
            name,
            droppedEvents: push.droppedEvents,
            healFromOffset: push.range.after,
          });
        current.pushing = true;
        try {
          await this.#pushEventBatch(name, row, events, push);
        } finally {
          current.pushing = false;
          if (current.cursor?.facetCatchUpOwed && !current.pendingPush &&
            this.#checkBusyAt > (current.cursor.nextAttemptAtMs ?? 0) &&
            this.#deliveryRecordByName.get(name) === current)
            this.#reconcileAlarm();
        }
      })
      .catch(() => undefined);
    return created;
  }

  // Append incoming events in source order so budget trims stay independent of commit grouping.
  #enqueuePendingEvents(freshEvents: StreamEvent[], targets: PendingTarget[]): void {
    const pendingList: PendingPush[] = [];
    let totalChars = 0;
    for (const { pendingPush } of this.#deliveryRecordByName.values()) {
      if (!pendingPush) continue;
      pendingPush.order = pendingList.length;
      pendingList.push(pendingPush);
      totalChars += pendingPush.chars;
    }
    // Upper bound on eligible queue chars (-1 until first overflow, 0 when none are eligible).
    let maxBound = -1;
    let firstAtMax = 0;
    for (const event of freshEvents) {
      let chars: number | undefined;
      for (const target of targets) {
        if (target.events[target.next] !== event) continue;
        target.next++;
        chars ??= JSON.stringify(event).length;
        const { pending } = target;
        pending.events.push(event);
        pending.eventChars.push(chars);
        pending.chars += chars;
        totalChars += chars;
        if (maxBound >= 0 && canDropPending(pending)) {
          if (pending.chars > maxBound) {
            maxBound = pending.chars;
            firstAtMax = pending.order;
          } else if (pending.chars === maxBound && pending.order < firstAtMax) {
            firstAtMax = pending.order;
          }
        }
        while (totalChars > PENDING_PUSHES_TOTAL_BUDGET_CHARS && maxBound !== 0) {
          const victimIndex = findLargestPendingIndex(pendingList, maxBound, firstAtMax);
          if (victimIndex < 0) {
            maxBound = 0;
            break;
          }
          const victim = pendingList[victimIndex]!;
          maxBound = victim.chars;
          this.#dropOldestPendingEvents(
            victim,
            victim.chars - (totalChars - PENDING_PUSHES_TOTAL_BUDGET_CHARS),
          );
          totalChars -= maxBound - victim.chars;
          firstAtMax = victimIndex + 1;
        }
      }
    }
  }

  #dropOldestPendingEvents(pending: PendingPush, keepUnderChars: number): void {
    const { events, eventChars } = pending;
    const lastIndex = events.length - 1;
    while (pending.chars > keepUnderChars && pending.start < lastIndex) {
      const index = pending.start++;
      const event = events[index]!;
      events[index] = undefined;
      pending.chars -= eventChars[index]!;
      pending.range.after = event.offset;
      pending.droppedEvents++;
    }
    if (pending.start > 0 && pending.start * 2 >= events.length) {
      pending.events = events.slice(pending.start);
      pending.eventChars = eventChars.slice(pending.start);
      pending.start = 0;
    }
  }

  // Start work and protect its next wake synchronously. A caller can observe
  // completion without keeping the one alarm occupied until each RPC returns.
  deliverEveryCursorSubscription(): Promise<void> {
    const state = this.#stream.coreReducedState;
    const now = Date.now();
    const cursorRows = Object.entries(state.subscriptions).filter(
      ([, row]) => !targetOwnsProgress(state, row),
    );
    const rows = cursorRows.filter(([, row]) => !row.halted);
    const facetCatchUps = Object.entries(state.subscriptions)
      .filter(
        ([name, row]) =>
          !row.halted && targetOwnsProgress(state, row) && this.cursor(name)?.facetCatchUpOwed,
      )
      .map(([name, row]) => {
        const record = this.#deliveryRecordFor(name);
        const owed = record.cursor!;
        const due = this.#cursorDeadline(name, record) ?? 0;
        if (due > now) return;
        // A push can take its full watchdog. Joining its chain here also
        // holds every unrelated alarm on this object. Revisit the row while
        // the push is live. A new incarnation has only the original cursor.
        const busy = facetBusy(record);
        if (this.#checkBusyAt <= now) this.#checkBusyAt = now + durableLadderDelayMs(1);
        if (busy) {
          this.#metrics("subscription.push_busy_ms", [
            now - due, this.#checkBusyAt - now, row.configuredAtOffset,
            owed.confirmedOffset, owed.attempt,
          ], name);
          return;
        }
        record.recovering = true;
        record.deliveryChain = record.deliveryChain
          .then(() => this.#catchUpOwedFacetRow(name, row))
          .catch((error) => reportIssue("subscription-delivery.catch-up", error, this.#issueOf(name)))
          .finally(() => {
            record.recovering = false;
            if (this.#deliveryRecordByName.get(name) === record) this.#reconcileAlarm();
          });
        return record.deliveryChain;
      });
    for (const [name, row] of rows)
      if (isFanOutRow(state, row)) {
        this.#fanOutRowFor(name, row).dangling = false;
        this.#pumpFanOut(name);
      }
    const started = Promise.all([
      ...facetCatchUps,
      ...rows.map(([name, row]) => {
        if (isFanOutRow(state, row))
          return Promise.all([...(this.#deliveryRecordByName.get(name)?.fanOut?.outcomes ?? [])]);
        if (this.#cursorDeliveryLoops.has(name)) {
          const at = this.cursor(name)?.nextAttemptAtMs;
          if (at !== undefined && at <= now && this.#checkBusyAt <= now)
            this.#checkBusyAt = now + durableLadderDelayMs(1);
          return;
        }
        return this.#deliverFromCursor(name).catch((error) =>
          reportIssue("subscription-delivery.cursor", error, this.#issueOf(name)),
        );
      }),
    ]);
    const next = this.deadlines()[0];
    if (next) this.#reconcileAlarm(next.at);
    return started.then(() => this.#measureBacklog(cursorRows));
  }

  #measureBacklog(cursorRows: [string, Subscription][]): void {
    const head = this.#stream.highestDurableOffset();
    for (const [name] of cursorRows) {
      const record = this.#deliveryRecordByName.get(name);
      const watermark = record?.fanOut?.admittedThroughOffset ?? record?.cursor?.confirmedOffset;
      if (!record || watermark === undefined) continue;
      const backlog = Math.max(0, head - watermark) + record.deliveries.size;
      this.#metrics("subscription.backlog", backlog, name);
    }
  }

  deliveriesQueuedFor(facetName: string): Promise<unknown> {
    return Promise.all(
      rowsPushingFacet(this.#stream.coreReducedState, facetName).map(
        (name) => this.#deliveryRecordByName.get(name)?.deliveryChain,
      ),
    );
  }

  cursor(name: string): SubscriptionCursor | undefined {
    return this.#deliveryRecordByName.get(name)?.cursor;
  }

  readersOf(types: readonly string[]): {
    readers: { name: string; readThroughOffset: number }[];
    unknown: string[];
  } {
    const state = this.#stream.coreReducedState;
    const readers: { name: string; readThroughOffset: number }[] = [];
    const unknown: string[] = [];
    for (const [name, row] of Object.entries(state.subscriptions)) {
      const taken = types.filter((type) => rowTakes(row, { type } as StreamEvent));
      if (taken.every((type) => row.copy && type.startsWith("events.iterate.com/itx/"))) continue;
      const record = this.#deliveryRecordByName.get(name);
      if (targetOwnsProgress(state, row)) {
        if (record?.cursor?.facetCatchUpOwed)
          readers.push({ name, readThroughOffset: record.cursor.confirmedOffset });
        else if (!targetIsLentCallback(state, row)) unknown.push(name);
        continue;
      }
      let readThroughOffset =
        record?.fanOut?.admittedThroughOffset ??
        record?.cursor?.confirmedOffset ??
        row.afterOffset ??
        row.configuredAtOffset;
      if (row.resumed && row.resumed.atOffset !== record?.cursor?.resumeAppliedAtOffset)
        readThroughOffset = Math.min(readThroughOffset, row.resumed.afterOffset ?? Infinity);
      for (const offset of record?.deliveries.keys() ?? [])
        readThroughOffset = Math.min(readThroughOffset, offset - 1);
      readers.push({ name, readThroughOffset });
    }
    return { readers, unknown };
  }

  forgetEverySubscription(): void {
    this.#stream.storage.deleteEverySubscriptionRow();
    this.#deliveryRecordByName.clear();
    this.#liveSubscriptions.clear();
    this.#reconcileAlarm();
  }

  async liveCallbacks() {
    const state = this.#stream.coreReducedState;
    const calls = await Promise.all(
      this.#allSubscriptionEntries().map(async ([name, row]) => {
        if (!targetIsLentCallback(state, row)) return undefined;
        try {
          const { head, call } = await this.#evaluateTargetHeadForRow(name, row);
          using receiver = receiverOf(head);
          if (!(head instanceof RpcStubHandle)) return undefined;
          return { call, takes: (event: StreamEvent) => !row.filter && rowTakes(row, event) };
        } catch {
          return undefined;
        }
      }),
    );
    return calls.filter((callback) => !!callback);
  }

  #forgetSubscription(name: string): void {
    this.#stream.storage.deleteSubscriptionCursor(name);
    this.#stream.storage.deleteSubscriptionDeliveries(name);
    this.#deliveryRecordByName.delete(name);
    this.#reconcileAlarm();
  }

  #adoptCursor(name: string, cursor: SubscriptionCursor, persist: boolean | "soon"): void {
    this.#deliveryRecordFor(name).cursor = cursor;
    if (!persist) return;
    const stored = {
      ...cursor,
      confirmedOffset: Math.min(cursor.confirmedOffset, this.#stream.highestDurableOffset()),
    };
    if (persist === "soon") this.#stream.storage.writeSubscriptionCursorSoon(name, stored);
    else this.#stream.storage.writeSubscriptionCursor(name, stored);
  }

  async #pushEventBatch(
    name: string,
    row: Subscription,
    events: StreamEvent[],
    push: PendingPush,
  ): Promise<void> {
    const { range, queuedAt, droppedEvents, chars } = push;
    const started = Date.now();
    try {
      if (!this.#isStillTheRow(name, row)) return;
      const { head, call } = await this.#evaluateTargetHeadForRow(name, row);
      using receiver = receiverOf(head);
      if (!this.#isStillTheRow(name, row)) return;
      if (head instanceof RpcStubHandle) {
        if (!this.#deliveryCharsInFlight.tryTake(chars)) {
          console.warn({
            event: "delivery.push.dropped",
            namespace: "subscription-delivery",
            message:
              "push delivery dropped: the context's in-flight budget is full (the subscriber heals by read)",
            name,
            healFromOffset: range.after,
            inFlightChars: this.#deliveryCharsInFlight.heldChars,
          });
          return;
        }
        void call(events, range)
          .catch((error) => {
            if (errorCode(error) !== "RPC_STUB_OFFLINE")
              console.warn({
                event: "delivery.push.dropped",
                namespace: "subscription-delivery",
                message: "push delivery dropped",
                name,
                error: String(error),
                errorStack: error instanceof Error ? error.stack : undefined,
              });
          })
          .finally(() => this.#deliveryCharsInFlight.release(chars));
        return;
      }
      try {
        const ready = Date.now();
        await this.#deliveryCharsInFlight.acquire(chars);
        const called = Date.now();
        const record = this.#deliveryRecordFor(name);
        const owed = record.cursor === record.guardedPush ? undefined : record.cursor;
        let failure = 0;
        try {
          await call(events, range).catch((error: unknown) => {
            failure = deliveryFailure(error);
            this.#settleLoopLimit(error);
          });
        } finally {
          this.#deliveryCharsInFlight.release(chars);
          const end = Date.now();
          // All four intervals are on the source object. The target owns
          // progress, so this range is offered work, never a receipt.
          if (
            failure ||
            droppedEvents ||
            owed?.facetCatchUpOwed ||
            end - queuedAt >= SLOW_FACET_DELIVERY_MS
          )
            this.#metrics(
              "subscription.facet_push_ms",
              [
                end - queuedAt,
                queuedAt,
                started - queuedAt,
                ready - started,
                called - ready,
                end - called,
                failure,
                range.after,
                range.through,
                events.length,
                droppedEvents,
                chars,
                row.configuredAtOffset,
                owed?.confirmedOffset ?? -1,
                owed?.attempt ?? -1,
              ],
              name,
            );
        }
        this.#settleFacetCatchUp(name, row);
      } catch (error) {
        if (deterministicFailure(error)) {
          this.#haltRow(name, row.configuredAtOffset, range.after, 1, error);
          return;
        }
        const code = errorCode(error);
        if (code === "TIMEOUT" || code === "FACET_ABORTED" || code === "FACET_RESTARTED")
          this.#catchUpAfterPushTimeout(name, row);
        throw error;
      }
    } catch (error) {
      const code = errorCode(error);
      if (!this.#isStillTheRow(name, row)) return;
      const record = this.#deliveryRecordFor(name);
      if (code === "NO_ITX_EXPRESSION_MATCH" || code === "NO_FACET") {
        if (record.guardedPush === record.cursor) this.#settleFacetCatchUp(name, row);
        return;
      }
      record.guardedPush = undefined;
      this.#oweFacetCatchUp(name, row, events, range);
      if (code === "FACET_ABORTED") return;
      if (code === "FACET_RESTARTED") {
        console.log({
          event: "delivery.facet-restarted-in-flight",
          namespace: "subscription-delivery",
          failureSite: "subscription-delivery.deliver",
          name,
          code,
        });
        return;
      }
      this.#reportFacetRowFailure("deliver", name, row, error);
    }
  }

  #oweFacetCatchUp(
    name: string,
    row: Subscription,
    events: StreamEvent[],
    range: ScannedRange,
  ): void {
    const state = this.#stream.coreReducedState;
    if (
      events.every((event) => event.ephemeral) ||
      !this.#isStillTheRow(name, row) ||
      targetIsLentCallback(state, row) ||
      state.subscriptions[name]?.halted ||
      this.#stream.versionEnded() ||
      this.cursor(name)?.facetCatchUpOwed
    )
      return;
    const nextAttemptAtMs = Date.now() + durableLadderDelayMs(1);
    this.#adoptCursor(
      name,
      {
        confirmedOffset: range.after,
        attempt: 0,
        nextAttemptAtMs,
        facetCatchUpOwed: true,
      },
      true,
    );
    this.#reconcileAlarm(nextAttemptAtMs);
  }

  #settleFacetCatchUp(name: string, row: Subscription): void {
    const record = this.#deliveryRecordByName.get(name);
    if (!record?.cursor?.facetCatchUpOwed || !this.#isStillTheRow(name, row)) return;
    // The outstanding alarm covers all matching commits through the latest
    // push. An earlier push or catch-up must not acknowledge a queued batch.
    if (record.pendingPush?.events.some((event) => !!event && !event.ephemeral)) return;
    record.guardedPush = undefined;
    record.cursor = undefined;
    this.#stream.storage.deleteSubscriptionCursor(name);
    this.#reconcileAlarm();
  }

  async #catchUpOwedFacetRow(name: string, row: Subscription): Promise<void> {
    const owed = this.cursor(name);
    if (!owed?.facetCatchUpOwed || !this.#isStillTheRow(name, row)) return;
    if (Date.now() < (owed.nextAttemptAtMs ?? 0)) return;
    const giveUp = (attempts: number, error: unknown) => {
      this.#settleFacetCatchUp(name, row);
      reportIssue("subscription-delivery.catch-up-given-up", error, {
        ...this.#issueOf(name),
        attempts,
        afterOffset: owed.confirmedOffset,
      });
    };
    if (owed.attempt >= DELIVERY_MAX_ATTEMPTS)
      return giveUp(
        owed.attempt,
        new Error(
          `${owed.attempt} catch-ups of this facet ended with the context (it died mid-call)`,
        ),
      );
    const attempt = owed.attempt + 1;
    const claim = { ...owed, attempt, nextAttemptAtMs: Date.now() + durableLadderDelayMs(attempt + 1) };
    this.#adoptCursor(name, claim, true);
    const current = () => this.cursor(name) === claim && this.#isStillTheRow(name, row);
    let through: number | undefined;
    try {
      through = await this.#catchUpFacetRow(name, row, attempt);
    } catch (error) {
      if (!current()) return;
      if (deterministicFailure(error) || attempt >= DELIVERY_MAX_ATTEMPTS)
        return giveUp(attempt, error);
      this.#metrics("subscription.retries", 1, name);
      this.#reportFacetRowFailure("catch-up", name, row, error);
      return;
    }
    if (!current()) return;
    if (through !== undefined) {
      // A page is progress, not a receipt. Keep the original debt across restarts.
      // Only consecutive failures count against the retry limit. Yield between pages.
      const nextAttemptAtMs = Date.now() + durableLadderDelayMs(1);
      this.#adoptCursor(name, { ...owed, attempt: 0, nextAttemptAtMs, facetProgressThrough: through }, true);
      this.#metrics("subscription.facet_progress", [
        through, this.#stream.highestDurableOffset(), owed.facetProgressThrough ?? -1, attempt,
      ], name);
      this.#reconcileAlarm();
      return;
    }
    this.#settleFacetCatchUp(name, row);
    if (this.cursor(name)?.facetCatchUpOwed || this.#stream.coreReducedState.subscriptions[name]!.halted)
      return;
    console.log({
      event: "delivery.facet-caught-up",
      namespace: "subscription-delivery",
      message: "a facet read from the log what a failed push did not deliver",
      name,
      afterOffset: owed.confirmedOffset,
      attempt,
    });
  }

  #reportFacetRowFailure(
    action: "resume" | "configured" | "deliver" | "catch-up" | "catch-up-after-timeout",
    name: string,
    row: Subscription,
    error: unknown,
  ): void {
    if (this.#stream.versionEnded()) return;
    const failureSite = `subscription-delivery.${action}`;
    if (errorCode(error) === "NO_FACET" && !this.#isStillTheRow(name, row)) {
      console.log({
        event: "delivery.facet-removed-in-flight",
        namespace: "subscription-delivery",
        failureSite,
        name,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const kind = failureKind(error);
    if (isPlatformFailureKind(kind)) {
      logPlatformFailure("subscription-delivery", action, kind, {
        name,
        path: this.#stream.path,
        message: String(error),
      });
      return;
    }
    reportIssue(failureSite, error, this.#issueOf(name));
  }

  #issueOf(name: string) {
    return { name, path: this.#stream.path };
  }

  #isStillTheRow(name: string, row: Subscription): boolean {
    const durable = this.#stream.coreReducedState.subscriptions[name];
    if (durable) return durable.configuredAtOffset === row.configuredAtOffset;
    return this.#liveSubscriptions.get(name) === row;
  }

  #catchUpAfterPushTimeout(name: string, row: Subscription): void {
    const record = this.#deliveryRecordFor(name);
    record.deliveryChain = record.deliveryChain.then(() =>
      this.#catchUpFacetRow(name, row).then(
        () => this.#settleFacetCatchUp(name, row),
        (error) => this.#reportFacetRowFailure("catch-up-after-timeout", name, row, error),
      ),
    );
  }

  #haltRow(
    name: string,
    configuredAtOffset: number,
    afterOffset: number,
    attempts: number,
    error: unknown,
  ): void {
    const current = this.#stream.coreReducedState.subscriptions[name];
    if (current?.configuredAtOffset !== configuredAtOffset || current.halted) return;
    this.#stream.append({
      type: "events.iterate.com/itx/subscription-delivery-halted",
      payload: {
        name,
        afterOffset,
        attempts,
        error: errorMessage(error),
      },
      source: { cause: this.#causeAt(afterOffset + 1) },
    });
    this.#metrics("subscription.halts", 1, name);
  }

  #causeAt(offset: number): Cause | undefined {
    return this.#readFanOutEvent(offset)[0]?.source?.cause;
  }

  #haltCursorRow(
    name: string,
    row: Subscription,
    cursor: SubscriptionCursor,
    attempts: number,
    error: unknown,
  ): void {
    if (!this.#isStillTheRow(name, row)) return;
    const { nextAttemptAtMs: _spent, ...settled } = cursor;
    this.#adoptCursor(name, { ...settled, attempt: 0 }, true);
    this.#haltRow(name, row.configuredAtOffset, cursor.confirmedOffset, attempts, error);
  }

  async #evaluateTargetHeadForRow(name: string, row: Subscription): Promise<EvaluatedTargetHead> {
    const rewriteRulesRef = this.#stream.coreReducedState.itxExpressionRewriteRules;
    const cached = this.#deliveryRecordByName.get(name)?.evaluatedTargetHead;
    if (
      cached &&
      cached.configuredAtOffset === row.configuredAtOffset &&
      cached.rewriteRulesRef === rewriteRulesRef &&
      Date.now() < cached.validUntil
    )
      return cached;
    const evaluated = await this.#evaluateItxExpressionTargetHead(name, row);
    if (!this.#isStillTheRow(name, row)) return evaluated;
    if (!holdsRpcSession(evaluated.head))
      this.#deliveryRecordFor(name).evaluatedTargetHead = {
        configuredAtOffset: row.configuredAtOffset,
        rewriteRulesRef,
        ...evaluated,
      };
    if (isFanOutRow(this.#stream.coreReducedState, row)) {
      const record = this.#deliveryRecordFor(name);
      const route = routeDigestOf(evaluated.routedTo);
      const lastRoute = record.cursor?.route;
      if (lastRoute !== route) {
        const fanOut = this.#fanOutRowFor(name, row);
        this.#adoptCursor(name, { ...this.#fanOutCursor(name, fanOut), route }, true);
        if (lastRoute) this.#retryPendingNow(name, row);
      }
    }
    return evaluated;
  }

  async #evaluateItxExpressionTargetHead(
    name: string,
    { target, copy, configuredAtOffset }: Subscription,
  ): Promise<EvaluatedTargetHead> {
    const last = target.at(-1);
    const method = typeof last === "string" && target.length > 2 ? last : undefined;
    const {
      value: head,
      validUntil,
      routedTo,
    } = await this.#evaluateItxExpression(method ? target.slice(0, -1) : target);
    // A Workers-RPC or capnweb result pins the callee's export table until disposed; a live client's push
    // runs on every commit, so leaving each result to GC would leak a slot per batch.
    const invoke = async (args: unknown[]): Promise<void> => {
      const walked = method
        ? (await walkSteps({ value: head, receiver: undefined }, [[method, ...args]])).value
        : await callOn(head, undefined, args);
      const result = await awaitAnswerReleasedIfRejected(walked);
      releaseRpcSessions([result]);
    };
    const call = async (events: StreamEvent[], range: ScannedRange): Promise<void> => {
      if (head instanceof FacetHandle && method === "processEventBatch") {
        await this.#pushEventBatchToFacet(head, events, range, causeOfDelivery(events), {
          name,
          configuredAtOffset,
          after: range.after,
        });
        return;
      }
      await invoke([events, range]);
    };
    return {
      head,
      validUntil,
      routedTo,
      call,
      deliverEvent: async (event) => {
        const key = `${name}:${event.path}@${event.offset}`;
        if (copy) {
          if (event.type.startsWith("events.iterate.com/itx/"))
            throw codedError("PERMANENT_FAILURE", `${event.type} is never copied`);
          const evaluated = evaluatePayload(copy.payload || "{}", event);
          if ("error" in evaluated) throw evaluated.error;
          const { version, versionStartedAtOffset } = this.#stream.coreReducedState;
          const toSend: EventCopy = {
            type: copy.type || event.type,
            payload: evaluated.payload,
            metadata: event.metadata,
            copiedFrom: {
              path: event.path,
              offset: event.offset,
              createdAt: event.createdAt,
              type: event.type,
              subscription: name,
              ...(version &&
                version > 1 &&
                event.offset >= (versionStartedAtOffset ?? 0) && { version }),
            },
          };
          await this.#runAsDelivery([event], () => this.#appendCopy(copy.path, toSend), key);
          return;
        }
        await this.#runAsDelivery([event], () => invoke([event]), key);
      },
    };
  }

  #deliverFromCursor(name: string): Promise<void> {
    const running = this.#cursorDeliveryLoops.get(name);
    if (running) return running;
    let resolveLoop: (() => void) | undefined;
    let rejectLoop: ((error: unknown) => void) | undefined;
    const loop = new Promise<void>((resolve, reject) => {
      resolveLoop = resolve;
      rejectLoop = reject;
    });
    this.#cursorDeliveryLoops.set(name, loop);
    this.#drainCursor(name).then(resolveLoop, rejectLoop);
    return loop;
  }

  async #drainCursor(name: string): Promise<void> {
    let claimArmsTheAlarm = false;
    try {
      for (;;) {
        const row = this.#stream.coreReducedState.subscriptions[name];
        if (!row) return this.#forgetSubscription(name);
        if (row.ordered === false || targetOwnsProgress(this.#stream.coreReducedState, row)) return;
        let cursor = this.cursor(name);
        if (!cursor) {
          cursor = { confirmedOffset: row.afterOffset ?? row.configuredAtOffset, attempt: 0 };
          this.#adoptCursor(name, cursor, false);
        }
        if (row.resumed && row.resumed.atOffset !== cursor.resumeAppliedAtOffset) {
          cursor = {
            confirmedOffset: Math.min(
              row.resumed.afterOffset ?? cursor.confirmedOffset,
              this.#stream.highestDurableOffset(),
            ),
            attempt: 0,
            resumeAppliedAtOffset: row.resumed.atOffset,
          };
          this.#adoptCursor(name, cursor, true);
        }
        if (row.halted) return;
        if (cursor.nextAttemptAtMs !== undefined && Date.now() < cursor.nextAttemptAtMs) return;
        const cursorBeforeAttempt = cursor;
        const behindTheDurableMark = cursor.confirmedOffset < this.#stream.highestDurableOffset();
        if (behindTheDurableMark) {
          const attempt = cursor.attempt + 1;
          if (attempt > this.#ladder(row).maxAttempts) {
            this.#haltCursorRow(
              name,
              row,
              cursor,
              cursor.attempt,
              new Error(
                `${cursor.attempt} deliveries of this batch ended without an ack or a failure (the context died mid-call)`,
              ),
            );
            return;
          }
          cursor = {
            ...cursor,
            attempt,
            nextAttemptAtMs: Date.now() + CURSOR_DELIVERY_CALL_WATCHDOG_MS,
          };
          this.#adoptCursor(name, cursor, true);
          if (claimArmsTheAlarm) {
            claimArmsTheAlarm = false;
            this.#reconcileAlarm();
          }
        }
        let inFlightRoomHeld = 0;
        try {
          const ringChars = Math.max(
            RECENT_EPHEMERALS_BUDGET_CHARS,
            this.#stream.recentEphemeralsChars(),
          );
          const reserveChars = behindTheDurableMark
            ? CURSOR_READ_PAGE_CHARS + ringChars
            : ringChars;
          await this.#cursorReadCharsInFlight.acquire(reserveChars);
          inFlightRoomHeld = reserveChars;
          const behindNow = cursor.confirmedOffset < this.#stream.highestDurableOffset();
          if (
            !behindTheDurableMark &&
            (behindNow || this.#stream.recentEphemeralsChars() > ringChars)
          ) {
            claimArmsTheAlarm = behindNow;
            continue;
          }
          let page: StreamPage;
          try {
            page = this.#stream.read(cursor.confirmedOffset, 100, { includeEphemeral: true });
          } catch (error) {
            this.#haltCursorRow(name, row, cursor, cursorBeforeAttempt.attempt + 1, error);
            return;
          }
          const owedAfterOffset = Math.max(cursor.confirmedOffset, row.configuredAtOffset);
          const lostThroughOffset = Math.max(
            0,
            ...(row.consumes || []).map(
              (type) => this.#stream.evictedEphemeralThroughOffset(type) ?? 0,
            ),
          );
          if (lostThroughOffset > owedAfterOffset)
            console.warn({
              event: "delivery.cursor.ephemerals-evicted",
              namespace: "subscription-delivery",
              message:
                "a cursor subscriber did not keep up: the ring let go of ephemerals it had not read",
              name,
              owedAfterOffset,
              lostThroughOffset,
            });
          const through = Math.max(page.scannedThroughOffset, page.events.at(-1)?.offset ?? 0);
          if (through <= cursor.confirmedOffset) {
            if (cursor.nextAttemptAtMs !== undefined) {
              const { nextAttemptAtMs: _spent, ...settled } = cursor;
              this.#adoptCursor(name, { ...settled, attempt: 0 }, true);
            }
            return;
          }
          const events = page.events.filter((event) => rowTakes(row, event));
          const range: ScannedRange = { after: cursor.confirmedOffset, through };
          const persist =
            page.scannedThroughOffset > cursor.confirmedOffset ||
            cursor.nextAttemptAtMs !== undefined;
          const batchChars = serializedChars(events);
          if (batchChars < inFlightRoomHeld) {
            this.#cursorReadCharsInFlight.release(inFlightRoomHeld - batchChars);
            inFlightRoomHeld = batchChars;
          }
          if (!this.#isStillTheRow(name, row)) continue;
          if (events.length === 0) {
            const { nextAttemptAtMs: _spent, ...settled } = cursor;
            this.#adoptCursor(
              name,
              { ...settled, attempt: cursorBeforeAttempt.attempt, confirmedOffset: through },
              persist,
            );
            continue;
          }
          const attemptStartedAt = Date.now();
          try {
            const { head, call } = await this.#evaluateTargetHeadForRow(name, row);
            // The watchdog can expire before the actual call settles.
            const deliver = async () => {
              using receiver = receiverOf(head);
              if (!this.#isStillTheRow(name, row) || !this.cursor(name)) return;
              await this.#runAsDelivery(events, () => call(events, range)).catch((error: unknown) =>
                this.#settleLoopLimit(error),
              );
            };
            await withTimeout(
              deliver(),
              CURSOR_DELIVERY_CALL_WATCHDOG_MS,
              `subscription "${name}"`,
            );
            if (!this.#isStillTheRow(name, row) || !this.cursor(name)) continue;
            this.#adoptCursor(
              name,
              {
                confirmedOffset: through,
                attempt: 0,
                resumeAppliedAtOffset: cursor.resumeAppliedAtOffset,
              },
              persist,
            );
            const live = events.filter((event) => event.offset > row.configuredAtOffset);
            if (live.length > 0) {
              this.#metrics(
                "subscription.lag_ms",
                Date.now() - Date.parse(live[0]!.createdAt),
                name,
              );
              this.#metrics("subscription.delivered", live.length, name);
            }
          } catch (error) {
            if (!this.#isStillTheRow(name, row) || !this.cursor(name)) continue;
            if (errorCode(error) === "NO_ITX_EXPRESSION_MATCH") {
              const { nextAttemptAtMs: _spent, ...settled } = cursorBeforeAttempt;
              const { readAt, validUntil } = refusalMarks(error);
              const staleUntil = readAt < attemptStartedAt ? validUntil : undefined;
              this.#adoptCursor(
                name,
                staleUntil === undefined ? settled : { ...settled, nextAttemptAtMs: staleUntil },
                true,
              );
              return;
            }
            const latest = this.#stream.coreReducedState.subscriptions[name];
            if (latest?.resumed && latest.resumed.atOffset !== cursor.resumeAppliedAtOffset)
              continue;
            const attempt = cursorBeforeAttempt.attempt + 1;
            const ladder = this.#ladder(row);
            if (deterministicFailure(error) || attempt >= ladder.maxAttempts) {
              this.#haltCursorRow(name, row, cursor, attempt, error);
              return;
            }
            const nextAttemptAtMs = Date.now() + ladder.delayMs(attempt);
            this.#adoptCursor(name, { ...cursor, attempt, nextAttemptAtMs }, true);
            this.#metrics("subscription.retries", 1, name);
            return;
          }
        } finally {
          if (inFlightRoomHeld > 0) this.#cursorReadCharsInFlight.release(inFlightRoomHeld);
        }
      }
    } finally {
      this.#cursorDeliveryLoops.delete(name);
      this.#reconcileAlarm();
    }
  }

  #fanOutRowFor(name: string, row: Subscription): FanOutRow {
    const record = this.#deliveryRecordFor(name);
    if (record.fanOut?.configuredAtOffset === row.configuredAtOffset) return record.fanOut;
    const { cursor } = record;
    record.fanOut = {
      configuredAtOffset: row.configuredAtOffset,
      admittedThroughOffset: cursor?.confirmedOffset ?? row.afterOffset ?? row.configuredAtOffset,
      slots: new Set(),
      overdue: new Set(),
      outcomes: new Set(),
      aloneOffset: undefined,
      dangling: false,
      refusedUntil: undefined,
      pumping: false,
      pumpAgain: false,
      waitingForRoom: false,
      preferRetry: false,
      deliveredSinceTiming: 0,
      longestWaitMs: 0,
    };
    return record.fanOut;
  }

  // Replacing a row discards its per-event receipts. Wait for the outstanding
  // calls, including retries restored from storage, before changing its target.
  deferUntilDrained(name: string, retry: () => void): boolean {
    const row = this.#stream.coreReducedState.subscriptions[name]!;
    const fanOut = this.#fanOutRowFor(name, row);
    if (fanOut.admittedThroughOffset >= this.#stream.highestDurableOffset() &&
        !this.#deliveryRecordFor(name).deliveries.size) return false;
    fanOut.onDrained = retry;
    return true;
  }

  #pumpFanOut(name: string): void {
    const row = this.#stream.coreReducedState.subscriptions[name];
    if (!row || !isFanOutRow(this.#stream.coreReducedState, row)) return;
    const fanOut = this.#fanOutRowFor(name, row);
    if (fanOut.pumping) {
      fanOut.pumpAgain = true;
      return;
    }
    fanOut.pumping = true;
    try {
      do {
        fanOut.pumpAgain = false;
        this.#admitFanOut(name, row, fanOut);
      } while (fanOut.pumpAgain && this.#isStillTheRow(name, row));
    } finally {
      fanOut.pumping = false;
    }
    if (fanOut.onDrained && !fanOut.slots.size && !this.#deliveryRecordFor(name).deliveries.size &&
        fanOut.admittedThroughOffset >= this.#stream.highestDurableOffset()) {
      const retry = fanOut.onDrained;
      delete fanOut.onDrained;
      queueMicrotask(retry);
    }
    this.#reconcileAlarm();
  }

  #admitFanOut(name: string, row: Subscription, fanOut: FanOutRow): void {
    const record = this.#deliveryRecordFor(name);
    const now = Date.now();
    const { resumed } = row;
    if (resumed && resumed.atOffset !== record.cursor?.resumeAppliedAtOffset) {
      this.#adoptCursor(
        name,
        { ...this.#fanOutCursor(name, fanOut), resumeAppliedAtOffset: resumed.atOffset },
        true,
      );
      fanOut.dangling = false;
      if (
        resumed.offset !== undefined &&
        resumed.offset <= this.#stream.highestDurableOffset() &&
        !record.deliveries.has(resumed.offset) &&
        !this.#readFanOutEvent(resumed.offset).some(
          (event) => isWake(event) || isDeliveryFact(event),
        )
      )
        this.#writeFanOutDelivery(name, {
          offset: resumed.offset,
          attempt: 0,
          nextAttemptAtMs: now,
          leased: false,
          error: "delivered again by an operator's resume",
        });
    }
    if (row.halted || fanOut.dangling) return this.#persistFanOutCursor(name, fanOut);

    const ladder = this.#ladder(row);
    const writes: FanOutDeliveryRecord[] = [];
    const calls: FanOutCall[] = [];
    const deadLetters: FanOutFailure[] = [];
    const givenUp = new Set<number>();
    let outOfRoom = false;
    let page: StreamEvent[] = [];
    let pageIndex = 0;
    let pageProvesThroughOffset = fanOut.admittedThroughOffset;
    let onePerRead = false;
    const takesEverything = !row.consumes || row.consumes.includes("*");
    const peekNewEvent = (): StreamEvent | undefined => {
      for (;;) {
        for (; pageIndex < page.length; pageIndex++) {
          if (fanOutAdmits(row, page[pageIndex], this.#stream.storage.incarnation))
            return page[pageIndex];
          fanOut.admittedThroughOffset = page[pageIndex].offset;
        }
        fanOut.admittedThroughOffset = Math.max(
          fanOut.admittedThroughOffset,
          pageProvesThroughOffset,
        );
        if (fanOut.admittedThroughOffset >= this.#stream.highestDurableOffset()) return undefined;
        const limit = onePerRead
          ? 1
          : takesEverything
            ? FAN_OUT_CALLS_IN_FLIGHT - fanOut.slots.size
            : 100;
        let read: StreamPage;
        try {
          read = this.#stream.read(fanOut.admittedThroughOffset, limit);
        } catch (error) {
          if (errorCode(error) !== "EVENT_UNREADABLE") throw error;
          if (!onePerRead) {
            onePerRead = true;
            continue;
          }
          const { offset } = (error as { data: { offset: number } }).data;
          deadLetters.push({ type: "", offset, attempts: 0, error });
          page = [];
          pageProvesThroughOffset = offset;
          continue;
        }
        page = read.events;
        pageIndex = 0;
        pageProvesThroughOffset = read.scannedThroughOffset;
      }
    };
    const paused = fanOutPaused(record.cursor);
    const probeDue = paused && (record.cursor?.nextAttemptAtMs ?? Infinity) <= now;
    if (probeDue) fanOut.preferRetry = false;
    const dueRecord = (): FanOutDeliveryRecord | undefined => {
      let due: FanOutDeliveryRecord | undefined;
      for (const delivery of record.deliveries.values()) {
        if (fanOut.slots.has(delivery.offset) || givenUp.has(delivery.offset)) continue;
        if (delivery.nextAttemptAtMs !== null && delivery.nextAttemptAtMs > now) continue;
        const [at, dueAt] = [delivery.nextAttemptAtMs ?? 0, due?.nextAttemptAtMs ?? 0];
        if (
          !due ||
          (delivery.leased && !due.leased) ||
          (delivery.leased === due.leased &&
            (at < dueAt || (at === dueAt && delivery.offset < due.offset)))
        )
          due = delivery;
      }
      return due;
    };

    while (fanOut.slots.size < FAN_OUT_CALLS_IN_FLIGHT && fanOut.aloneOffset === undefined) {
      const due = dueRecord();
      if (due?.leased && fanOut.slots.size > fanOut.overdue.size) break;
      const mayAdmitNew =
        !due?.leased &&
        (!paused || (fanOut.slots.size === 0 && (probeDue || record.deliveries.size === 0)));
      const next = mayAdmitNew ? peekNewEvent() : undefined;
      if (due && (due.leased || fanOut.preferRetry || !next)) {
        fanOut.preferRetry = false;
        const [event] = this.#readFanOutEvent(due.offset);
        const attempt = due.attempt + 1;
        if (!event || attempt > ladder.maxAttempts) {
          givenUp.add(due.offset);
          deadLetters.push({
            type: event?.type || "",
            offset: due.offset,
            attempts: due.attempt,
            error: event
              ? `${due.attempt} deliveries of this event ended without an ack or a failure (the context died mid-call)${due.error ? `; last error: ${due.error}` : ""}`
              : `the event at offset ${due.offset} cannot be read back`,
          });
          continue;
        }
        const chars = JSON.stringify(event).length;
        if (!this.#deliveryCharsInFlight.tryTake(chars)) {
          outOfRoom = true;
          break;
        }
        if (due.leased) fanOut.aloneOffset = due.offset;
        writes.push({
          ...due,
          attempt,
          nextAttemptAtMs: now + CURSOR_DELIVERY_CALL_WATCHDOG_MS,
          leased: true,
        });
        fanOut.slots.add(event.offset);
        calls.push({ event, chars, attempt });
        continue;
      }
      if (!next) break;
      fanOut.preferRetry = true;
      const chars = JSON.stringify(next).length;
      if (!this.#deliveryCharsInFlight.tryTake(chars)) {
        outOfRoom = true;
        break;
      }
      pageIndex++;
      fanOut.admittedThroughOffset = next.offset;
      fanOut.slots.add(next.offset);
      if (!isWake(next))
        writes.push({
          offset: next.offset,
          attempt: 1,
          nextAttemptAtMs: now + CURSOR_DELIVERY_CALL_WATCHDOG_MS,
          leased: true,
          error: null,
        });
      calls.push({ event: next, chars, attempt: 1 });
    }
    if (outOfRoom) {
      this.#waitForFanOutRoom(name, fanOut);
      for (const delivery of record.deliveries.values())
        if (
          !fanOut.slots.has(delivery.offset) &&
          !givenUp.has(delivery.offset) &&
          delivery.nextAttemptAtMs !== null &&
          delivery.nextAttemptAtMs <= now
        )
          writes.push({ ...delivery, nextAttemptAtMs: now + CURSOR_DELIVERY_CALL_WATCHDOG_MS });
    }
    if (writes.length === 0)
      this.#persistFanOutCursor(name, fanOut, calls.length === 0 && deadLetters.length === 0);
    else
      this.#stream.storage.transactionSync(() => {
        for (const delivery of writes) this.#writeFanOutDelivery(name, delivery);
        this.#persistFanOutCursor(name, fanOut);
      });
    for (const call of calls) this.#startFanOutCall(name, row, fanOut, call);
    for (const failure of deadLetters) this.#deadLetter(name, row, failure);
  }

  #readFanOutEvent(offset: number): StreamEvent[] {
    try {
      return this.#stream.read(offset - 1, 1).events.filter((event) => event.offset === offset);
    } catch (error) {
      if (errorCode(error) !== "EVENT_UNREADABLE") throw error;
      return [];
    }
  }

  #startFanOutCall(name: string, row: Subscription, fanOut: FanOutRow, call: FanOutCall): void {
    const { offset } = call.event;
    let settled = false;
    const operation = (async () => {
      const { head, deliverEvent } = await this.#evaluateTargetHeadForRow(name, row);
      using receiver = receiverOf(head);
      if (!this.#isStillTheRow(name, row)) return false;
      const filtered = evaluateFilter(row.filter, call.event);
      if ("error" in filtered) throw filtered.error;
      if (!filtered.passes) return true;
      await deliverEvent(call.event).catch((error: unknown) => this.#settleLoopLimit(error));
      return true;
    })();
    const onSettled = (delivered: boolean) => {
      settled = true;
      fanOut.slots.delete(offset);
      fanOut.overdue.delete(offset);
      this.#deliveryCharsInFlight.release(call.chars);
      if (delivered && !isWake(call.event) && offset > row.configuredAtOffset) {
        fanOut.deliveredSinceTiming++;
        fanOut.longestWaitMs = Math.max(
          fanOut.longestWaitMs,
          Date.now() - Date.parse(call.event.createdAt),
        );
      }
      this.#pumpFanOut(name);
      if (
        fanOut.deliveredSinceTiming >= 100 ||
        (fanOut.deliveredSinceTiming > 0 && fanOut.slots.size === 0)
      ) {
        this.#metrics("subscription.lag_ms", fanOut.longestWaitMs, name);
        this.#metrics("subscription.delivered", fanOut.deliveredSinceTiming, name);
        fanOut.deliveredSinceTiming = 0;
        fanOut.longestWaitMs = 0;
      }
    };
    operation.then(onSettled, () => onSettled(false));
    const outcome = withTimeout(
      operation,
      CURSOR_DELIVERY_CALL_WATCHDOG_MS,
      () => `subscription "${name}", offset ${offset}`,
    )
      .finally(() => {
        if (fanOut.aloneOffset === offset) fanOut.aloneOffset = undefined;
      })
      .then(
        () => this.#fanOutDelivered(name, row, fanOut, call),
        (error: unknown) => {
          this.#fanOutFailed(name, row, fanOut, call, error);
          if (!settled) this.#fanOutOverdue(name, fanOut, offset);
        },
      );
    fanOut.outcomes.add(outcome);
    void outcome.finally(() => fanOut.outcomes.delete(outcome));
  }

  #fanOutOverdue(name: string, fanOut: FanOutRow, offset: number): void {
    fanOut.overdue.add(offset);
    if (fanOut.overdue.size < FAN_OUT_CALLS_IN_FLIGHT) return;
    console.warn({
      event: "delivery.fan-out.wedged",
      namespace: "subscription-delivery",
      message:
        "every call of this fan-out row is past its watchdog and unanswered: the context restarts",
      name,
    });
    this.#abortIncarnation(
      `subscription "${name}": ${FAN_OUT_CALLS_IN_FLIGHT} deliveries unanswered past the watchdog`,
    );
  }

  #fanOutDelivered(name: string, row: Subscription, fanOut: FanOutRow, call: FanOutCall): void {
    if (!this.#isStillTheRow(name, row) || isWake(call.event)) return;
    const record = this.#deliveryRecordFor(name);
    if (record.deliveries.delete(call.event.offset))
      this.#stream.storage.deleteSubscriptionDelivery(name, call.event.offset);
    const {
      failingOffsets: _lifted,
      parkedProbes: _startOver,
      ...cursor
    } = this.#fanOutCursor(name, fanOut);
    if (!jsonEqual(cursor, record.cursor || null)) this.#adoptCursor(name, cursor, true);
    this.#pumpFanOut(name);
  }

  #fanOutFailed(
    name: string,
    row: Subscription,
    fanOut: FanOutRow,
    { event, attempt }: FanOutCall,
    error: unknown,
  ): void {
    if (!this.#isStillTheRow(name, row) || isWake(event)) return;
    const record = this.#deliveryRecordFor(name);
    const delivery = record.deliveries.get(event.offset);
    if (!delivery) return this.#pumpFanOut(name);
    const code = errorCode(error);
    const { readAt, validUntil, unpublishedConfig } = refusalMarks(error);
    const readBeforeEvent = readAt < Date.parse(event.createdAt);
    if (code === "NO_ITX_EXPRESSION_MATCH" && unpublishedConfig && !readBeforeEvent) {
      if (record.deliveries.delete(event.offset))
        this.#stream.storage.deleteSubscriptionDelivery(name, event.offset);
      return this.#pumpFanOut(name);
    }
    if (code && TARGET_FAILURE_CODES.has(code)) {
      this.#writeFanOutDelivery(name, {
        ...delivery,
        attempt: attempt - 1,
        nextAttemptAtMs: null,
        leased: false,
      });
      if (code === "NO_ITX_EXPRESSION_MATCH") {
        fanOut.dangling = true;
        fanOut.refusedUntil = Number.isFinite(validUntil) ? validUntil : undefined;
      } else
        this.#haltRow(name, row.configuredAtOffset, fanOut.admittedThroughOffset, attempt, error);
      return this.#pumpFanOut(name);
    }
    this.#noteFanOutFailure(name, fanOut, event.offset);
    const ladder = this.#ladder(row);
    if (deterministicFailure(error) || attempt >= ladder.maxAttempts)
      this.#deadLetter(name, row, {
        type: event.type,
        offset: event.offset,
        attempts: attempt,
        error,
      });
    else {
      this.#writeFanOutDelivery(name, {
        ...delivery,
        attempt,
        nextAttemptAtMs: Date.now() + ladder.delayMs(attempt),
        leased: false,
        error: errorMessage(error),
      });
      this.#metrics("subscription.retries", 1, name);
    }
    this.#pumpFanOut(name);
  }

  #settleLoopLimit(error: unknown): void {
    if (errorCode(error) !== "LOOP_LIMIT") throw error;
    recordRefusal(error, (cause, message) => this.#stream.recordLoopLimit(cause, message));
  }

  #ladder(row: Subscription): { maxAttempts: number; delayMs: (attempt: number) => number } {
    if (!targetIsAnotherService(this.#stream.coreReducedState, row))
      return { maxAttempts: DELIVERY_MAX_ATTEMPTS, delayMs: durableLadderDelayMs };
    return {
      maxAttempts: 25,
      delayMs: (attempt) => durableLadderDelayMs(attempt, LONG_LADDER_CAP_MS),
    };
  }

  #noteFanOutFailure(name: string, fanOut: FanOutRow, offset: number): void {
    const cursor = this.#fanOutCursor(name, fanOut);
    const failing = cursor.failingOffsets || [];
    if (failing.includes(offset)) return;
    this.#adoptCursor(
      name,
      {
        ...cursor,
        failingOffsets: [...failing, offset].slice(-FAN_OUT_PAUSE_AFTER_DISTINCT_FAILURES),
      },
      true,
    );
  }

  #deadLetter(name: string, row: Subscription, { offset, attempts, error }: FanOutFailure) {
    if (!this.#isStillTheRow(name, row)) return;
    const idempotencyKey = `itx/subscription-delivery-failed:${name}:${row.configuredAtOffset}:${row.resumed?.atOffset ?? 0}:${offset}`;
    if (!this.#stream.storage.readEventByIdempotencyKey(idempotencyKey)) {
      this.#stream.append({
        type: "events.iterate.com/itx/subscription-delivery-failed",
        idempotencyKey,
        payload: { name, offset, attempts, error: errorMessage(error) },
        source: { cause: this.#causeAt(offset) },
      });
      this.#metrics("subscription.dead_letters", 1, name);
    }
    const record = this.#deliveryRecordFor(name);
    if (record.deliveries.delete(offset))
      this.#stream.storage.deleteSubscriptionDelivery(name, offset);
  }

  #fanOutCursor(name: string, fanOut: FanOutRow): SubscriptionCursor {
    return {
      ...(this.#deliveryRecordFor(name).cursor || { confirmedOffset: 0, attempt: 0 }),
      confirmedOffset: fanOut.admittedThroughOffset,
      attempt: 0,
    };
  }

  #persistFanOutCursor(name: string, fanOut: FanOutRow, onlyMovedOn = false): void {
    const record = this.#deliveryRecordFor(name);
    const now = Date.now();
    const backlog =
      fanOut.admittedThroughOffset < this.#stream.highestDurableOffset() ||
      [...record.deliveries.values()].some((delivery) => delivery.nextAttemptAtMs === null);
    let nextAttemptAtMs: number | undefined;
    let probes = record.cursor?.parkedProbes ?? 0;
    if ((fanOut.dangling || fanOutPaused(record.cursor)) && backlog) {
      const standing = record.cursor?.nextAttemptAtMs;
      if (standing !== undefined && standing > now) nextAttemptAtMs = standing;
      else if (probes < DELIVERY_MAX_ATTEMPTS) {
        probes += 1;
        nextAttemptAtMs = Math.max(
          now + durableLadderDelayMs(probes),
          (fanOut.dangling && fanOut.refusedUntil) || 0,
        );
      }
    }
    const {
      nextAttemptAtMs: _spent,
      parkedProbes: _probes,
      ...kept
    } = this.#fanOutCursor(name, fanOut);
    const cursor: SubscriptionCursor = {
      ...kept,
      // oxlint-disable-next-line iterate/simple-truthiness-check -- the cursor row is compared with jsonEqual, which counts keys: an absent time must stay absent, not `nextAttemptAtMs: undefined`
      ...(nextAttemptAtMs !== undefined && { nextAttemptAtMs }),
      ...(probes > 0 && { parkedProbes: probes }),
    };
    if (jsonEqual(cursor, record.cursor || null)) return;
    const movedOnAlone =
      onlyMovedOn &&
      !!record.cursor &&
      jsonEqual({ ...cursor, confirmedOffset: 0 }, { ...record.cursor, confirmedOffset: 0 });
    this.#adoptCursor(name, cursor, movedOnAlone ? "soon" : true);
  }

  #writeFanOutDelivery(name: string, delivery: FanOutDeliveryRecord): void {
    this.#deliveryRecordFor(name).deliveries.set(delivery.offset, delivery);
    this.#stream.storage.writeSubscriptionDelivery(name, delivery);
  }

  #waitForFanOutRoom(name: string, fanOut: FanOutRow): void {
    if (fanOut.waitingForRoom) return;
    fanOut.waitingForRoom = true;
    void this.#deliveryCharsInFlight.whenReleased().then(() => {
      fanOut.waitingForRoom = false;
      this.#pumpFanOut(name);
    });
  }

  #retryPendingNow(name: string, row: Subscription): void {
    const now = Date.now();
    const record = this.#deliveryRecordFor(name);
    const fanOut = this.#fanOutRowFor(name, row);
    for (const delivery of record.deliveries.values())
      if (
        !fanOut.slots.has(delivery.offset) &&
        (delivery.nextAttemptAtMs === null || delivery.nextAttemptAtMs > now)
      )
        this.#writeFanOutDelivery(name, { ...delivery, nextAttemptAtMs: now });
    this.#pumpFanOut(name);
  }

  fanOutView(name: string): { pending: number; paused: boolean } | undefined {
    const record = this.#deliveryRecordByName.get(name);
    const row = this.#stream.coreReducedState.subscriptions[name];
    if (!record || !row || !isFanOutRow(this.#stream.coreReducedState, row)) return undefined;
    const slots = record.fanOut?.slots;
    return {
      pending: [...record.deliveries.keys()].filter((offset) => !slots?.has(offset)).length,
      paused: fanOutPaused(record.cursor),
    };
  }
}

function isFanOutRow(state: CoreState, row: Subscription): boolean {
  return row.ordered === false && !targetOwnsProgress(state, row);
}

function fanOutClaim(
  record: SubscriptionDeliveryRecord,
  delivery: FanOutDeliveryRecord,
  now: number,
): number | undefined {
  const at = delivery.nextAttemptAtMs;
  if (at === null || (at <= now && record.fanOut?.slots.has(delivery.offset))) return undefined;
  return at;
}

function fanOutPaused(cursor: SubscriptionCursor | undefined): boolean {
  return (cursor?.failingOffsets?.length ?? 0) >= FAN_OUT_PAUSE_AFTER_DISTINCT_FAILURES;
}

function fanOutAdmits(row: Subscription, event: StreamEvent, incarnation: number): boolean {
  if (event.ephemeral || isDeliveryFact(event) || !consumesEvent(row.consumes, event)) return false;
  if (row.copy) {
    if (event.type.startsWith("events.iterate.com/itx/")) return false;
    const filtered = evaluateFilter(row.filter, event);
    return "error" in filtered || filtered.passes;
  }
  return !isWake(event) || (event.payload as { incarnation?: number }).incarnation === incarnation;
}

function isDeliveryFact(event: StreamEvent): boolean {
  return event.type.startsWith("events.iterate.com/itx/subscription-delivery-");
}

function isWake(event: StreamEvent): boolean {
  return event.type === "events.iterate.com/itx/woken";
}

function refusalMarks(error: unknown): {
  readAt: number;
  validUntil: number;
  unpublishedConfig: boolean;
} {
  const marks = (error ?? {}) as {
    readAt?: unknown;
    validUntil?: unknown;
    unpublishedConfig?: unknown;
  };
  return {
    readAt: typeof marks.readAt === "number" ? marks.readAt : Infinity,
    validUntil: typeof marks.validUntil === "number" ? marks.validUntil : Infinity,
    unpublishedConfig: marks.unpublishedConfig === true,
  };
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 1024);
}

function routeDigestOf(routedTo: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < routedTo.length; index++) {
    hash ^= routedTo.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function rowTakes(row: Subscription, event: StreamEvent): boolean {
  return consumesEvent(row.consumes, event);
}
