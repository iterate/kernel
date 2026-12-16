import { codedError, errorCode, reportIssue } from "iterate/lib";
import type { ItxExpressionInput } from "iterate/expression";
import type { ReadEventsOptions, StreamPage, WaitForEventFilter } from "iterate/api";
import {
  idempotencyConflictMessage,
  sameIdempotentEvent,
  type StreamEvent,
  type StreamEventInput,
  ReduceCheckpointTable,
  type SqlStorageHandle,
} from "iterate/stream/processor";
import {
  causeOfOwnReaction,
  newChain,
  recordRefusal,
  refuseActPastLimit,
  storedCause,
  type Cause,
} from "../cause.ts";
import type { Caller } from "../caller.ts";
import { gadgetContext, gadgetEventType, storageTypes } from "../context/gadget-schema.ts";
import { storedContextPath } from "../context/paths.ts";
import { unavailableError } from "../unavailable.ts";
import { reduceScheduledAppends } from "./scheduled-appends.ts";
import { eventsOwedAtWake } from "./wake-events.ts";
import {
  CoreContract,
  STREAM_RECORD_TYPES,
  reduceCoreEventBatch,
  type CoreState,
} from "./core-processor.ts";

const EVENT_BODY_MAX_CHARS = 8 * 1024 * 1024;
const READ_PAGE_BUDGET_BYTES = 8 * 1024 * 1024;
const CURSORS_SOON_PER_STATEMENT = 500;
export const READ_SCAN_BUDGET_ROWS = 5_000;
export const READ_SCAN_BUDGET_BYTES = 8 * 1024 * 1024;
const READ_SCAN_BATCH_ROWS = 1_000;
const READ_MAX_TYPES = 200;
const READ_MAX_TYPE_CHARS = 200;
const textEncoder = new TextEncoder();
const utf8Bytes = (text: string): number => textEncoder.encode(text).byteLength;

const FILTERED_EVENT_COLUMNS = `offset,
  CASE
    WHEN body = '' THEN ''
    WHEN json_valid(body) AND json_extract(body, '$.type') IN (SELECT value FROM json_each(?)) THEN body
    ELSE NULL
  END AS body,
  length(CAST(body AS BLOB)) AS body_bytes`;
const FILTERED_ASC_SQL = `SELECT ${FILTERED_EVENT_COLUMNS} FROM events WHERE offset > ? ORDER BY offset ASC LIMIT ?`;
const FILTERED_DESC_SQL = `SELECT ${FILTERED_EVENT_COLUMNS} FROM events WHERE offset > ? AND offset < ? ORDER BY offset DESC LIMIT ?`;

export function validateReadOptions(options: ReadEventsOptions): void {
  if (
    options.types !== undefined &&
    (!Array.isArray(options.types) ||
      options.types.length === 0 ||
      options.types.length > READ_MAX_TYPES ||
      options.types.some(
        (t) => typeof t !== "string" || t.length === 0 || t.length > READ_MAX_TYPE_CHARS,
      ))
  )
    throw codedError(
      "INVALID_INPUT",
      `readEvents: options.types must be a non-empty array of at most ${READ_MAX_TYPES} non-empty strings of at most ${READ_MAX_TYPE_CHARS} characters`,
    );
  if (
    options.before !== undefined &&
    options.before !== true &&
    (typeof options.before !== "number" ||
      !Number.isSafeInteger(options.before) ||
      options.before < 0)
  )
    throw codedError(
      "INVALID_INPUT",
      "readEvents: options.before must be true or a non-negative integer",
    );
}
export const RECENT_EPHEMERALS_BUDGET_CHARS = 1024 * 1024;
const VERSION_KEY_MARK = "\u001f";

const PAUSE_EXEMPT_EVENT_TYPES = new Set([
  ...STREAM_RECORD_TYPES,
  "events.iterate.com/itx/paused",
  "events.iterate.com/itx/resumed",
  "events.iterate.com/itx/aborted",
  "events.iterate.com/itx/facet-aborted",
  "events.iterate.com/itx/schedule-cancelled",
  "events.iterate.com/itx/child-created",
  "events.iterate.com/itx/signed-request-sent",
]);

