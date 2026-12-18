import type { SqlStorageValue } from "@cloudflare/workers-types";
import type { ReadEventsOptions } from "../api.ts";
import {
  applyPatch,
  codedError,
  diff,
  errorCode,
  jsonEqual,
  oneStepDeeper,
  reportIssue,
  type PatchOp,
} from "../lib.ts";
import { runCausedBy } from "../cause.ts";
import { failureKind } from "../platform-retry.ts";
import type { Principal } from "../principal.ts";
import type { Envelope } from "../signed.ts";
import { validate, type EmittedEventInput, type ProcessorContract } from "./contract.ts";

export * from "./contract.ts";

export type ProcessorStream = {
  append(...events: StreamEventInput[]): Promise<StreamEvent[]> | StreamEvent[];
  read(
    afterOffset?: number,
    limit?: number,
    options?: Pick<ReadEventsOptions, "types">,
  ): Promise<{ events: StreamEvent[]; scannedThroughOffset: number; atHead: boolean }>;
  claim(at: number | null): Promise<unknown>;
};

export const REVIVE_AFTER_MS = 20_000;
export const REVIVE_AFTER_MAX_MS = 30 * 60_000;
const MAX_DEATHS = 5;
const STARTED = "processor-work-started";
type Started = { deaths: number; codeId?: string };
export type EngineKv = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): unknown;
};

export type ScannedRange = { after: number; through: number };

export type ReduceArgs<State, Event = StreamEvent> = { event: Event; state: State };

export type ReduceRunArgs<State, Event = StreamEvent> = { events: Event[]; state: State };

export type ProcessEventArgs<
  State,
  Event = StreamEvent,
  Emitted extends StreamEventInput = StreamEventInput,
> = {
  event: Event | null;
  state: State;
  previousState: State;
  append(...events: Emitted[]): Promise<StreamEvent[]>;
  blockProcessorWhile: (work: () => Promise<unknown>) => void;
  runInBackground: (work: () => Promise<unknown>) => void;
  delivery: { caughtUp: boolean };
};

export function consumesEvent(
  consumes: readonly string[] | undefined,
  event: { type: string; ephemeral?: boolean },
): boolean {
  if (event.ephemeral) return consumes?.includes(event.type) ?? false;
  return !consumes || consumes.includes("*") || consumes.includes(event.type);
}

const unlessLoopLimit = (error: unknown): void => {
  const recorded = (error as { data?: { recorded?: boolean } } | undefined)?.data?.recorded;
  if (errorCode(error) !== "LOOP_LIMIT" || !recorded) throw error;
};

const unlessExpectedReset = (error: unknown): void => {
  if (failureKind(error) !== "deploy-reset") throw error;
};

const reducesEvent = (consumes: readonly string[], event: { type: string; ephemeral?: boolean }) =>
  event.type !== "events.iterate.com/itx/live-state-changed" && consumesEvent(consumes, event);

export abstract class StreamProcessor<State, Event extends StreamEvent = StreamEvent> {
  abstract readonly contract: ProcessorContract<State>;

  reduce(_args: ReduceArgs<State, Event>): State | null | undefined {
    return undefined;
  }

  reduceRun?(args: ReduceRunArgs<State, Event>): State | null | undefined;

  processEvent(
    _args: ProcessEventArgs<State, Event, EmittedEventInput<this["contract"]>>,
  ): undefined {}

  projectLiveState(state: State): unknown {
    return state;
  }

  idempotencyKey(key: string, event?: StreamEvent): string {
    return event ? `${this.contract.slug}/${key}@${event.offset}` : `${this.contract.slug}/${key}`;
  }
}

export class ProcessorEngine<State> {
  readonly processor: StreamProcessor<State>;
  readonly #contract: ProcessorContract<State>;
  readonly #stream: ProcessorStream;
  readonly #storage: ReduceCheckpointTable;

  #serialBatchChain = Promise.resolve();
  #reducedState: State;
  #reducedThroughOffset: number;
  #staleCheckpoint?: { reducedThroughOffset: number; state: State };
  #pushedThroughOffset?: number;
  readonly #fedByPushes: boolean;
  #headReadFromLogOffset?: number;
  readonly #waitUntilProcessedWaiters: { offset: number; resolve: () => void }[] = [];
  readonly #liveState: LiveState<unknown>;
  #backgroundWorkInFlight = 0;
  #revivesWhileBusy = 0;
  #claimChain: Promise<unknown> = Promise.resolve();
  #lastBatchAtHead = false;
  readonly #kv: EngineKv | undefined;
  readonly #codeId: string | undefined;
  #headCause: EventCause | undefined;

