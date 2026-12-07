// An ephemeral takes an offset but is never stored, so a later incarnation, which resumes from the
// last durable mark, may hand its offset to a durable. So `read()` never proves a scan past the
// durable mark, and nothing a reader persists can name an ephemeral's offset.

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
import { unavailableError } from "../unavailable.ts";
import { reduceScheduledAppends } from "./scheduled-appends.ts";
import { eventsOwedAtWake } from "./wake-events.ts";
import {
  CoreContract,
  STREAM_RECORD_TYPES,
  reduceCoreEventBatch,
  type CoreState,
} from "./core-processor.ts";

// In JS chars. Workers RPC caps one message at 32 MiB, and a 128 MiB isolate holds about four
// copies of a body while it reads it back.
const EVENT_BODY_MAX_CHARS = 8 * 1024 * 1024;
// In UTF-8 bytes as SQLite counts them. A page always carries at least one row.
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
// This incarnation's recent ephemerals, in serialized JS chars, oldest out first. An event over the
// whole budget is kept alone until the next arrives.
export const RECENT_EPHEMERALS_BUDGET_CHARS = 1024 * 1024;
// U+001F, a control character: the first character of every stored key of a version above 1.
const VERSION_KEY_MARK = "\u001f";

// A paused stream must still accept its own resume, record its wake, be reset and learn its children.
const PAUSE_EXEMPT_EVENT_TYPES = new Set([
  ...STREAM_RECORD_TYPES,
  "events.iterate.com/itx/paused",
  "events.iterate.com/itx/resumed",
  "events.iterate.com/itx/aborted",
  "events.iterate.com/itx/facet-aborted",
  "events.iterate.com/itx/schedule-cancelled",
  "events.iterate.com/itx/child-created",
  // the platform's record of an act that already left: a pause must not hide it, and only the
  // platform appends it (../caller.ts `PLATFORM_FACT_TYPES`)
  "events.iterate.com/itx/signed-request-sent",
]);

// In memory only. A call on an instance the platform replaced never sees the new one's appends and
// times out, so a caller that must not miss a fact waits in slices.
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
  // Asked at every wake, the birth too: each lands once (./wake-events.ts).
  wakeEvents?: () => readonly StreamEventInput[];
  // Once per offset-advancing commit, ephemerals included, after the waiters settle.
  onCommit: (freshEvents: StreamEvent[], afterOffset: number, throughOffset: number) => void;
  wakeRecordDetail?: () => Record<string, unknown>;
  // The `context.woken` log line's alone: how long the constructor held the first call.
  wakeLogDetail?: () => Record<string, unknown>;
  // A wake said with no record (`announceOwedWake`): what the record's commit would have started.
  wakeSaid?: () => void;
  cause?: () => Cause | undefined;
  // A fan-out lease names the deploy, so a lease that other code left behind is no death of its call.
  deployId?: string;
}