type WaitForEventWaiter = {
  matches: (event: StreamEvent) => boolean;
  afterOffset: number;
  resolve: (event: StreamEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Wake =
  | { cause: "call"; caller?: "loaded" | "context" | "other"; call?: string }
  | { cause: "alarm"; due: ("schedule" | "retry" | "claim" | "run")[] };

interface StreamDeps {
  storage: DurableObjectStorageSlice;
  path: string;
  birthEvents?: readonly StreamEventInput[];
  wakeEvents?: () => readonly StreamEventInput[];
  onCommit: (freshEvents: StreamEvent[], afterOffset: number, throughOffset: number) => void;
  wakeRecordDetail?: () => Record<string, unknown>;
  wakeLogDetail?: () => Record<string, unknown>;
  wakeSaid?: () => void;
  cause?: () => Cause | undefined;
  deployId?: string;
}

export class Stream {
  readonly storage: StreamStorage;
  readonly #path: string;
  readonly #gadget: boolean;
  readonly #legacyThrough: number;
  readonly #birthEvents: readonly StreamEventInput[];
  readonly #wakeEvents: NonNullable<StreamDeps["wakeEvents"]>;
  readonly #onCommit: StreamDeps["onCommit"];
  readonly #wakeRecordDetail: StreamDeps["wakeRecordDetail"];
  readonly #wakeLogDetail: StreamDeps["wakeLogDetail"];
  readonly #wakeSaid: StreamDeps["wakeSaid"];
  readonly #ambientCause: StreamDeps["cause"];
  #highestAssignedOffset: number;
  #highestDurableOffset: number;
  readonly #waitForEventWaiters: WaitForEventWaiter[] = [];
  readonly #recentEphemerals: { event: StreamEvent; chars: number }[] = [];
  #recentEphemeralsChars = 0;
  readonly #evictedEphemeralThroughOffsetByType = new Map<string, number>();
  #coreReducedState: CoreState;
  #coreReducedThroughOffset: number;

  constructor(deps: StreamDeps) {
    this.storage = new StreamStorage(deps.storage, deps.deployId || "this deploy");
    this.#path = deps.path;
    this.#gadget = gadgetContext(deps.path);
    this.#legacyThrough = this.#gadget ? this.storage.gadgetCutover() : 0;
    this.#birthEvents = deps.birthEvents || [];
    this.#wakeEvents = deps.wakeEvents || (() => []);
    this.#onCommit = deps.onCommit;
    this.#wakeRecordDetail = deps.wakeRecordDetail;
    this.#wakeLogDetail = deps.wakeLogDetail;
    this.#wakeSaid = deps.wakeSaid;
    this.#ambientCause = deps.cause;
    const checkpoint = this.storage.reduceCheckpoints.read<CoreState>(CoreContract.slug);
    const highestDurableOffset = checkpoint
      ? checkpoint.reducedThroughOffset
      : this.storage.highestEventOffset();
    if (!checkpoint && highestDurableOffset > 0)
      reportIssue(
        "stream.core-checkpoint-missing",
        new Error(
          `stream ${this.#path}: the log holds rows through offset ${highestDurableOffset} but no core checkpoint — re-deriving the mark and the state from the log`,
        ),
        { highestDurableOffset, path: this.#path },
      );
    this.#highestDurableOffset = highestDurableOffset;
    this.#highestAssignedOffset = highestDurableOffset;
    if (checkpoint?.reducerVersion === CoreContract.version) {
      this.#coreReducedState = checkpoint.state || CoreContract.initialState();
      this.#coreReducedThroughOffset = checkpoint.reducedThroughOffset;
    } else {
      this.#coreReducedState = CoreContract.initialState();
      this.#coreReducedThroughOffset = 0;
      while (this.#coreReducedThroughOffset < this.#highestDurableOffset) {
        let page: StreamPage;
        try {
          page = this.read(this.#coreReducedThroughOffset, 500);
        } catch (error) {
          if (errorCode(error) !== "EVENT_UNREADABLE") throw error;
          const { offset } = (error as { data: { offset: number } }).data;
          reportIssue("stream.core-rereduce", error, { offset, path: this.#path });
          this.#coreReducedThroughOffset = offset;
          continue;
        }
        this.#coreReducedState = this.#reduceEventsIntoCoreReducedState(
          page.events,
          this.#coreReducedState,
        );
        if (page.scannedThroughOffset <= this.#coreReducedThroughOffset) break;
        this.#coreReducedThroughOffset = page.scannedThroughOffset;
      }
    }
    // A relocated log keeps its immutable birth record and checkpoint. Route
    // current work from the public address, including after a full reduction.
    const bornAt = this.#coreReducedState.path;
    if (bornAt && bornAt !== this.#path && storedContextPath(bornAt) === this.#path)
      this.#coreReducedState = { ...this.#coreReducedState, path: this.#path };
    // Keep old installations visible for owner-driven replacement, with
    // their cursors intact. Never deliver to or rename a stored code snapshot.
    if (this.#gadget) {
      const { subscriptions } = this.#coreReducedState;
      const row = subscriptions.device;
      if (row?.hostedFacet?.name === "device" && !row.halted) {
        const halted = { afterOffset: this.#legacyThrough, attempts: 0, error: "Retired gadget processor" };
        this.#coreReducedState = {
          ...this.#coreReducedState,
          subscriptions: { ...subscriptions, device: { ...row, halted } },
        };
      }
    }
    this.storage.version = this.#coreReducedState.version ?? 1;
  }

  #wakeRecorded = false;

  appendBirthRecord(cause?: Cause, wake: Wake = { cause: "call" }): void {
    const versionStart = this.atVersionStart();
    if (this.#highestDurableOffset !== 0 && !versionStart) return;
    this.#owedBirth = undefined;
    if (!versionStart) this.#highestAssignedOffset = 0;
    const source = cause && { cause };
    this.append(
      ...(versionStart
        ? []
        : [{ type: "events.iterate.com/itx/created", payload: { path: this.#path }, source }]),
      {
        type: "events.iterate.com/itx/woken",
        payload: { incarnation: this.storage.incarnation, ...wake },
        source,
      },
      ...this.#birthEvents.map((event) => ({ ...event, source })),
    );
    this.#wakeRecorded = true;
    this.#appendOwedAtWake(source);
  }

  atVersionStart(): boolean {
    const { versionStartedAtOffset } = this.#coreReducedState;
    return (
      versionStartedAtOffset !== undefined && this.#highestDurableOffset === versionStartedAtOffset
    );
  }

  #refusalAfterNewVersion: string | undefined;

  owesEmptying(): boolean {
    return (this.#coreReducedState.version ?? 1) > this.storage.emptiedVersion();
  }

  versionEnded(): boolean {
    return this.#refusalAfterNewVersion !== undefined;
  }

  startNewVersion(
    ended: { reason?: string; callerPath?: string; app?: true },
    source: StreamEventInput["source"],
  ): { ended: StreamEvent; created: StreamEvent } {
    refuseActPastLimit(source?.cause, `a new version of ${this.#path}`);
    if (!this.#coreReducedState.version && this.storage.holdsKeyWithVersionMark())
      throw codedError(
        "INVALID_CONTEXT",
        `itx.newVersion: the log of ${this.#path} holds an idempotency key that begins with U+001F, the mark of a later version's keys; a later version's key could meet it`,
      );
    const {
      version = 1,
      schedules,
      subscriptions,
      itxExpressionRewriteRules,
    } = this.#coreReducedState;
    const held = {
      schedules: Object.keys(schedules),
      subscriptions: Object.keys(subscriptions),
      rewriteRules: Object.keys(itxExpressionRewriteRules),
    };
    try {
      const committed = this.append(
        ...this.#interruptedRunSettlements(
          "the context started a new version before the script's result was recorded; it may have partly or fully run, and it is not run again",
        ),
        {
          type: "events.iterate.com/itx/started-over",
          payload: { version, ...ended, held },
          source,
        },
        {
          type: "events.iterate.com/itx/created",
          payload: { path: this.#path, version: version + 1 },
          source,
        },
      );
      return { ended: committed.at(-2)!, created: committed.at(-1)! };
    } finally {
      if ((this.#coreReducedState.version ?? 1) > version)
        this.#refusalAfterNewVersion = `the context ${this.#path} started version ${version + 1} and is about to restart; send the call again`;
    }
  }

  appendWakeRecord(wake: Wake, cause?: Cause): void {
    if (this.#wakeRecorded) return;
    if (this.#owedWake) return this.settleOwedWakeRecord();
    this.#refuseWakePastLimit(wake, cause);
    this.#writeWakeRecord(wake, cause);
  }

  #refuseWakePastLimit(wake: Wake, cause?: Cause): void {
    if (wake.cause === "call")
      refuseActPastLimit(
        cause,
        this.#highestDurableOffset === 0 ? `a birth of ${this.#path}` : `waking ${this.#path}`,
      );
  }

  #wakeLogged = false;

  #logWake(wake: Wake, cause?: Cause): void {
    if (this.#wakeLogged) return;
    this.#wakeLogged = true;
    console.log({
      event: "context.woken",
      path: this.#path,
      incarnation: this.storage.incarnation,
      ...wake,
      ...(cause && storedCause(cause)),
      ...this.#wakeLogDetail?.(),
    });
  }

  #writeWakeRecord(wake: Wake, cause?: Cause): void {
    this.#logWake(wake, cause);
    if (this.#highestDurableOffset === 0 || this.atVersionStart())
      return this.appendBirthRecord(cause, wake);
    this.append(
      {
        type: "events.iterate.com/itx/woken",
        payload: { incarnation: this.storage.incarnation, ...wake, ...this.#wakeRecordDetail?.() },
        source: cause && { cause },
      },
      ...this.#interruptedRunSettlements(
        "the context restarted before the script's result was recorded; it may have partly or fully run, and it is not run again",
      ),
    );
    this.#wakeRecorded = true;
    this.#appendOwedAtWake(cause && { cause });
  }

  #owedWake: { wake: Wake; cause?: Cause } | undefined;

  oweWakeRecord(wake: Wake, cause?: Cause): boolean {
    if (this.#wakeRecorded || this.#owedWake) return true;
    if (this.#highestDurableOffset === 0 || this.atVersionStart()) return false;
    if (Object.keys(this.#coreReducedState.scriptRuns).length > 0) return false;
    if (this.#coreReducedState.contextAbortedOffset !== undefined) return false;
    try {
      const owed = eventsOwedAtWake(
        this.#wakeEvents(),
        (key) => !!this.storage.readEventByIdempotencyKey(key),
        Object.keys(this.#coreReducedState.subscriptions),
        !!this.#coreReducedState.paused,
      );
      if (owed.length > 0) return false;
    } catch {
      return false; // `#appendOwedAtWake` reports it
    }
    this.#refuseWakePastLimit(wake, cause);
    this.#owedWake = { wake, cause };
    return true;
  }

  #owedBirth: { wake: Wake; cause?: Cause } | undefined;

  oweBirthRecord(wake: Wake, cause?: Cause): boolean {
    if (this.#highestDurableOffset !== 0) return false;
    this.#refuseWakePastLimit(wake, cause);
    this.#owedBirth ??= { wake, cause };
    return true;
  }

  #owedWakeAnnounced = false;

  announceOwedWake(): void {
    const owed = this.#owedWake;
    if (!owed || this.#owedWakeAnnounced || this.#refusalAfterNewVersion) return;
    this.#owedWakeAnnounced = true;
    this.#logWake(owed.wake, owed.cause);
    this.#wakeSaid?.();
  }

  settleOwedWakeRecord(): void {
    const owed = this.#owedWake;
    if (!owed) return;
    this.#owedWake = undefined;
    if (this.#refusalAfterNewVersion) return;
    this.#writeWakeRecord(owed.wake, owed.cause);
  }

  woken(): boolean {
    return this.#wakeRecorded || this.#owedWake !== undefined;
  }

  #interruptedRunSettlements(error: string): StreamEventInput[] {
    return Object.entries(this.#coreReducedState.scriptRuns).map(([requestOffset, run]) => ({
      type: "events.iterate.com/itx/run-settled",
      idempotencyKey: `itx/run-settled:${requestOffset}`,
      source: run.cause && { cause: run.cause },
      payload: {
        requestOffset: Number(requestOffset),
        settlement: { status: "failed", error, failureKind: "interrupted" },
      },
    }));
  }

  #appendOwedAtWake(source: StreamEventInput["source"]): void {
    try {
      const owed = eventsOwedAtWake(
        this.#wakeEvents(),
        (key) => !!this.storage.readEventByIdempotencyKey(key),
        Object.keys(this.#coreReducedState.subscriptions),
        !!this.#coreReducedState.paused,
      );
      if (owed.length === 0) return;
      this.append(...owed.map((event) => ({ ...event, source })));
      for (const event of owed)
        console.log({
          event: "context.wake-event-appended",
          namespace: "stream",
          message: "a context got an event its host wants on every context, at this wake",
          path: this.#path,
          type: event.type,
          idempotencyKey: event.idempotencyKey,
        });
    } catch (error) {
      console.error({
        event: "context.wake-event-refused",
        namespace: "stream",
        message:
          "a host's wake event was not appended; the wake went on, and the next wake asks again",
        path: this.#path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #refusePastLoopLimit(cause: Cause, act: string): void {
    try {
      refuseActPastLimit(cause, act);
    } catch (error) {
      recordRefusal(error, (refused, message) => this.recordLoopLimit(refused, message));
      throw error;
    }
  }

  recordLoopLimit(cause: Cause, error: string): void {
    if (this.versionEnded()) return;
    const idempotencyKey = `itx/loop-limit:${cause.chain}`;
    if (this.storage.readEventByIdempotencyKey(idempotencyKey)) return;
    this.append({
      type: "events.iterate.com/itx/loop-limit",
      idempotencyKey,
      payload: { chain: cause.chain, depth: cause.depth, error: error.slice(0, 1024) },
      source: { cause: storedCause(cause) },
    });
  }

  wakeRecorded(): boolean {
    return this.#wakeRecorded;
  }

  #rememberEphemeral(event: StreamEvent, chars: number) {
    this.#recentEphemerals.push({ event, chars });
    this.#recentEphemeralsChars += chars;
    while (
      this.#recentEphemeralsChars > RECENT_EPHEMERALS_BUDGET_CHARS &&
      this.#recentEphemerals.length > 1
    ) {
      const oldest = this.#recentEphemerals.shift()!;
      this.#recentEphemeralsChars -= oldest.chars;
      this.#evictedEphemeralThroughOffsetByType.set(oldest.event.type, oldest.event.offset);
    }
  }

  recentEphemeralsChars() {
    return this.#recentEphemeralsChars;
  }

  evictedEphemeralThroughOffset(type: string) {
    return this.#evictedEphemeralThroughOffsetByType.get(type);
  }

  highestAssignedOffset(): number {
    return this.#highestAssignedOffset;
  }

  highestDurableOffset(): number {
    return this.#highestDurableOffset;
  }

  get path(): string {
    return this.#path;
  }

  get coreReducedState(): CoreState {
    return this.#coreReducedState;
  }

  coreReducedStateSnapshot(): { offset: number; state: CoreState } {
    return { offset: this.#coreReducedThroughOffset, state: this.#coreReducedState };
  }

  append(...events: StreamEventInput[]): StreamEvent[] {
    if (this.#refusalAfterNewVersion)
      throw unavailableError("deploy-reset", this.#refusalAfterNewVersion);
    if (events.length === 0) return [];
    for (const event of events) {
      // oxlint-disable-next-line iterate/simple-truthiness-check -- append is the SOLE enforcement point (no boundary validator); event.type arrives from callers/the wire, so the static string type is not a runtime guarantee
      if (this.#gadget && gadgetEventType(event.type) !== event.type)
        throw codedError("INVALID_INPUT", "Retired gadget event type");
      if (typeof event.type !== "string" || event.type.trim() === "")
        throw new Error("append: every event needs a non-empty type");
    }
    const durable = events.some((event) => !event.ephemeral);
    if (durable) this.settleOwedWakeRecord();
    if (this.#owedBirth && durable) {
      const { wake, cause } = this.#owedBirth;
      this.#writeWakeRecord(wake, cause);
    }
    const paused = this.#coreReducedState.paused;
    const afterOffset = this.#highestAssignedOffset;
    const createdAt = new Date().toISOString();
    const committedEvents: StreamEvent[] = []; // a dedupe hit echoes the existing event
    const freshEvents: StreamEvent[] = [];
    const eventsByIdempotencyKey = new Map<string, StreamEvent>();
    const freshDurables: { event: StreamEvent; serializedBody: string }[] = [];
    const freshEphemerals: { event: StreamEvent; chars: number }[] = [];
    let throughOffset = afterOffset;
    let ambientCause: Cause | undefined;
    for (const event of events) {
      const { offset: expectedOffset, ...input } = event;
      const cause = causeOfOwnReaction(
        input.source?.cause ||
          (ambientCause ||= this.#ambientCause?.() || newChain("a context's own work")),
        this.#path,
        (offset) =>
          offset > afterOffset
            ? committedEvents.find((committed) => committed.offset === offset)
            : this.read(offset - 1, 1, { includeEphemeral: true }).events.find(
                (stored) => stored.offset === offset,
              ),
      );
      const eventInput = {
        ...input,
        source: {
          ...input.source,
          origin: input.source?.origin || this.#path,
          cause: storedCause(cause),
        },
      };
      let existingEvent = eventInput.idempotencyKey
        ? eventsByIdempotencyKey.get(eventInput.idempotencyKey)
        : undefined;
      if (eventInput.idempotencyKey && !existingEvent)
        existingEvent = this.eventByIdempotencyKey(eventInput.idempotencyKey);
      if (existingEvent) {
        if (!sameIdempotentEvent(existingEvent, eventInput))
          throw codedError(
            "IDEMPOTENCY_CONFLICT",
            idempotencyConflictMessage(eventInput.idempotencyKey!, existingEvent.offset),
            { existingOffset: existingEvent.offset },
          );
        committedEvents.push(existingEvent);
        continue;
      }
      if (eventInput.idempotencyKey?.startsWith(VERSION_KEY_MARK))
        throw codedError(
          "INVALID_INPUT",
          "append: an idempotency key does not begin with the control character U+001F, the kernel's mark of a later version's keys",
        );
      if (paused && !PAUSE_EXEMPT_EVENT_TYPES.has(eventInput.type))
        throw codedError("STREAM_PAUSED", `stream paused: ${paused.reason}`);
      if (!STREAM_RECORD_TYPES.has(eventInput.type))
        this.#refusePastLoopLimit(cause, `an append of ${eventInput.type} to ${this.#path}`);
      const offset = throughOffset + 1;
      if (expectedOffset !== undefined && expectedOffset !== offset)
        throw codedError(
          "OFFSET_CONFLICT",
          `expected offset ${expectedOffset}, but the next offset is ${offset}`,
          { expected: expectedOffset, actual: offset },
        );
      throughOffset = offset;
      const serializedBody = JSON.stringify({ ...eventInput, createdAt });
      if (serializedBody.length > EVENT_BODY_MAX_CHARS)
        throw codedError(
          "EVENT_TOO_LARGE",
          `append: the ${JSON.stringify(eventInput.type)} event that would land at offset ${offset} serializes to ${serializedBody.length} chars, over the ${EVENT_BODY_MAX_CHARS / (1024 * 1024)} MiB ceiling — Workers RPC caps a message at 32 MiB and a read holds several copies; store the payload elsewhere and let the event name it. Nothing was appended`,
          {
            type: eventInput.type,
            offset,
            chars: serializedBody.length,
            maxChars: EVENT_BODY_MAX_CHARS,
          },
        );
      const committedEvent = { ...eventInput, offset, createdAt, path: this.#path } as StreamEvent;
      if (eventInput.idempotencyKey)
        eventsByIdempotencyKey.set(eventInput.idempotencyKey, committedEvent);
      committedEvents.push(committedEvent);
      freshEvents.push(committedEvent);
      if (committedEvent.ephemeral)
        freshEphemerals.push({ event: committedEvent, chars: serializedBody.length });
      else freshDurables.push({ event: committedEvent, serializedBody });
    }
    if (freshEvents.length === 0) return committedEvents;
    if (freshEvents.some((event) => event.type === "events.iterate.com/itx/schedule-set")) {
      const scheduledAppends = freshEvents.reduce(
        reduceScheduledAppends,
        this.#coreReducedState.schedules,
      );
      if (
        Object.keys(scheduledAppends).length > 100 ||
        JSON.stringify(
          Object.fromEntries(
            Object.entries(scheduledAppends).map(([key, { failure: _failure, ...definition }]) => [
              key,
              definition,
            ]),
          ),
        ).length >
          1024 * 1024
      )
        throw codedError(
          "SCHEDULE_LIMIT",
          "a context may retain at most 100 schedules and 1,048,576 serialized characters; cancel failed definitions before adding more",
        );
    }
    if (freshDurables.length === 0) {
      this.#highestAssignedOffset = throughOffset;
    } else {
      let reducedState = this.#coreReducedState;
      this.storage.transactionSync(() => {
        for (const { event, serializedBody } of freshDurables)
          this.storage.insertEvent(event.offset, serializedBody, event.idempotencyKey || null);
        reducedState = this.#reduceEventsIntoCoreReducedState(freshEvents, reducedState);
        this.storage.reduceCheckpoints.write(
          CoreContract.slug,
          { reducerVersion: CoreContract.version, reducedThroughOffset: throughOffset },
          reducedState,
          reducedState !== this.#coreReducedState,
        );
      });
      this.#coreReducedState = reducedState;
      this.storage.version = reducedState.version ?? 1;
      this.#coreReducedThroughOffset = throughOffset;
      this.#highestAssignedOffset = throughOffset;
      this.#highestDurableOffset = throughOffset;
    }
    for (const { event, chars } of freshEphemerals) this.#rememberEphemeral(event, chars);
    this.#resolveWaitForEventWaiters(freshEvents); // waiters first: onCommit may append again (a nested commit)
    this.#onCommit(freshEvents, afterOffset, throughOffset);
    return committedEvents;
  }

  #reduceEventsIntoCoreReducedState(events: StreamEvent[], state: CoreState): CoreState {
    return reduceCoreEventBatch(events, state, (error, event) =>
      reportIssue("stream.core-reduce", error, {
        offset: event.offset,
        type: event.type,
        path: this.#path,
      }),
    );
  }

  eventByIdempotencyKey(key: string): StreamEvent | undefined {
    const row = this.storage.readEventByIdempotencyKey(key);
    return row && this.#parseStoredEvent(row);
  }

  #parseStoredEvent(row: StoredEventRow): StreamEvent {
    let body: Omit<StreamEvent, "offset" | "path">;
    try {
      body = JSON.parse(row.body) as Omit<StreamEvent, "offset" | "path">;
    } catch (error) {
      throw codedError(
        "EVENT_UNREADABLE",
        `read: the stored body at offset ${row.offset} is not JSON (${error instanceof Error ? error.message : String(error)}) — read on from that offset to skip it`,
        { offset: row.offset },
      );
    }
    if (row.offset <= this.#legacyThrough) body.type = gadgetEventType(body.type);
    return { ...body, offset: row.offset, path: this.#path };
  }

  #mergeEphemerals(
    events: StreamEvent[],
    afterOffset: number,
    ceiling: number,
    inclusiveCeiling: boolean,
    typeSet?: ReadonlySet<string>,
  ): void {
    for (const { event } of this.#recentEphemerals) {
      if (event.offset <= afterOffset) continue;
      if (inclusiveCeiling ? event.offset > ceiling : event.offset >= ceiling) continue;
      if (typeSet && !typeSet.has(event.type)) continue;
      events.push(event);
    }
    events.sort((a, b) => a.offset - b.offset);
  }

  read(
    afterOffset = 0,
    limit = 500,
    options: ReadEventsOptions = {},
  ): StreamPage {
    validateReadOptions(options);
    limit = Math.min(Math.max(1, limit), 1000);
    const floor =
      afterOffset <= 0 && !options.allVersions
        ? (this.#coreReducedState.versionStartedAtOffset ?? 1) - 1
        : afterOffset;
    const highestDurableOffset = this.highestDurableOffset();
    const { version, versionStartedAtOffset } = this.#coreReducedState;
    const versionFields = version && version > 1 ? { version, versionStartedAtOffset } : {};

    if (options.types === undefined && options.before === undefined) {
      const { rows, nextRowDidNotFit } =
        floor >= highestDurableOffset
          ? { rows: [], nextRowDidNotFit: false }
          : this.storage.readEventPage(floor, limit, READ_PAGE_BUDGET_BYTES);
      const events = rows.map((row) => this.#parseStoredEvent(row));
      const lastOffset = events.length ? events[events.length - 1].offset : floor;
      const atHead =
        !nextRowDidNotFit && (events.length < limit || lastOffset >= highestDurableOffset);
      const scannedThroughOffset = atHead ? highestDurableOffset : lastOffset;
      if (options.includeEphemeral)
        this.#mergeEphemerals(events, floor, atHead ? Infinity : scannedThroughOffset, true);
      return { events, scannedThroughOffset, atHead, ...versionFields };
    }

    const typeSet = options.types !== undefined ? new Set(options.types) : undefined;
    const storedTypes = typeSet && (floor < this.#legacyThrough ? storageTypes(typeSet) : [...typeSet]);

    if (options.before !== undefined) {
      const upperBound = options.before === true ? highestDurableOffset + 1 : options.before;
      const atHead = options.before === true || upperBound > highestDurableOffset;
      const ephemeralCeiling = options.before === true ? Infinity : upperBound;
      if (highestDurableOffset === 0 || upperBound <= floor + 1) {
        const scannedThroughOffset =
          highestDurableOffset === 0 ? 0 : Math.min(upperBound, floor + 1);
        const events: StreamEvent[] = [];
        if (options.includeEphemeral)
          this.#mergeEphemerals(events, floor, ephemeralCeiling, false, typeSet);
        return { events, scannedThroughOffset, atHead, atStart: true, ...versionFields };
      }

      const scan = typeSet
        ? this.storage.readFilteredEventPage({
            direction: "desc",
            afterOffset: floor,
            beforeOffset: upperBound,
            limit,
            types: storedTypes!,
            terminalOffset: floor + 1,
          })
        : this.storage.readEventPageDescending(floor, upperBound, limit, READ_PAGE_BUDGET_BYTES);
      scan.rows.reverse();
      const events = scan.rows.map((row) => this.#parseStoredEvent(row));
      const atStart =
        !scan.nextRowDidNotFit &&
        !scan.stoppedBy &&
        (scan.exhausted || scan.lastScannedOffset <= floor + 1);
      const scannedThroughOffset = atStart ? floor + 1 : scan.lastScannedOffset;
      if (options.includeEphemeral)
        this.#mergeEphemerals(
          events,
          atStart ? floor : scannedThroughOffset - 1,
          ephemeralCeiling,
          false,
          typeSet,
        );
      return {
        events,
        scannedThroughOffset,
        atHead,
        atStart,
        ...(scan.stoppedBy && { stoppedBy: scan.stoppedBy }),
        ...versionFields,
      };
    }

    if (floor >= highestDurableOffset) {
      const events: StreamEvent[] = [];
      if (options.includeEphemeral)
        this.#mergeEphemerals(events, floor, Infinity, true, typeSet);
      return { events, scannedThroughOffset: highestDurableOffset, atHead: true, ...versionFields };
    }

    const scan = this.storage.readFilteredEventPage({
      direction: "asc",
      afterOffset: floor,
      beforeOffset: undefined,
      limit,
      types: storedTypes!,
      terminalOffset: highestDurableOffset,
    });
    const events = scan.rows.map((row) => this.#parseStoredEvent(row));
    const atHead =
      !scan.nextRowDidNotFit &&
      !scan.stoppedBy &&
      (scan.exhausted || scan.lastScannedOffset >= highestDurableOffset);
    const scannedThroughOffset = atHead ? highestDurableOffset : scan.lastScannedOffset;
    if (options.includeEphemeral)
      this.#mergeEphemerals(events, floor, atHead ? Infinity : scannedThroughOffset, true, typeSet);
    return {
      events,
      scannedThroughOffset,
      atHead,
      ...(scan.stoppedBy && { stoppedBy: scan.stoppedBy }),
      ...versionFields,
    };
  }

  async waitForEvent(filter: WaitForEventFilter = {}): Promise<StreamEvent> {
    const types = filter.type ? [filter.type].flat() : [];
    const payload = Object.entries(filter.payload || {});
    const matches = (event: StreamEvent) =>
      (types.length === 0 || types.includes(event.type)) &&
      payload.every(
        ([field, value]) => (event.payload as Record<string, unknown>)?.[field] === value,
      );
    const afterOffset = filter.afterOffset ?? this.highestAssignedOffset();
    const timeoutMs = Math.min(filter.timeoutMs ?? 30_000, 120_000);
    const started = Date.now();
    const replayThrough = this.highestDurableOffset();
    const timedOut = () =>
      codedError(
        "WAIT_TIMEOUT",
        `waitForEvent: no ${types.length === 0 ? "" : `${types.map((type) => `"${type}"`).join(" | ")} `}event after offset ${afterOffset} within ${timeoutMs}ms`,
      );
    let ended = false;
    let liveMatch: StreamEvent | undefined;
    const finishAtDeadline = () => {
      if (liveMatch) return liveMatch;
      throw timedOut();
    };
    let pages = 0;
    let readEvents = 0;
    let waiter!: WaitForEventWaiter;
    const waiting = new Promise<StreamEvent>((resolve, reject) => {
      waiter = {
        matches,
        afterOffset,
        resolve: (event) => {
          liveMatch = event;
          resolve(event);
        },
        reject,
        timer: setTimeout(() => {
          const at = this.#waitForEventWaiters.indexOf(waiter);
          if (at !== -1) this.#waitForEventWaiters.splice(at, 1);
          reject(timedOut());
        }, timeoutMs),
      };
      this.#waitForEventWaiters.push(waiter);
    });
    const history = (async () => {
      let cursor = afterOffset;
      while (!ended && cursor < replayThrough) {
        if (pages > 0 && Date.now() - started >= timeoutMs) return finishAtDeadline();
        const page = this.read(cursor, 500);
        pages += 1;
        readEvents += page.events.length;
        for (const event of page.events)
          if (event.offset <= replayThrough && matches(event)) return event;
        if (Date.now() - started >= timeoutMs) return finishAtDeadline();
        if (page.atHead) break;
        cursor = page.scannedThroughOffset;
        if (cursor < replayThrough) await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return undefined;
    })().finally(() => {
      if (pages > 1)
        console.info({
          event: "stream.wait-history-scanned",
          path: this.#path,
          afterOffset,
          replayThrough,
          pages,
          readEvents,
          elapsedMs: Date.now() - started,
        });
    });
    try {
      return await Promise.race([
        history.then((found) => found ?? waiting),
        waiting.then((event) => history.then((found) => found ?? event)),
      ]);
    } finally {
      ended = true;
      clearTimeout(waiter.timer);
      const at = this.#waitForEventWaiters.indexOf(waiter);
      if (at !== -1) this.#waitForEventWaiters.splice(at, 1);
    }
  }

  #resolveWaitForEventWaiters(freshEvents: StreamEvent[]): void {
    for (const event of freshEvents) {
      if (this.#waitForEventWaiters.length === 0) return;
      for (const w of [...this.#waitForEventWaiters]) {
        if (!w.matches(event) || event.offset <= w.afterOffset) continue;
        this.#waitForEventWaiters.splice(this.#waitForEventWaiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(event);
      }
    }
  }

  nextScheduledAppendAt(): number | null {
    if (this.#coreReducedState.paused) return null;
    let earliest: number | null = null;
    for (const row of Object.values(this.#coreReducedState.schedules)) {
      if (row.failure) continue;
      const at = Date.parse(row.nextAt);
      earliest = earliest === null ? at : Math.min(earliest, at);
    }
    return earliest;
  }

  pruneSettledRuns(
    input?: { afterOffset?: number; beforeOffset?: number; limit?: number; budgetMs?: number },
    readers: readonly { name: string; readThroughOffset: number }[] = [],
    now: () => number = Date.now,
  ): {
    deleted: number;
    scanned: number;
    scannedThroughOffset: number;
    atEnd: boolean;
    stoppedBy?: "time" | "size";
    safeBeforeOffset: number;
    heldBy?: string;
  } {
    const afterOffset = Math.max(0, Math.floor(input?.afterOffset ?? 0));
    const limit = Math.max(1, Math.min(1_000, Math.floor(input?.limit ?? 500)));
    const budgetMs = Math.max(
      1,
      Math.min(PRUNE_MAX_BUDGET_MS, Math.floor(input?.budgetMs ?? PRUNE_DEFAULT_BUDGET_MS)),
    );
    const head = this.highestDurableOffset();
    const checkpoint = this.storage.reduceCheckpoints.read<CoreState>(CoreContract.slug);
    const activeOffsets = Object.keys(this.#coreReducedState.scriptRuns).map(Number);
    let safeBefore = Math.max(0, head - 100);
    if (checkpoint) safeBefore = Math.min(safeBefore, checkpoint.reducedThroughOffset);
    if (input?.beforeOffset !== undefined)
      safeBefore = Math.min(safeBefore, Math.floor(input.beforeOffset));
    for (const active of activeOffsets) if (active > 0) safeBefore = Math.min(safeBefore, active);
    let heldBy: string | undefined;
    for (const reader of readers) {
      if (reader.readThroughOffset + 1 >= safeBefore) continue;
      safeBefore = Math.max(0, reader.readThroughOffset + 1);
      heldBy = reader.name;
    }
    const held = heldBy === undefined ? {} : { heldBy };
    if (safeBefore <= afterOffset) {
      return {
        deleted: 0,
        scanned: 0,
        scannedThroughOffset: afterOffset,
        atEnd: true,
        safeBeforeOffset: safeBefore,
        ...held,
      };
    }
    const result = this.storage.pruneSettledRuns({
      afterOffset,
      beforeOffset: safeBefore,
      limit,
      skipOffsets: new Set(activeOffsets),
      budgetMs,
      now,
    });
    return { ...result, safeBeforeOffset: safeBefore, ...held };
  }
}

type DurableObjectStorageSlice = {
  sql: SqlStorageHandle;
  transactionSync<T>(closure: () => T): T;
};

const WAKE_TYPE = "events.iterate.com/itx/woken";

export const PRUNED_TYPES: readonly string[] = [
  "events.iterate.com/itx/run-requested",
  "events.iterate.com/itx/run-settled",
  WAKE_TYPE,
];

function prunedTypeOf(body: string): string | undefined {
  if (!PRUNED_TYPES.some((type) => body.includes(type))) return undefined;
  let type: unknown;
  try {
    type = (JSON.parse(body) as { type?: unknown }).type;
  } catch {
    return undefined;
  }
  return PRUNED_TYPES.includes(type as string) ? (type as string) : undefined;
}

export const PRUNE_DEFAULT_BUDGET_MS = 1_000;
const PRUNE_MAX_BUDGET_MS = 5_000;
export const PRUNE_SCAN_BUDGET_CHARS = 8 * 1024 * 1024;

const EVENT_CHUNK_SIZE = 512 * 1024;

export type SubscriptionCursor = {
  confirmedOffset: number;
  attempt: number;
  nextAttemptAtMs?: number;
  resumeAppliedAtOffset?: number;
  failingOffsets?: number[];
  parkedProbes?: number;
  route?: string;
  facetCatchUpOwed?: true;
};

export type FanOutDeliveryRecord = {
  offset: number;
  attempt: number;
  nextAttemptAtMs: number | null;
  leased: boolean;
  error: string | null;
};

type StoredEventRow = { offset: number; body: string };

class StreamStorage {
  readonly #storage: DurableObjectStorageSlice;
  readonly #sql: SqlStorageHandle;
  readonly reduceCheckpoints: ReduceCheckpointTable;
  readonly incarnation: number;
  version = 1;

  readonly #deployId: string;
  #lastPage:
    | {
        afterOffset: number;
        limit: number;
        budgetBytes: number;
        page: { rows: StoredEventRow[]; nextRowDidNotFit: boolean };
      }
    | undefined;
  readonly #cursorsSoon = new Map<string, SubscriptionCursor>();
  constructor(storage: DurableObjectStorageSlice, deployId: string) {
    this.#deployId = deployId;
    this.#storage = storage;
    this.#sql = storage.sql;
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS stream_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const prior = this.#sql
      .exec<{ value: string }>("SELECT value FROM stream_meta WHERE key = 'incarnation'")
      .toArray()[0];
    if (!prior) {
      this.#sql.exec(
        `CREATE TABLE IF NOT EXISTS events (
           offset INTEGER PRIMARY KEY,
           body TEXT NOT NULL,
           idempotency_key TEXT UNIQUE
         )`,
      );
      this.#sql.exec(
        `CREATE TABLE IF NOT EXISTS event_chunks (
           offset INTEGER NOT NULL,
           chunk_index INTEGER NOT NULL,
           chunk TEXT NOT NULL,
           PRIMARY KEY (offset, chunk_index)
         )`,
      );
      this.#sql.exec(
        "CREATE TABLE IF NOT EXISTS subscription_cursors (name TEXT PRIMARY KEY, cursor TEXT NOT NULL)",
      );
      this.#sql.exec(
        `CREATE TABLE IF NOT EXISTS subscription_deliveries (
           name TEXT NOT NULL,
           offset INTEGER NOT NULL,
           attempt INTEGER NOT NULL,
           next_attempt_at_ms INTEGER,
           leased TEXT NOT NULL,
           error TEXT,
           PRIMARY KEY (name, offset)
         )`,
      );
      ReduceCheckpointTable.createTable(this.#sql);
    }
    this.reduceCheckpoints = new ReduceCheckpointTable(this.#sql, { createTable: false });
    this.incarnation = (prior ? Number(prior.value) : 0) + 1;
  }

  emptiedVersion(): number {
    const row = this.#sql
      .exec<{ value: string }>("SELECT value FROM stream_meta WHERE key = 'emptied_version'")
      .toArray()[0];
    return row ? Number(row.value) : 1;
  }

  writeEmptiedVersion(version: number): void {
    this.#sql.exec(
      "INSERT OR REPLACE INTO stream_meta (key, value) VALUES ('emptied_version', ?)",
      String(version),
    );
  }

  // Fixed high-water mark for the previous schema. Never reinterpret new
  // work as part of a historical migration, including after another restart.
  gadgetCutover(): number {
    const row = this.#sql.exec<{ value: string }>(
      "SELECT value FROM stream_meta WHERE key = 'gadget_cutover'",
    ).toArray()[0];
    if (row) return Number(row.value);
    const through = this.highestEventOffset();
    this.#sql.exec("INSERT INTO stream_meta (key, value) VALUES ('gadget_cutover', ?)", String(through));
    return through;
  }

  countIncarnation(): void {
    this.#sql.exec(
      "INSERT OR REPLACE INTO stream_meta (key, value) VALUES ('incarnation', ?)",
      String(this.incarnation),
    );
  }

  transactionSync<T>(closure: () => T): T {
    try {
      return this.#storage.transactionSync(closure);
    } catch (error) {
      this.#lastPage = undefined;
      throw error;
    }
  }

  highestEventOffset(): number {
    const row = this.#sql
      .exec<{ offset: number | null }>("SELECT MAX(offset) AS offset FROM events")
      .toArray()[0];
    return row?.offset === null || row?.offset === undefined ? 0 : Number(row.offset);
  }

  insertEvent(offset: number, serializedBody: string, idempotencyKey: string | null): void {
    this.#lastPage = undefined;
    const storedKey = idempotencyKey ? this.#keyInVersion(idempotencyKey) : null;
    if (serializedBody.length <= EVENT_CHUNK_SIZE) {
      this.#sql.exec(
        "INSERT INTO events (offset, body, idempotency_key) VALUES (?, ?, ?)",
        offset,
        serializedBody,
        storedKey,
      );
      return;
    }
    this.#sql.exec(
      "INSERT INTO events (offset, body, idempotency_key) VALUES (?, '', ?)",
      offset,
      storedKey,
    );
    for (let start = 0, idx = 0; start < serializedBody.length; idx++) {
      let end = Math.min(start + EVENT_CHUNK_SIZE, serializedBody.length);
      if (end < serializedBody.length) {
        const c = serializedBody.charCodeAt(end - 1);
        if (c >= 0xd800 && c <= 0xdbff) end -= 1;
      }
      this.#sql.exec(
        "INSERT INTO event_chunks (offset, chunk_index, chunk) VALUES (?, ?, ?)",
        offset,
        idx,
        serializedBody.slice(start, end),
      );
      start = end;
    }
  }

  readEventByIdempotencyKey(idempotencyKey: string): StoredEventRow | undefined {
    const row = this.#sql
      .exec<{ offset: number; body: string }>(
        "SELECT offset, body FROM events WHERE idempotency_key = ?",
        this.#keyInVersion(idempotencyKey),
      )
      .toArray()[0];
    if (!row) return undefined;
    const offset = Number(row.offset);
    return { offset, body: this.#reassembleBody(offset, String(row.body)) };
  }

  readEventPage(
    afterOffset: number,
    limit: number,
    budgetBytes: number,
  ): { rows: StoredEventRow[]; nextRowDidNotFit: boolean } {
    const last = this.#lastPage;
    if (
      last &&
      last.afterOffset === afterOffset &&
      last.limit === limit &&
      last.budgetBytes === budgetBytes
    )
      return { rows: [...last.page.rows], nextRowDidNotFit: last.page.nextRowDidNotFit };
    const page = this.#readEventPage(afterOffset, limit, budgetBytes);
    if (!this.#lastPage) queueMicrotask(() => (this.#lastPage = undefined));
    this.#lastPage = { afterOffset, limit, budgetBytes, page };
    return { rows: [...page.rows], nextRowDidNotFit: page.nextRowDidNotFit };
  }

  #readEventPage(
    afterOffset: number,
    limit: number,
    budgetBytes: number,
  ): { rows: StoredEventRow[]; nextRowDidNotFit: boolean } {
    const rows: StoredEventRow[] = [];
    let pageBytes = 0;
    for (const row of this.#sql.exec<{ offset: number; body: string; body_bytes: number }>(
      `SELECT offset, body,
              length(CAST(body AS BLOB)) + COALESCE((SELECT SUM(length(CAST(chunk AS BLOB)))
                FROM event_chunks WHERE event_chunks.offset = events.offset), 0) AS body_bytes
         FROM events WHERE offset > ? ORDER BY offset LIMIT ?`,
      afterOffset,
      limit,
    )) {
      if (rows.length > 0 && pageBytes + Number(row.body_bytes) > budgetBytes)
        return { rows, nextRowDidNotFit: true };
      pageBytes += Number(row.body_bytes);
      const offset = Number(row.offset);
      rows.push({ offset, body: this.#reassembleBody(offset, String(row.body)) });
    }
    return { rows, nextRowDidNotFit: false };
  }

  readEventPageDescending(
    afterOffset: number,
    beforeOffset: number,
    limit: number,
    budgetBytes: number,
  ): {
    rows: StoredEventRow[];
    lastScannedOffset: number;
    nextRowDidNotFit: boolean;
    exhausted: boolean;
    stoppedBy?: undefined;
  } {
    const rows: StoredEventRow[] = [];
    let pageBytes = 0;
    let lastScannedOffset = beforeOffset;
    for (const row of this.#sql.exec<{ offset: number; body: string; body_bytes: number }>(
      `SELECT offset, body,
              length(CAST(body AS BLOB)) + COALESCE((SELECT SUM(length(CAST(chunk AS BLOB)))
                FROM event_chunks WHERE event_chunks.offset = events.offset), 0) AS body_bytes
         FROM events WHERE offset > ? AND offset < ? ORDER BY offset DESC LIMIT ?`,
      afterOffset,
      beforeOffset,
      limit,
    )) {
      if (rows.length > 0 && pageBytes + Number(row.body_bytes) > budgetBytes)
        return { rows, lastScannedOffset, nextRowDidNotFit: true, exhausted: false };
      pageBytes += Number(row.body_bytes);
      const offset = Number(row.offset);
      rows.push({ offset, body: this.#reassembleBody(offset, String(row.body)) });
      lastScannedOffset = offset;
    }
    return { rows, lastScannedOffset, nextRowDidNotFit: false, exhausted: rows.length < limit };
  }

  readFilteredEventPage(input: {
    direction: "asc" | "desc";
    afterOffset: number;
    beforeOffset: number | undefined;
    limit: number;
    types: readonly string[];
    terminalOffset: number;
  }): {
    rows: StoredEventRow[];
    lastScannedOffset: number;
    nextRowDidNotFit: boolean;
    exhausted: boolean;
    stoppedBy?: "rows" | "size";
  } {
    const typeSet = new Set(input.types);
    const typesJson = JSON.stringify(input.types);
    const rows: StoredEventRow[] = [];
    let pageBytes = 0;
    let scannedRows = 0;
    let scannedBytes = 0;
    let cursor = input.direction === "asc" ? input.afterOffset : input.beforeOffset!;
    let lastScannedOffset = cursor;
    let nextRowDidNotFit = false;
    let exhausted = false;
    let stoppedBy: "rows" | "size" | undefined;

    while (rows.length < input.limit) {
      let inBatch = 0;
      const sqlCursor =
        input.direction === "asc"
          ? this.#sql.exec<{ offset: number; body: string | null; body_bytes: number }>(
              FILTERED_ASC_SQL,
              typesJson,
              cursor,
              READ_SCAN_BATCH_ROWS,
            )
          : this.#sql.exec<{ offset: number; body: string | null; body_bytes: number }>(
              FILTERED_DESC_SQL,
              typesJson,
              input.afterOffset,
              cursor,
              READ_SCAN_BATCH_ROWS,
            );

      for (const row of sqlCursor) {
        inBatch += 1;
        scannedRows += 1;
        const offset = Number(row.offset);
        let matchedBody: string | null = row.body === null ? null : String(row.body);
        if (matchedBody === "") {
          const full = this.#reassembleBody(offset, "");
          scannedBytes += full.length;
          let type: unknown;
          try {
            type = (JSON.parse(full) as { type?: unknown }).type;
          } catch {
            type = undefined;
          }
          matchedBody = typeof type === "string" && typeSet.has(type) ? full : null;
        } else {
          scannedBytes += Number(row.body_bytes);
        }
        if (matchedBody !== null) {
          const bodyBytes = utf8Bytes(matchedBody);
          if (rows.length > 0 && pageBytes + bodyBytes > READ_PAGE_BUDGET_BYTES) {
            nextRowDidNotFit = true;
            break;
          }
          pageBytes += bodyBytes;
          rows.push({ offset, body: matchedBody });
        }
        lastScannedOffset = offset;
        cursor = offset;
        if (rows.length >= input.limit) break;
        const reachedTerminal =
          input.direction === "asc"
            ? offset >= input.terminalOffset
            : offset <= input.terminalOffset;
        if (reachedTerminal) {
          exhausted = true;
          break;
        }
        if (scannedRows >= READ_SCAN_BUDGET_ROWS) {
          stoppedBy = "rows";
          break;
        }
        if (scannedBytes >= READ_SCAN_BUDGET_BYTES) {
          stoppedBy = "size";
          break;
        }
      }
      if (nextRowDidNotFit || stoppedBy || exhausted || rows.length >= input.limit) break;
      if (inBatch < READ_SCAN_BATCH_ROWS) {
        exhausted = true;
        break;
      }
    }
    return { rows, lastScannedOffset, nextRowDidNotFit, exhausted, stoppedBy };
  }

  pruneSettledRuns(input: {
    afterOffset: number;
    beforeOffset: number;
    limit: number;
    skipOffsets: ReadonlySet<number>;
    budgetMs: number;
    now: () => number;
  }): {
    deleted: number;
    scanned: number;
    scannedThroughOffset: number;
    atEnd: boolean;
    stoppedBy?: "time" | "size";
  } {
    const startedAt = input.now();
    const scanDeadline = startedAt + input.budgetMs / 2;
    const deadline = startedAt + input.budgetMs;
    const toDelete: number[] = [];
    let scanned = 0;
    let scannedChars = 0;
    let lastOffset = input.afterOffset;
    let stoppedBy: "time" | "size" | undefined;
    let readOnlyWake: number | undefined;
    for (const row of this.#sql.exec<{ offset: number; body: string }>(
      "SELECT offset, body FROM events WHERE offset > ? AND offset < ? ORDER BY offset ASC LIMIT ?",
      input.afterOffset,
      input.beforeOffset,
      input.limit,
    )) {
      const offset = Number(row.offset);
      scanned += 1;
      lastOffset = offset;
      let type: string | undefined;
      if (!input.skipOffsets.has(offset)) {
        const body = this.#reassembleBody(offset, String(row.body));
        scannedChars += body.length;
        type = prunedTypeOf(body);
      }
      if (type === WAKE_TYPE && readOnlyWake !== undefined) toDelete.push(readOnlyWake);
      readOnlyWake = type === WAKE_TYPE ? offset : undefined;
      if (type !== undefined && type !== WAKE_TYPE) toDelete.push(offset);
      if (scanned >= input.limit) break;
      if (scannedChars >= PRUNE_SCAN_BUDGET_CHARS) stoppedBy = "size";
      else if (input.now() >= scanDeadline) stoppedBy = "time";
      if (stoppedBy) break;
    }
    if (scanned === 0) {
      return {
        deleted: 0,
        scanned: 0,
        scannedThroughOffset: input.beforeOffset,
        atEnd: true,
      };
    }
    if (readOnlyWake !== undefined && this.#typeAfter(readOnlyWake) === WAKE_TYPE)
      toDelete.push(readOnlyWake);
    let deleted = 0;
    if (toDelete.length > 0) {
      this.#lastPage = undefined;
      this.transactionSync(() => {
        for (const offset of toDelete) {
          this.#sql.exec("DELETE FROM event_chunks WHERE offset = ?", offset);
          this.#sql.exec("DELETE FROM events WHERE offset = ?", offset);
          deleted += 1;
          if (deleted < toDelete.length && input.now() >= deadline) {
            stoppedBy = "time";
            lastOffset = offset;
            break;
          }
        }
      });
    }
    return {
      deleted,
      scanned,
      scannedThroughOffset: lastOffset,
      atEnd: !stoppedBy && scanned < input.limit,
      ...(stoppedBy && { stoppedBy }),
    };
  }

  #typeAfter(offset: number): string | undefined {
    const row = this.#sql
      .exec<{ offset: number; body: string }>(
        "SELECT offset, body FROM events WHERE offset > ? ORDER BY offset ASC LIMIT 1",
        offset,
      )
      .toArray()[0];
    return row && prunedTypeOf(this.#reassembleBody(Number(row.offset), String(row.body)));
  }

  listSubscriptionCursors(): [name: string, cursor: SubscriptionCursor][] {
    this.#writeCursorsSoon();
    return this.#sql
      .exec<{ name: string; cursor: string }>("SELECT name, cursor FROM subscription_cursors")
      .toArray()
      .map((row) => [String(row.name), JSON.parse(String(row.cursor)) as SubscriptionCursor]);
  }

  writeSubscriptionCursor(name: string, cursor: SubscriptionCursor): void {
    this.#cursorsSoon.delete(name);
    this.#sql.exec(
      "INSERT OR REPLACE INTO subscription_cursors (name, cursor) VALUES (?, ?)",
      name,
      JSON.stringify(cursor),
    );
  }

  writeSubscriptionCursorSoon(name: string, cursor: SubscriptionCursor): void {
    if (this.#cursorsSoon.size === 0) queueMicrotask(() => this.#writeCursorsSoon());
    this.#cursorsSoon.set(name, cursor);
  }

  #writeCursorsSoon(): void {
    if (this.#cursorsSoon.size === 0) return;
    const rows = [...this.#cursorsSoon].map(([name, cursor]) => [name, JSON.stringify(cursor)]);
    this.#cursorsSoon.clear();
    for (let start = 0; start < rows.length; start += CURSORS_SOON_PER_STATEMENT) {
      const part = rows.slice(start, start + CURSORS_SOON_PER_STATEMENT);
      try {
        this.#sql.exec(
          "INSERT OR REPLACE INTO subscription_cursors (name, cursor) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)",
          JSON.stringify(part),
        );
      } catch (error) {
        reportIssue("stream.cursors-soon", error, { cursors: part.length });
      }
    }
  }

  deleteSubscriptionCursor(name: string): void {
    this.#cursorsSoon.delete(name);
    this.#sql.exec("DELETE FROM subscription_cursors WHERE name = ?", name);
  }

  listSubscriptionDeliveries(): [name: string, record: FanOutDeliveryRecord][] {
    return this.#sql
      .exec<{
        name: string;
        offset: number;
        attempt: number;
        next_attempt_at_ms: number | null;
        leased: string;
        error: string | null;
      }>(
        "SELECT name, offset, attempt, next_attempt_at_ms, leased, error FROM subscription_deliveries",
      )
      .toArray()
      .map((row) => [
        String(row.name),
        {
          offset: Number(row.offset),
          attempt: Number(row.attempt),
          nextAttemptAtMs: row.next_attempt_at_ms === null ? null : Number(row.next_attempt_at_ms),
          leased: String(row.leased) === this.#deployId,
          error: row.error || null,
        },
      ]);
  }

  writeSubscriptionDelivery(name: string, record: FanOutDeliveryRecord): void {
    this.#sql.exec(
      "INSERT OR REPLACE INTO subscription_deliveries (name, offset, attempt, next_attempt_at_ms, leased, error) VALUES (?, ?, ?, ?, ?, ?)",
      name,
      record.offset,
      record.attempt,
      record.nextAttemptAtMs,
      record.leased ? this.#deployId : "",
      record.error,
    );
  }

  deleteSubscriptionDelivery(name: string, offset: number): void {
    this.#sql.exec(
      "DELETE FROM subscription_deliveries WHERE name = ? AND offset = ?",
      name,
      offset,
    );
  }

  deleteSubscriptionDeliveries(name: string): void {
    this.#sql.exec("DELETE FROM subscription_deliveries WHERE name = ?", name);
  }

  deleteEverySubscriptionRow(): void {
    this.#cursorsSoon.clear();
    this.#sql.exec("DELETE FROM subscription_cursors");
    this.#sql.exec("DELETE FROM subscription_deliveries");
  }

  #keyInVersion(idempotencyKey: string): string {
    return this.version === 1
      ? idempotencyKey
      : `${VERSION_KEY_MARK}v${this.version}${VERSION_KEY_MARK}${idempotencyKey}`;
  }

  holdsKeyWithVersionMark(): boolean {
    return (
      this.#sql
        .exec(
          "SELECT 1 FROM events WHERE idempotency_key >= ? AND idempotency_key < ? LIMIT 1",
          VERSION_KEY_MARK,
          "\u0020",
        )
        .toArray().length > 0
    );
  }

  #reassembleBody(offset: number, cell: string): string {
    if (cell !== "") return cell;
    return this.#sql
      .exec<{ chunk: string }>(
        "SELECT chunk FROM event_chunks WHERE offset = ? ORDER BY chunk_index",
        offset,
      )
      .toArray()
      .map((r) => String(r.chunk))
      .join("");
  }
}

export interface ReachableContext {
  fetch(request: Request): Promise<Response>;
  append(...events: StreamEventInput[]): Promise<StreamEvent[]>;
  read(
    afterOffset?: number,
    limit?: number,
    options?: ReadEventsOptions,
  ): Promise<StreamPage>;
  reserveSend(key: string): Promise<{ recorded?: StreamEvent; reserved: boolean }>;
  releaseSend(key: string): Promise<void>;
  sentBefore(key: string): Promise<boolean>;
  invoke(call: ItxExpressionInput, args?: unknown[], caller?: Caller): Promise<unknown>;
}