  constructor(
    processor: StreamProcessor<State>,
    deps: {
      stream: ProcessorStream;
      storage: ReduceCheckpointTable;
      liveStateChain?: LiveStateTable;
      fedByPushes?: boolean;
      kv?: EngineKv;
      codeId?: string;
    },
  ) {
    this.processor = processor;
    this.#contract = processor.contract;
    this.#stream = deps.stream;
    this.#storage = deps.storage;
    this.#fedByPushes = deps.fedByPushes === true;
    this.#kv = deps.kv;
    this.#codeId = deps.codeId;
    const { slug, version } = this.#contract;
    const checkpoint = this.#storage.read<State>(slug);
    if (checkpoint?.reducerVersion === version) {
      this.#reducedState = checkpoint.state ?? this.#contract.initialState();
      this.#reducedThroughOffset = checkpoint.reducedThroughOffset;
    } else {
      this.#reducedState = this.#contract.initialState();
      this.#reducedThroughOffset = 0;
      if (checkpoint)
        this.#staleCheckpoint = {
          reducedThroughOffset: checkpoint.reducedThroughOffset,
          state: checkpoint.state ?? this.#reducedState,
        };
    }
    let seed: unknown;
    try {
      seed = processor.projectLiveState(
        this.#staleCheckpoint ? this.#staleCheckpoint.state : this.#reducedState,
      );
    } catch (error) {
      reportIssue("processor.live-state", error, { slug });
      seed = undefined;
    }
    this.#liveState = new LiveState(this.#stream, slug, seed, deps.liveStateChain);
  }

  async liveSnapshot(): Promise<{ rev: number; state: unknown }> {
    if (!this.#reducedThroughPushedHead()) await this.catchUpFromLog();
    return this.#liveState.snapshot();
  }

  async liveChangesSince(rev: number): Promise<LiveStateChanges<unknown>> {
    if (!this.#reducedThroughPushedHead()) await this.catchUpFromLog();
    return this.#liveState.changesSince(rev);
  }

  publishLiveState(): void {
    let projection: unknown;
    try {
      projection = this.processor.projectLiveState(this.#reducedState);
    } catch (error) {
      reportIssue("processor.live-state", error, { slug: this.#contract.slug });
      return;
    }
    this.#liveState.set(projection);
  }

  processEventBatch(events: StreamEvent[], range: ScannedRange): Promise<void> {
    this.#pushedThroughOffset = Math.max(this.#pushedThroughOffset ?? 0, range.through);
    return this.#runOnSerialChain(async () => {
      await this.#rereduceIfVersionChanged();
      while (this.#reducedThroughOffset < range.after) {
        const after = this.#reducedThroughOffset;
        const page = await this.#stream.read(after, 500);
        if (page.scannedThroughOffset <= after) break;
        await this.#reduceAndCommitEventBatch(
          page.events.filter((event) => event.offset <= range.after),
          { after, through: Math.min(page.scannedThroughOffset, range.after) },
          false,
        );
      }
      await this.#reduceAndCommitEventBatch(events, range, true);
    });
  }

  catchUpFromLog(): Promise<void> {
    return this.#runOnSerialChain(async () => {
      await this.#rereduceIfVersionChanged();
      for (;;) {
        const after = this.#reducedThroughOffset;
        const page = await this.#stream.read(after, 500);
        if (page.scannedThroughOffset <= after) {
          if (page.atHead) this.#showHeadReadFromLog(after);
          return;
        }
        await this.#reduceAndCommitEventBatch(
          page.events,
          { after, through: page.scannedThroughOffset },
          page.atHead,
        );
        if (page.atHead) {
          this.#showHeadReadFromLog(page.scannedThroughOffset);
          return;
        }
      }
    });
  }

  #showHeadReadFromLog(reducedThroughOffset: number): void {
    if (!this.#fedByPushes) return;
    this.#headReadFromLogOffset = Math.max(this.#headReadFromLogOffset ?? 0, reducedThroughOffset);
  }

  async snapshot(): Promise<{ offset: number; state: State }> {
    if (!this.#reducedThroughPushedHead()) await this.catchUpFromLog();
    return { offset: this.#reducedThroughOffset, state: this.#reducedState };
  }

  #reducedThroughPushedHead(): boolean {
    const shownHeadOffset =
      this.#headReadFromLogOffset === undefined
        ? this.#pushedThroughOffset
        : Math.max(this.#pushedThroughOffset ?? 0, this.#headReadFromLogOffset);
    return shownHeadOffset !== undefined && this.#reducedThroughOffset >= shownHeadOffset;
  }

  waitUntilProcessed(input: { offset: number; timeoutMs?: number }): Promise<void> {
    const { offset, timeoutMs = 10_000 } = input;
    return new Promise<void>((resolve, reject) => {
      if (this.#reducedThroughOffset >= offset) return resolve();
      const waiter = {
        offset,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        this.#waitUntilProcessedWaiters.splice(this.#waitUntilProcessedWaiters.indexOf(waiter), 1);
        reject(
          new Error(
            `processor "${this.#contract.slug}" did not reach offset ${offset} in ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      this.#waitUntilProcessedWaiters.push(waiter);
      void this.catchUpFromLog().catch((error) => {
        const i = this.#waitUntilProcessedWaiters.indexOf(waiter);
        if (i === -1) return;
        this.#waitUntilProcessedWaiters.splice(i, 1);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  #runOnSerialChain(work: () => Promise<void>): Promise<void> {
    const run = this.#serialBatchChain.then(work);
    this.#serialBatchChain = run.catch(() => {});
    return run;
  }

  async #rereduceIfVersionChanged(): Promise<void> {
    if (!this.#staleCheckpoint) return;
    const { slug, version } = this.#contract;
    const target = this.#staleCheckpoint.reducedThroughOffset;
    const progressSlug = `${slug}${REREDUCE_PROGRESS_SUFFIX}`;
    const progress = this.#storage.read<State>(progressSlug);
    const resumed =
      progress?.reducerVersion === version &&
      progress.reducedThroughOffset <= target &&
      progress.state !== undefined
        ? { state: progress.state, offset: progress.reducedThroughOffset }
        : undefined;
    let state = resumed ? resumed.state : this.#contract.initialState();
    let reducedThroughOffset = resumed ? resumed.offset : 0;
    const types = this.#contract.consumes;
    const canFilter =
      Array.isArray(types) &&
      types.length > 0 &&
      types.length <= 200 &&
      types.every((t) => typeof t === "string" && t !== "*" && t.length > 0 && t.length <= 200);
    // Start with the ordinary read. SQL filtering costs more on dense histories.
    // Use it only on sparse rebuilds and resample when a filtered page fills up.
    let sparse = false;
    let savedThrough = reducedThroughOffset;
    for (let pages = 1; reducedThroughOffset < target; pages++) {
      const filtered: boolean = canFilter && sparse && target - reducedThroughOffset > 500;
      const page = await this.#stream.read(reducedThroughOffset, 500, filtered ? { types } : undefined);
      const run: StreamEvent[] = [];
      for (const event of page.events)
        if (event.offset <= target && reducesEvent(this.#contract.consumes, event)) {
          const normalized = this.#validateAndNormalize(event);
          if (normalized) run.push(normalized);
        }
      state = this.#reduceRunOrKeep(run, state);
      sparse = filtered ? page.events.length < 500 : run.length * 4 < page.events.length;
      if (page.scannedThroughOffset <= reducedThroughOffset) break;
      reducedThroughOffset = Math.min(page.scannedThroughOffset, target);
      if (
        reducedThroughOffset < target &&
        (pages >= REREDUCE_PROGRESS_PAGES || reducedThroughOffset - savedThrough >= 50_000)
      ) {
        savedThrough = reducedThroughOffset;
        pages = 0;
        this.#storage.write(
          progressSlug,
          { reducerVersion: version, reducedThroughOffset },
          state,
          true,
        );
        console.info({
          event: "processor.rereduce-progress",
          message: `re-reduce ${slug}: ${String(reducedThroughOffset)} of ${String(target)}`,
          slug,
          version,
          reducedThroughOffset,
          target,
        });
      }
    }
    this.#storage.write(
      slug,
      { reducerVersion: version, reducedThroughOffset: target },
      state,
      true,
    );
    this.#storage.delete(progressSlug);
    this.#reducedState = state;
    this.#reducedThroughOffset = target;
    this.#staleCheckpoint = undefined;
    this.publishLiveState();
    this.#resolveWaitUntilProcessedWaiters(target);
  }

  async #reduceAndCommitEventBatch(
    events: StreamEvent[],
    range: ScannedRange,
    atHead: boolean,
  ): Promise<void> {
    const reducedThroughOffsetBefore = this.#reducedThroughOffset;
    const stateBefore = this.#reducedState;
    let state = stateBefore;
    const consumableEvents = events.filter(
      (event) =>
        reducesEvent(this.#contract.consumes, event) &&
        (event.ephemeral || event.offset > reducedThroughOffsetBefore),
    );
    // A newer push announces its head before joining the serial chain. A page read or
    // earlier blocker may have yielded since this batch was selected.
    const current = () => atHead && range.through >= (this.#pushedThroughOffset ?? 0);
    let caughtUpDelivered = false;
    for (let i = 0; i < consumableEvents.length; i++) {
      const head = i === consumableEvents.length - 1 && current();
      const r = await this.#reduceAndProcessEvent(consumableEvents[i], state, head);
      state = r.state;
      if (head && r.processed) caughtUpDelivered = true;
    }
    if (!caughtUpDelivered && current())
      state = (await this.#reduceAndProcessEvent(null, state, true)).state;

    const reducedThroughOffset = Math.max(reducedThroughOffsetBefore, range.through);
    const advanced = reducedThroughOffset > reducedThroughOffsetBefore;
    const sawDurable = events.some((event) => !event.ephemeral);
    if (sawDurable && advanced)
      this.#storage.write(
        this.#contract.slug,
        { reducerVersion: this.#contract.version, reducedThroughOffset },
        state,
        state !== stateBefore,
      );
    this.#reducedState = state;
    this.#reducedThroughOffset = reducedThroughOffset;
    this.#lastBatchAtHead = current();
    this.#resolveWaitUntilProcessedWaiters(reducedThroughOffset);
    this.publishLiveState();
  }

  // Keep the cause in telemetry. Only the processor, site and input offset belong in the log.
  // A failed error handler must never feed itself. Replay uses the original key.
  async #failure(site: string, error: unknown, event: StreamEvent | null) {
    const { slug } = this.#contract;
    reportIssue(site, error, { slug, offset: event?.offset, type: event?.type });
    if (!event || event.ephemeral || event.type === "events.iterate.com/itx/error") return;
    try {
      await this.#stream.append({
        type: "events.iterate.com/itx/error",
        idempotencyKey: `processor-error/${slug}/${site}/${event.offset}`,
        payload: {
          code: "PROCESSOR_ERROR",
          message: `${slug} failed in ${site} at event ${event.offset}`,
          revision: event.offset,
        },
      });
    } catch (cause) {
      reportIssue("processor.error-append", cause, { slug, offset: event.offset });
    }
  }

  #runInBackground(work: () => Promise<unknown>, event: StreamEvent | null): void {
    this.#backgroundWorkInFlight += 1;
    if (this.#backgroundWorkInFlight === 1) {
      this.#kv?.put(STARTED, {
        deaths: this.#kv.get<Started>(STARTED)?.deaths ?? 0,
        codeId: this.#codeId,
      });
      this.#claim(REVIVE_AFTER_MS);
    }
    void work()
      .catch(unlessLoopLimit)
      .catch(unlessExpectedReset)
      .catch((error) => this.#failure("processor.background", error, event))
      .finally(() => {
        this.#backgroundWorkInFlight -= 1;
        if (this.#backgroundWorkInFlight === 0) {
          this.#revivesWhileBusy = 0;
          this.#kv?.delete(STARTED);
          this.#claim(null);
        }
      });
  }

  #claim(afterMs: number | null): void {
    const at = afterMs === null ? null : Date.now() + afterMs;
    this.#claimChain = this.#claimChain
      .then(() => this.#stream.claim(at))
      .catch((error) => reportIssue("processor.claim", error, { slug: this.#contract.slug }));
  }

  async revive(): Promise<void> {
    const started = this.#kv?.get<Started>(STARTED);
    if (started && this.#backgroundWorkInFlight === 0) {
      const deaths = started.codeId === this.#codeId ? started.deaths + 1 : 0;
      this.#kv!.put(STARTED, { deaths, codeId: this.#codeId });
      if (deaths >= MAX_DEATHS)
        throw codedError(
          "PERMANENT_FAILURE",
          `processor "${this.#contract.slug}": its work in flight died with its host ${deaths} times, so it is not started again until the processor receives an event`,
        );
    }
    this.#lastBatchAtHead = false;
    while (!this.#lastBatchAtHead) {
      // A failed ephemeral push can leave the announced offset beyond the durable
      // log forever. A stable catch-up still proves we're current. If overtaken,
      // rejoin the queue behind the push and check again within this same wake.
      const pushed = this.#pushedThroughOffset;
      await this.catchUpFromLog();
      if (this.#lastBatchAtHead) break;
      await this.#runOnSerialChain(async () => {
        if (this.#lastBatchAtHead || this.#pushedThroughOffset !== pushed) return;
        this.#reducedState = (
          await this.#reduceAndProcessEvent(null, this.#reducedState, true)
        ).state;
        this.#lastBatchAtHead = true;
        this.publishLiveState();
      });
    }
    if (this.#backgroundWorkInFlight === 0) return;
    this.#revivesWhileBusy += 1;
    this.#claim(Math.min(REVIVE_AFTER_MS * 2 ** this.#revivesWhileBusy, REVIVE_AFTER_MAX_MS));
    await this.#claimChain;
  }

  #reduceRunOrKeep(events: StreamEvent[], state: State): State {
    if (this.processor.reduceRun && events.length > 0)
      try {
        return this.processor.reduceRun({ events, state }) ?? state;
      } catch (error) {
        reportIssue("processor.reduce-run", error, {
          slug: this.#contract.slug,
          offset: events[0]!.offset,
        });
      }
    for (const event of events) state = this.#reduceOrKeep(event, state);
    return state;
  }

  #reduceOrKeep(event: StreamEvent, state: State): State {
    try {
      return this.processor.reduce({ event, state }) ?? state;
    } catch (error) {
      void this.#failure("processor.reduce", error, event);
      return state;
    }
  }

  #validateNormalizeAndReduce(
    event: StreamEvent,
    state: State,
  ): { state: State; event: StreamEvent; valid: boolean } {
    const normalized = this.#validateAndNormalize(event);
    if (!normalized) return { state, event, valid: false };
    return { state: this.#reduceOrKeep(normalized, state), event: normalized, valid: true };
  }

  #validateAndNormalize(event: StreamEvent): StreamEvent | undefined {
    const definition = this.#contract.eventDefinitionFor?.(event.type);
    if (event.ephemeral && definition && !definition.ephemeral) {
      reportIssue(
        "processor.reduce.ephemeral",
        new Error(`"${event.type}" is a durable event; an ephemeral one is not reduced`),
        { slug: this.#contract.slug, offset: event.offset, type: event.type },
      );
      return undefined;
    }
    // oxlint-disable-next-line iterate/simple-truthiness-check -- only a null/undefined payload defaults to {}; a falsy NON-object payload off the wire (0, false, "") must fail schema validation and be reported, not be folded as an empty object
    const parsed = definition && validate(definition.payloadSchema, event.payload ?? {});
    if (parsed?.issues) {
      void this.#failure("processor.reduce.payload", new Error(parsed.issues[0]?.message), event);
      return undefined;
    }
    return parsed ? { ...event, payload: parsed.value as Record<string, unknown> } : event;
  }

  async #reduceAndProcessEvent(
    event: StreamEvent | null,
    state: State,
    caughtUp: boolean,
  ): Promise<{ state: State; processed: boolean }> {
    const { slug, version, emits } = this.#contract;
    const previousState = state;
    if (event) {
      const reduced = this.#validateNormalizeAndReduce(event, state);
      if (!reduced.valid) return { state: reduced.state, processed: false };
      state = reduced.state;
      event = reduced.event;
    }
    let blockers: Promise<unknown> = Promise.resolve();
    const stamped = (emittedEvents: StreamEventInput[]): StreamEventInput[] => {
      for (const emitted of emittedEvents) {
        if (!emits.includes(emitted.type))
          throw new Error(
            `processor "${slug}" emits ${JSON.stringify(emitted.type)} without declaring it`,
          );
        emitted.source = {
          processor: {
            slug,
            version,
            ...(event && { whileProcessing: { offset: event.offset, type: event.type } }),
          },
        };
      }
      return emittedEvents;
    };
    if (event?.source?.cause)
      this.#headCause = { ...event.source.cause, parent: `${event.path}@${event.offset}` };
    const own = this.#headCause;
    const beyond = own && oneStepDeeper(own);
    const under = <T>(cause: EventCause | undefined, work: () => T): T => runCausedBy(cause, work);
    under(beyond, () =>
      this.processor.processEvent({
        event,
        state,
        previousState,
        append: async (...emittedEvents) =>
          await under(own, () => this.#stream.append(...stamped(emittedEvents))),
        blockProcessorWhile: (work) => {
          blockers = blockers.then(() => under(beyond, work)).catch(unlessLoopLimit);
        },
        runInBackground: (work) => this.#runInBackground(() => under(beyond, work), event),
        delivery: { caughtUp },
      }),
    );
    for (let awaited: Promise<unknown> | undefined; awaited !== blockers;) {
      awaited = blockers;
      await awaited;
    }
    return { state, processed: true };
  }

  #resolveWaitUntilProcessedWaiters(reducedThroughOffset: number): void {
    for (const w of this.#waitUntilProcessedWaiters.splice(0)) {
      if (reducedThroughOffset >= w.offset) w.resolve();
      else this.#waitUntilProcessedWaiters.push(w);
    }
  }
}

type EventCause = { chain: string; depth: number; at?: number; parent?: string };

export type EventPointer = { path: string; offset: number; createdAt: string; type: string };

export type EventCopiedFrom = EventPointer & { subscription: string; version?: number };

export type StreamEventInput = {
  type: string;
  payload?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  source?: {
    origin?: string;
    cause?: EventCause;
    schedule?: {
      key: string;
      scheduledAtOffset: number;
      at: string;
      definedBy?: Omit<NonNullable<StreamEventInput["source"]>, "schedule">;
    };
    processor?: {
      slug: string;
      version: string;
      whileProcessing?: { offset: number; type: string };
    };
    principal?: Principal;
    grant?: string;
    via?: { appPage: string };
    onBehalfOf?: {
      principal: Principal;
      grant?: string;
      via?: { appPage: string };
      run?: string;
      call?: string;
      turn?: string;
      session?: string;
    };
    copiedFrom?: EventCopiedFrom;
    platform?: true;
    config?: true;
    signer?: { principal: Principal; key: string; member?: boolean };
  };
  signed?: Envelope;
  idempotencyKey?: string;
  offset?: number;
  ephemeral?: true;
};

export type StreamEvent = Omit<StreamEventInput, "offset" | "source"> & {
  offset: number;
  createdAt: string;
  path: string;
  source: NonNullable<StreamEventInput["source"]> & { origin: string };
};

export function idempotencyConflictMessage(idempotencyKey: string, existingOffset: number): string {
  return `idempotency key "${idempotencyKey}" already names a different event at offset ${existingOffset}`;
}

export function sameIdempotentEvent(
  existingEvent: StreamEventInput,
  requestedEvent: StreamEventInput,
): boolean {
  return (
    existingEvent.type === requestedEvent.type &&
    jsonEqual(existingEvent.payload, requestedEvent.payload) &&
    jsonEqual(existingEvent.metadata, requestedEvent.metadata)
  );
}

export type SqlStorageHandle = {
  exec<T extends Record<string, SqlStorageValue>>(
    query: string,
    ...bindings: unknown[]
  ): Iterable<T> & { toArray(): T[] };
};

export type ReduceCheckpoint<State> = {
  reducerVersion: string;
  reducedThroughOffset: number;
  state: State | undefined;
};

const REREDUCE_PROGRESS_PAGES = 100;
const REREDUCE_PROGRESS_SUFFIX = "#rereduce";

// A checkpoint's state is a kept chain (`LiveStateTable` over its own tables): a batch writes the
// patch of its change, not the whole state again. A facet that rewrote its whole state on every
// batch took hundreds of pages a batch, and on Cloudflare a facet that took a few dozen and then
// stopped makes its context's next commit fail, the object reset (iterate/iterate#3030).
const CHECKPOINT_CHAIN = "reduce_checkpoint";

export class ReduceCheckpointTable {
  readonly #sql: SqlStorageHandle;
  #chain: LiveStateTable | undefined;
  // what the chain holds for each slug this incarnation read or wrote: the next patch's base
  readonly #kept = new Map<string, { rev: number; state: unknown; inRow?: true }>();

  constructor(sql: SqlStorageHandle, options: { createTable: boolean } = { createTable: true }) {
    this.#sql = sql;
    if (options.createTable) ReduceCheckpointTable.createTable(sql);
  }

  static createTable(sql: SqlStorageHandle): void {
    sql.exec(
      `CREATE TABLE IF NOT EXISTS reduce_checkpoints (
         slug TEXT PRIMARY KEY,
         reducer_version TEXT NOT NULL,
         reduced_through_offset INTEGER NOT NULL,
         state TEXT
       )`,
    );
  }

  read<State>(slug: string): ReduceCheckpoint<State> | undefined {
    const row = this.#sql
      .exec<{ reducer_version: string; reduced_through_offset: number; state: string | null }>(
        "SELECT reducer_version, reduced_through_offset, state FROM reduce_checkpoints WHERE slug = ?",
        slug,
      )
      .toArray()[0];
    this.#kept.delete(slug);
    if (!row) return undefined;
    // A row written before the chain holds the whole state in `state`; its next write moves it to
    // the chain. A read writes nothing: a birth reads before its facets start (facet-host.ts).
    const kept =
      row.state === null
        ? this.#chainIfMade()?.read(slug)
        : { rev: 0, state: JSON.parse(String(row.state)) as unknown, inRow: true as const };
    if (kept) this.#kept.set(slug, kept);
    return {
      reducerVersion: String(row.reducer_version),
      reducedThroughOffset: Number(row.reduced_through_offset),
      state: (kept?.state ?? undefined) as State | undefined,
    };
  }

  delete(slug: string): void {
    this.#kept.delete(slug);
    this.#chainIfMade()?.clear(slug);
    this.#sql.exec("DELETE FROM reduce_checkpoints WHERE slug = ?", slug);
  }

  write<State>(
    slug: string,
    cursor: { reducerVersion: string; reducedThroughOffset: number },
    state: State,
    stateChanged: boolean,
  ): void {
    const kept = this.#kept.get(slug);
    this.#sql.exec(
      `INSERT INTO reduce_checkpoints (slug, reducer_version, reduced_through_offset, state)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(slug) DO UPDATE SET
           reducer_version = excluded.reducer_version,
           reduced_through_offset = excluded.reduced_through_offset`,
      slug,
      cursor.reducerVersion,
      cursor.reducedThroughOffset,
    );
    if (!stateChanged && !kept?.inRow) return;
    this.#kept.delete(slug);
    const chain = (this.#chain ??= new LiveStateTable(this.#sql, CHECKPOINT_CHAIN));
    const rev = (kept?.rev ?? 0) + 1;
    let patch: PatchOp[] | undefined;
    try {
      patch = kept && !kept.inRow ? diff(kept.state, state) : undefined;
    } catch {
      patch = undefined;
    }
    const patchJson = patch && JSON.stringify(patch);
    if (patchJson && patchJson.length <= LIVE_STATE_BASE_PART_CHARS)
      chain.append(slug, rev, patchJson, state);
    else chain.rebase(slug, rev, state);
    if (kept?.inRow)
      this.#sql.exec("UPDATE reduce_checkpoints SET state = NULL WHERE slug = ?", slug);
    this.#kept.set(slug, { rev, state });
  }

  #chainIfMade(): LiveStateTable | undefined {
    if (this.#chain) return this.#chain;
    const made = this.#sql
      .exec(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        `${CHECKPOINT_CHAIN}_base`,
      )
      .toArray();
    return made.length > 0
      ? (this.#chain = new LiveStateTable(this.#sql, CHECKPOINT_CHAIN))
      : undefined;
  }
}

const LIVE_STATE_PATCH_MAX_CHARS = 1024 * 1024;

export type LiveStateSink = {
  append(event: { type: string; ephemeral?: true; payload?: Record<string, unknown> }): unknown;
};

export type LiveStateChanges<S> =
  { rev: number; from: number; patch: PatchOp[] } | { rev: number; state: S };

const newEpoch = () => Date.now() * 4096 + Math.floor(Math.random() * 4096);

const LIVE_STATE_CHAIN_MAX_CHARS = 512 * 1024;
const LIVE_STATE_BASE_PART_CHARS = 512 * 1024;

export class LiveStateTable {
  readonly #sql: SqlStorageHandle;
  readonly #base: string;
  readonly #patches: string;
  readonly #charsPastBase = new Map<string, number>();

  constructor(sql: SqlStorageHandle, tables = "live_state") {
    this.#sql = sql;
    this.#base = `${tables}_base`;
    this.#patches = `${tables}_patches`;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${this.#base} (
         key TEXT NOT NULL,
         part INTEGER NOT NULL,
         rev INTEGER NOT NULL,
         body TEXT NOT NULL,
         PRIMARY KEY (key, part)
       )`,
    );
    sql.exec(
      `CREATE TABLE IF NOT EXISTS ${this.#patches} (
         key TEXT NOT NULL,
         rev INTEGER NOT NULL,
         chars INTEGER NOT NULL,
         patch TEXT NOT NULL,
         PRIMARY KEY (key, rev)
       )`,
    );
  }

  read(key: string): { rev: number; state: unknown } | undefined {
    const parts = this.#sql
      .exec<{ rev: number; body: string }>(
        `SELECT rev, body FROM ${this.#base} WHERE key = ? ORDER BY part`,
        key,
      )
      .toArray();
    if (!parts.length) return undefined;
    const baseRev = Number(parts[0]!.rev);
    const base: unknown = JSON.parse(parts.map((part) => String(part.body)).join(""));
    const patches = this.#patchesAfter(key, baseRev);
    const rev = patches.length ? Number(patches.at(-1)!.rev) : baseRev;
    this.#charsPastBase.set(
      key,
      patches.reduce((chars, row) => chars + Number(row.chars), 0),
    );
    const ops = patches.flatMap((row) => JSON.parse(String(row.patch)) as PatchOp[]);
    return { rev, state: ops.length ? applyPatch(base, ops) : base };
  }

  append(key: string, rev: number, patchJson: string, state: unknown): void {
    this.#sql.exec(
      `INSERT OR REPLACE INTO ${this.#patches} (key, rev, chars, patch) VALUES (?, ?, ?, ?)`,
      key,
      rev,
      patchJson.length,
      patchJson,
    );
    const pastBase = this.#charsPastBase.get(key);
    if (pastBase === undefined || pastBase + patchJson.length > LIVE_STATE_CHAIN_MAX_CHARS)
      this.#writeBase(key, rev, state);
    else this.#charsPastBase.set(key, pastBase + patchJson.length);
  }

  rebase(key: string, rev: number, state: unknown): void {
    this.#sql.exec(`DELETE FROM ${this.#patches} WHERE key = ?`, key);
    this.#writeBase(key, rev, state);
  }

  clear(key: string): void {
    this.#charsPastBase.delete(key);
    this.#sql.exec(`DELETE FROM ${this.#patches} WHERE key = ?`, key);
    this.#sql.exec(`DELETE FROM ${this.#base} WHERE key = ?`, key);
  }

  since(key: string, rev: number, to: number): PatchOp[] | undefined {
    if (!(rev < to)) return undefined;
    const known = this.#sql
      .exec(
        `SELECT 1 FROM ${this.#patches} WHERE key = ?1 AND rev = ?2
         UNION ALL SELECT 1 FROM ${this.#base} WHERE key = ?1 AND rev = ?2 AND part = 0`,
        key,
        rev,
      )
      .toArray();
    const patches = this.#patchesAfter(key, rev);
    if (!known.length || Number(patches.at(-1)?.rev) !== to) return undefined;
    let chars = 0;
    for (const row of patches) chars += Number(row.chars);
    if (chars > LIVE_STATE_PATCH_MAX_CHARS) return undefined;
    return patches.flatMap((row) => JSON.parse(String(row.patch)) as PatchOp[]);
  }

  #patchesAfter(key: string, rev: number) {
    return this.#sql
      .exec<{ rev: number; chars: number; patch: string }>(
        `SELECT rev, chars, patch FROM ${this.#patches} WHERE key = ? AND rev > ? ORDER BY rev`,
        key,
        rev,
      )
      .toArray();
  }

  #writeBase(key: string, rev: number, state: unknown): void {
    const json: string | undefined = JSON.stringify(state);
    this.#sql.exec(`DELETE FROM ${this.#base} WHERE key = ?`, key);
    this.#charsPastBase.delete(key);
    if (json === undefined) {
      this.#sql.exec(`DELETE FROM ${this.#patches} WHERE key = ?`, key);
      return;
    }
    for (let at = 0, part = 0; at < json.length || part === 0; part++) {
      let end = Math.min(at + LIVE_STATE_BASE_PART_CHARS, json.length);
      const last = json.charCodeAt(end - 1);
      if (end < json.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
      this.#sql.exec(
        `INSERT INTO ${this.#base} (key, part, rev, body) VALUES (?, ?, ?, ?)`,
        key,
        part,
        rev,
        json.slice(at, end),
      );
      at = end;
    }
    this.#charsPastBase.set(key, 0);
    let chars = 0;
    for (const row of this.#sql
      .exec<{ rev: number; chars: number }>(
        `SELECT rev, chars FROM ${this.#patches} WHERE key = ? ORDER BY rev DESC`,
        key,
      )
      .toArray()) {
      chars += Number(row.chars);
      if (chars <= LIVE_STATE_CHAIN_MAX_CHARS) continue;
      this.#sql.exec(`DELETE FROM ${this.#patches} WHERE key = ? AND rev <= ?`, key, row.rev);
      break;
    }
  }
}

export class LiveState<S> {
  readonly #liveStateSink: LiveStateSink;
  readonly #liveStateKey: string;
  #state: S;
  #lastSerializedState: S;
  #liveStateRev: number;
  #liveStateDeltaAppendChain: Promise<unknown> = Promise.resolve();

  #chain: LiveStateTable | undefined;

  constructor(sink: LiveStateSink, key: string, initial: S, chain?: LiveStateTable) {
    this.#liveStateSink = sink;
    this.#liveStateKey = key;
    this.#chain = chain;
    let kept: { rev: number; state: unknown } | undefined;
    try {
      kept = chain?.read(key);
    } catch (error) {
      reportIssue("processor.live-state", error, { slug: key });
    }
    if (kept) {
      this.#state = kept.state as S;
      this.#lastSerializedState = kept.state as S;
      this.#liveStateRev = kept.rev;
      this.#move(Math.max(newEpoch(), kept.rev + 1), [], kept.state as S);
      this.set(initial);
      return;
    }
    this.#state = initial;
    this.#lastSerializedState = initial;
    this.#liveStateRev = newEpoch();
    this.#keep((kept) => kept.rebase(key, this.#liveStateRev, initial));
  }

  #keep(write: (chain: LiveStateTable) => void): void {
    if (!this.#chain) return;
    try {
      write(this.#chain);
    } catch (error) {
      reportIssue("processor.live-state", error, { slug: this.#liveStateKey });
      const chain = this.#chain;
      this.#chain = undefined;
      this.#liveStateRev = Math.max(newEpoch(), this.#liveStateRev + 1);
      try {
        chain.clear(this.#liveStateKey);
      } catch {
      }
    }
  }

  get(): S {
    return this.#state;
  }

  snapshot(): { rev: number; state: S } {
    return { rev: this.#liveStateRev, state: this.#state };
  }

  changesSince(rev: number): LiveStateChanges<S> {
    const to = this.#liveStateRev;
    if (rev === to) return { rev: to, from: rev, patch: [] };
    let patch: PatchOp[] | undefined;
    try {
      patch = this.#chain?.since(this.#liveStateKey, rev, to);
    } catch (error) {
      reportIssue("processor.live-state", error, { slug: this.#liveStateKey });
    }
    return patch ? { rev: to, from: rev, patch } : this.snapshot();
  }

  set(next: S): void {
    if (next === this.#lastSerializedState) return;
    let patch;
    try {
      patch = diff(this.#lastSerializedState, next);
    } catch {
      this.#state = next;
      this.#liveStateRev += 1;
      const base = this.#lastSerializedState;
      this.#keep((kept) => kept.rebase(this.#liveStateKey, this.#liveStateRev, base));
      return;
    }
    this.#state = next;
    this.#lastSerializedState = next;
    if (patch) this.#move(this.#liveStateRev + 1, patch, next);
  }

  #move(to: number, patch: PatchOp[], next: S): void {
    const from = this.#liveStateRev;
    this.#liveStateRev = to;
    const patchJson = JSON.stringify(patch);
    const wirePatch = patchJson.length > LIVE_STATE_PATCH_MAX_CHARS ? null : patch;
    this.#keep((kept) =>
      patchJson.length <= LIVE_STATE_BASE_PART_CHARS
        ? kept.append(this.#liveStateKey, to, patchJson, next)
        : kept.rebase(this.#liveStateKey, to, next),
    );
    const emitDelta = () =>
      this.#liveStateSink.append({
        type: "events.iterate.com/itx/live-state-changed",
        ephemeral: true,
        payload: { key: this.#liveStateKey, from, to, patch: wirePatch },
      });
    this.#liveStateDeltaAppendChain = this.#liveStateDeltaAppendChain
      .then(emitDelta)
      .catch(() => {});
  }
}