export class Stream {
  readonly storage: StreamStorage;
  readonly #path: string;
  readonly #birthEvents: readonly StreamEventInput[];
  readonly #wakeEvents: NonNullable<StreamDeps["wakeEvents"]>;
  readonly #onCommit: StreamDeps["onCommit"];
  readonly #wakeRecordDetail: StreamDeps["wakeRecordDetail"];
  readonly #wakeLogDetail: StreamDeps["wakeLogDetail"];
  readonly #wakeSaid: StreamDeps["wakeSaid"];
  readonly #ambientCause: StreamDeps["cause"];
  // Ephemerals included: an ephemeral-only batch advances this alone.
  #highestAssignedOffset: number;
  // The core checkpoint's offset, so there is no separate mark to write.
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
    this.#birthEvents = deps.birthEvents || [];
    this.#wakeEvents = deps.wakeEvents || (() => []);
    this.#onCommit = deps.onCommit;
    this.#wakeRecordDetail = deps.wakeRecordDetail;
    this.#wakeLogDetail = deps.wakeLogDetail;
    this.#wakeSaid = deps.wakeSaid;
    this.#ambientCause = deps.cause;
    // Read whatever version wrote it: a version bump still recovers the head.
    const checkpoint = this.storage.reduceCheckpoints.read<CoreState>(CoreContract.slug);
    // The log is the truth and the checkpoint its cache: a lost checkpoint is re-derived, never fatal.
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
      // In the DO constructor a page that did not fit the isolate would be a reboot loop.
      while (this.#coreReducedThroughOffset < this.#highestDurableOffset) {
        let page: StreamPage;
        try {
          page = this.read(this.#coreReducedThroughOffset, 500);
        } catch (error) {
          // An unreadable row must not brick the context on every wake: report it and skip it.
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
    this.storage.version = this.#coreReducedState.version ?? 1;
  }

  #wakeRecorded = false;

  // A fresh store's birth is always a call's: nothing has an alarm before it exists. A version's
  // first wake is its birth too, with its `created` on the log already.
  appendBirthRecord(cause?: Cause, wake: Wake = { cause: "call" }): void {
    const versionStart = this.atVersionStart();
    if (this.#highestDurableOffset !== 0 && !versionStart) return;
    this.#owedBirth = undefined;
    // An ephemeral that an unborn context pushed took an offset: `created` is still offset 1, which
    // a reach by id reads (iterate-context-durable-object.ts `iterateContextAddressOf`).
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

  // Nothing is on the log after this version's `created`: the version's birth record is owed
  // (`appendBirthRecord`, `appendWakeRecord`).
  atVersionStart(): boolean {
    const { versionStartedAtOffset } = this.#coreReducedState;
    return (
      versionStartedAtOffset !== undefined && this.#highestDurableOffset === versionStartedAtOffset
    );
  }

  // The next incarnation empties what the earlier version left (`owesEmptying`) and is born, so
  // nothing of this incarnation may land after the `created`: every append after it is refused,
  // as a deploy's reset refuses a call (asked again once, logged at info): the restart is meant.
  #refusalAfterNewVersion: string | undefined;

  // The version's storage still holds what the earlier version left: the marker of the emptying
  // (`StreamStorage.emptiedVersion`) is behind the state's version.
  owesEmptying(): boolean {
    return (this.#coreReducedState.version ?? 1) > this.storage.emptiedVersion();
  }

  versionEnded(): boolean {
    return this.#refusalAfterNewVersion !== undefined;
  }

  // An offset names one event of this path for ever, so the log goes on: the next version starts
  // at the `created` this appends, with an empty state (core-processor.ts).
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
    // What the version held, by name: a schedule that ends with it stays on the log.
    const held = {
      schedules: Object.keys(schedules),
      subscriptions: Object.keys(subscriptions),
      rewriteRules: Object.keys(itxExpressionRewriteRules),
    };
    // In `finally`: the state moves when the batch commits, before `onCommit`, so a hook that
    // throws after the commit still leaves the refusal in place.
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

  // Every run the last incarnation left open is settled `interrupted` in the same batch: a run is
  // never re-run.
  appendWakeRecord(wake: Wake, cause?: Cause): void {
    if (this.#wakeRecorded) return;
    // the wake has its record already, owed: the first entry names the wake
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
    // Workers Logs stamps a Durable Object's RPC call with no ray: the chain's ray joins it to the edge.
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

  // A WAKE RECORD THAT NOTHING WAITS FOR IS OWED, NOT WRITTEN, WHEN THE CALL ENTERS. A write holds
  // everything the context sends after it until the write is confirmed, the call of a facet and
  // the call's answer too: some 25 ms of the first call after a wake (measured 1 Dec 2026 on
  // iterate.com), for a record that the call does not read. So the first call's entry takes the
  // record's words and `settleOwedWakeRecord` writes them before the first durable event that
  // anything appends (`append`), so the record is still the first of its incarnation on the log.
  // A WAKE THAT ONLY READS STORES NO RECORD (6 Dec 2026: /chat held 10,406 records, 10,032 of
  // them a loaded reader's `readEvents`, each read a wake and each wake a row that the next whole
  // read read again): `announceOwedWake` says it to the context (`wakeSaid`), which gives each
  // facet row its at-head pass, and the record stays owed to the incarnation's first durable append.
  //
  // Owed only when the record is all that the wake writes. A birth, a version's start, a run to
  // settle and a host's wake event that the context has not had are written at the entry as
  // before: the call may read what they change. A facet that the birth reset is words of the
  // record alone, so it is owed with them: every wake of a context with a loaded, unclaimed facet
  // has one (each repo's, 4 Dec 2026: 43 ms of its first call).
  #owedWake: { wake: Wake; cause?: Cause } | undefined;

  /** True: the record is owed (or there already). False: the wake writes more than its record, and
   *  the caller records it now (`appendWakeRecord`). */
  oweWakeRecord(wake: Wake, cause?: Cause): boolean {
    if (this.#wakeRecorded || this.#owedWake) return true;
    if (this.#highestDurableOffset === 0 || this.atVersionStart()) return false;
    if (Object.keys(this.#coreReducedState.scriptRuns).length > 0) return false;
    // the record moves the abort's offset to where a spliced upgrade reads it (core-processor.ts)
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

  // A READ, A WAIT OR A FOLLOW OF A CONTEXT THAT WAS NEVER BORN DOES NOT BEAR IT (Jonas, 4 Dec
  // 2026: "it's a realtime event driven system"): its birth is owed, and the first batch that
  // holds a durable event writes it first. An ephemeral alone bears nothing: a follow's row is one.
  #owedBirth: { wake: Wake; cause?: Cause } | undefined;

  /** True: the store is fresh, and its birth is owed to the first durable append. */
  oweBirthRecord(wake: Wake, cause?: Cause): boolean {
    if (this.#highestDurableOffset !== 0) return false;
    this.#refuseWakePastLimit(wake, cause);
    this.#owedBirth ??= { wake, cause };
    return true;
  }

  #owedWakeAnnounced = false;

  /** Says the owed wake once, with no event: it stays owed to the first durable append. */
  announceOwedWake(): void {
    const owed = this.#owedWake;
    if (!owed || this.#owedWakeAnnounced || this.#refusalAfterNewVersion) return;
    this.#owedWakeAnnounced = true;
    this.#logWake(owed.wake, owed.cause);
    this.#wakeSaid?.();
  }

  /** Writes the owed record. Nothing after a new version: the next incarnation is born. */
  settleOwedWakeRecord(): void {
    const owed = this.#owedWake;
    if (!owed) return;
    this.#owedWake = undefined;
    if (this.#refusalAfterNewVersion) return;
    this.#writeWakeRecord(owed.wake, owed.cause);
  }

  /** This incarnation has a wake, written or owed. */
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

  /** The host's wake events that this context has not had (./wake-events.ts), appended AFTER the
   *  wake record and by themselves: a host's event that the stream refuses (a pause that came
   *  between, a payload the reducer throws on) must never fail a wake, or the context could not
   *  be reached at all, its own resume included. They go to the log as birth events do, with no
   *  `normalizeControlEvent`: a host's event that needs it must come normalized. */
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

  // Not after a new version: the refusal of a call in that one turn is no loop.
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

  // Synchronous end to end, and every refusal happens before a single write. The marks move only
  // after the transaction returns, so a throw leaves them true.
  append(...events: StreamEventInput[]): StreamEvent[] {
    if (this.#refusalAfterNewVersion)
      throw unavailableError("deploy-reset", this.#refusalAfterNewVersion);
    if (events.length === 0) return [];
    for (const event of events) {
      // oxlint-disable-next-line iterate/simple-truthiness-check -- append is the SOLE enforcement point (no boundary validator); event.type arrives from callers/the wire, so the static string type is not a runtime guarantee
      if (typeof event.type !== "string" || event.type.trim() === "")
        throw new Error("append: every event needs a non-empty type");
    }
    const durable = events.some((event) => !event.ephemeral);
    // first of its incarnation on the log, whenever it is written (`oweWakeRecord`)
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
      if (eventInput.idempotencyKey && !existingEvent) {
        const row = this.storage.readEventByIdempotencyKey(eventInput.idempotencyKey);
        if (row)
          existingEvent = {
            ...(JSON.parse(row.body) as object),
            offset: row.offset,
            path: this.#path,
          } as StreamEvent;
      }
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
      // The kernel alone writes a key with the mark of a later version (`#keyInVersion`). A key
      // that the log holds is echoed above; no new one lands.
      if (eventInput.idempotencyKey?.startsWith(VERSION_KEY_MARK))
        throw codedError(
          "INVALID_INPUT",
          "append: an idempotency key does not begin with the control character U+001F, the kernel's mark of a later version's keys",
        );
      if (paused && !PAUSE_EXEMPT_EVENT_TYPES.has(eventInput.type))
        throw codedError("STREAM_PAUSED", `stream paused: ${paused.reason}`);
      // Past the loop limit the platform's records still land.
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
      // Measured for an ephemeral too: it rides every push over the same 32 MiB RPC.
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
    // Folded here, before any write: `reduceCoreEventBatch` skips a throwing event, never refuses.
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
      // An ephemeral-only batch leaves SQLite untouched.
      this.#highestAssignedOffset = throughOffset;
    } else {
      let reducedState = this.#coreReducedState;
      this.storage.transactionSync(() => {
        for (const { event, serializedBody } of freshDurables)
          this.storage.insertEvent(event.offset, serializedBody, event.idempotencyKey || null);
        // Into a local: a failed write must leave no phantom core state in memory.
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
    // Only once the batch has landed: a refusal would leave a phantom at an offset a later batch reuses.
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

  // `scannedThroughOffset` never names an ephemeral: persist it, never an event's offset.
  // Synchronous: the stream's own single-turn scans call it inline.
  read(
    afterOffset = 0,
    limit = 500,
    options: ReadEventsOptions = {},
  ): StreamPage {
    validateReadOptions(options);
    // At most 1000: the object overhead of tiny events, which the byte budget cannot see.
    limit = Math.min(Math.max(1, limit), 1000);
    // A read from the start (a processor's catch-up, a cursor row with `afterOffset: 0`, the
    // summary) is of this version: it begins at this version's `created`. A positive `afterOffset`
    // is taken as given, whatever version it is in, since an offset names one event of the path
    // for ever: a point read answers that event, and a reader from an earlier offset reads on
    // into this version.
    const floor =
      afterOffset <= 0 && !options.allVersions
        ? (this.#coreReducedState.versionStartedAtOffset ?? 1) - 1
        : afterOffset;
    const highestDurableOffset = this.highestDurableOffset();
    const { version, versionStartedAtOffset } = this.#coreReducedState;
    const versionFields = version && version > 1 ? { version, versionStartedAtOffset } : {};

    if (options.types === undefined && options.before === undefined) {
      // No durable row is past the mark: a reader at the head asks SQLite nothing.
      const { rows, nextRowDidNotFit } =
        floor >= highestDurableOffset
          ? { rows: [], nextRowDidNotFit: false }
          : this.storage.readEventPage(floor, limit, READ_PAGE_BUDGET_BYTES);
      const events = rows.map((row) => this.#parseStoredEvent(row));
      // An exact-`limit` page whose last row is the durable mark is at the head too.
      const lastOffset = events.length ? events[events.length - 1].offset : floor;
      const atHead =
        !nextRowDidNotFit && (events.length < limit || lastOffset >= highestDurableOffset);
      const scannedThroughOffset = atHead ? highestDurableOffset : lastOffset;
      if (options.includeEphemeral)
        this.#mergeEphemerals(events, floor, atHead ? Infinity : scannedThroughOffset, true);
      return { events, scannedThroughOffset, atHead, ...versionFields };
    }

    const typeSet = options.types !== undefined ? new Set(options.types) : undefined;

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
            types: [...typeSet],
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
      types: [...typeSet!],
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
    // Register before the first yield: a live ephemeral cannot be recovered from the durable log.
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
      // Search older history until the deadline; keep a live match already received by then.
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

  // An explicit afterOffset ahead of the head must not be satisfied by an earlier fresh event.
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

  // None while paused: pause holds every scheduled append.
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

  /** Deletes old settled `itx/run-requested` and `itx/run-settled` rows (and their chunks), and
   *  each `itx/woken` whose next row is another `itx/woken` (a wake that wrote nothing, whose
   *  record `appendWakeRecord` no longer stores), in one bounded batch. Never touches offsets
   *  >= head - 100, any in-flight scriptRun, anything past the core reducer checkpoint, or
   *  anything a reader in `readers` has still to read, so MAX(offset) and live state never move
   *  and no cursor finds a row gone. `heldBy` names the reader that set the bound.
   *
   *  ONE CALL HOLDS THE CONTEXT FOR A BOUNDED TIME: it stops at `limit` rows, at `budgetMs` of the
   *  clock (`PRUNE_DEFAULT_BUDGET_MS` when not given), or at `PRUNE_SCAN_BUDGET_CHARS` of bodies
   *  read, whichever is first, and `stoppedBy` then says which. The count of characters is there
   *  because a Worker's clock stands still between calls with no I/O. A row is whole, so one call
   *  takes at least the time of its largest row. `scannedThroughOffset` is where the next call
   *  goes on. */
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

// The row's own type, never a text match alone: an event of another type may carry a pruned
// event in its payload.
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

// What one `pruneSettledRuns` call may take of the context's one thread (`Stream.pruneSettledRuns`).
export const PRUNE_DEFAULT_BUDGET_MS = 1_000;
const PRUNE_MAX_BUDGET_MS = 5_000;
export const PRUNE_SCAN_BUDGET_CHARS = 8 * 1024 * 1024;

// A SQLite TEXT cell caps around 2 MB (SQLITE_TOOBIG).
const EVENT_CHUNK_SIZE = 512 * 1024;

export type SubscriptionCursor = {
  confirmedOffset: number;
  attempt: number;
  nextAttemptAtMs?: number;
  resumeAppliedAtOffset?: number;
  failingOffsets?: number[];
  parkedProbes?: number;
  // Kept across incarnations so a re-point while the context slept is seen by the next one.
  route?: string;
  // A facet's row has a cursor only while a push to it failed: the alarm owes the facet a catch-up
  // from the log, after `confirmedOffset` (subscription-delivery.ts `#oweFacetCatchUp`).
  facetCatchUpOwed?: true;
};

export type FanOutDeliveryRecord = {
  offset: number;
  attempt: number;
  nextAttemptAtMs: number | null;
  // Stored as the deploy's id, so a lease another deploy left is none.
  leased: boolean;
  error: string | null;
};

type StoredEventRow = { offset: number; body: string };

class StreamStorage {
  readonly #storage: DurableObjectStorageSlice;
  readonly #sql: SqlStorageHandle;
  readonly reduceCheckpoints: ReduceCheckpointTable;
  readonly incarnation: number;
  // The context's version (`Stream` keeps it): an idempotency key counts within its version.
  version = 1;

  readonly #deployId: string;
  // A commit pumps every fan-out row of the context in one turn, and each reads the same page from
  // the same offset: the page is read once. Kept for the turn alone (it may be 8 MB, and many
  // objects share an isolate); any write of the log lets it go sooner.
  #lastPage:
    | {
        afterOffset: number;
        limit: number;
        budgetBytes: number;
        page: { rows: StoredEventRow[]; nextRowDidNotFit: boolean };
      }
    | undefined;
  // Cursors of rows that only moved past events they do not take: written together, in one
  // statement, after the turn (`writeSubscriptionCursorSoon`).
  readonly #cursorsSoon = new Map<string, SubscriptionCursor>();
  constructor(storage: DurableObjectStorageSlice, deployId: string) {
    this.#deployId = deployId;
    this.#storage = storage;
    this.#sql = storage.sql;
    // The other tables only on a virgin store: they are never dropped.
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

  // The version whose emptying is done (`Stream.owesEmptying`); absent: 1, which owes none.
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
      // a page read inside the transaction may hold rows that it undid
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

  // A cut never splits a surrogate pair: a lone surrogate becomes U+FFFD on the SQLite TEXT bind.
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

  // The scan ends before the deletes begin: no row is deleted under an open cursor. The scan has
  // half of the time, so the rows it finds can be deleted in the same call. Each does one row at
  // least, so a call always moves on.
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
    // a wake record, deleted once the next row is another: its incarnation wrote nothing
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
            // the rows after this one were read and are kept: the next call reads them again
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

  /** For a cursor whose loss costs a read and no delivery: a row that moved past events it does not
   *  take, and made no call. A death before the write reads those events again, and skips them
   *  again. A later write or delete of the same row's cursor takes its place. */
  writeSubscriptionCursorSoon(name: string, cursor: SubscriptionCursor): void {
    if (this.#cursorsSoon.size === 0) queueMicrotask(() => this.#writeCursorsSoon());
    this.#cursorsSoon.set(name, cursor);
  }

  #writeCursorsSoon(): void {
    if (this.#cursorsSoon.size === 0) return;
    const rows = [...this.#cursorsSoon].map(([name, cursor]) => [name, JSON.stringify(cursor)]);
    this.#cursorsSoon.clear();
    // In parts: a bound string of Durable Object SQLite is at most 8 MB, and a cursor row is some
    // hundred characters, so one part is far below it however many rows a log has.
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

  // A later version's key is stored under the mark and its version, so each key is free again in
  // the next version. No caller's key begins with the mark: `append` refuses one, and the first
  // new version refuses a log that holds one. Version 1 is stored as it is, as every log's keys
  // are that never had a second version.
  #keyInVersion(idempotencyKey: string): string {
    return this.version === 1
      ? idempotencyKey
      : `${VERSION_KEY_MARK}v${this.version}${VERSION_KEY_MARK}${idempotencyKey}`;
  }

  // In version 1 the kernel stores no key under the mark: one that the log holds is a caller's.
  holdsKeyWithVersionMark(): boolean {
    return (
      this.#sql
        .exec(
          // every key that begins with the mark: from U+001F up to, and not, U+0020
          "SELECT 1 FROM events WHERE idempotency_key >= ? AND idempotency_key < ? LIMIT 1",
          VERSION_KEY_MARK,
          "\u0020",
        )
        .toArray().length > 0
    );
  }

  // An empty cell is the chunked marker: a real body is never empty JSON.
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
