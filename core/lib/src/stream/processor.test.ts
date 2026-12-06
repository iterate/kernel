// Executable spec for the processor layer — each block names the concurrency rule it proves.
// The in-memory stream (stream/test-support.ts) mirrors the DO's commit semantics: one shared
// offset sequence (ephemerals consume offsets but never land in the log), the scanned-offset-range
// proof on both pushes and reads, and a fire-and-forget push to every registered engine after
// each append. Every processor here is the PURE author class (`new X()` — no stream, no storage);
// a `ProcessorEngine` drives it, and a test keeps the author handle where it reads a field. The
// rule-by-rule spec under slow blockers, failing batches and version bumps is
// processor-rules.test.ts.
import { expect, test, vi } from "vitest";
import { z } from "zod";
import { applyPatch, codedError, errorCode, type PatchOp } from "../lib.ts";
import { createLiveStateStore } from "../client/live-state.ts";
import {
  defineProcessorContract,
  type StreamEvent,
  consumesEvent,
  ProcessorEngine,
  StreamProcessor,
  type ProcessEventArgs,
  type ReduceArgs,
  sameIdempotentEvent,
  LiveState,
  LiveStateTable,
  ReduceCheckpointTable,
  type ScannedRange,
  type StreamEventInput,
} from "./processor.ts";
import {
  committedEvent,
  memoryStorage,
  memoryStream,
  nodeSqliteDurableObjectStorage,
  settle,
} from "./test-support.ts";

// ── contract ──

test("contract: stateSchema must default {} (initial state rule)", () => {
  expect(() =>
    defineProcessorContract({
      slug: "bad",
      version: "1",
      description: "",
      stateSchema: z.object({ required: z.string() }),
      consumes: [],
      emits: [],
    }),
  ).toThrow(/parse \{\}/);
});

test("contract: two deps declaring the same event type is rejected", () => {
  const dep = (slug: string, schema: z.ZodType) =>
    defineProcessorContract({
      slug,
      version: "1",
      description: "",
      stateSchema: z.object({}),
      events: { "demo/shared": { description: slug, payloadSchema: schema } },
      consumes: [],
      emits: [],
    });
  // Two deps own "demo/shared" with different payloads: `resolve` would pick one while
  // ConsumedEvent's union includes both — a mismatch the definition must refuse up front.
  expect(() =>
    defineProcessorContract({
      slug: "consumer",
      version: "1",
      description: "",
      stateSchema: z.object({}),
      processorDeps: [
        dep("dep-a", z.object({ a: z.string() })),
        dep("dep-b", z.object({ b: z.number() })),
      ],
      consumes: ["demo/shared"],
      emits: [],
    }),
  ).toThrow(/declared by two deps/);
});

// ── consumesEvent — THE ONE consumes rule (engine, delivery loop, inline reduces) ──

test('consumesEvent: "*" delivers every durable event but NEVER sweeps ephemerals', () => {
  expect(consumesEvent(["*"], { type: "a" })).toBe(true);
  expect(consumesEvent(["*"], { type: "b" })).toBe(true);
  expect(consumesEvent(["*"], { type: "eph", ephemeral: true })).toBe(false);
});

test("consumesEvent: undefined consumes = every durable event, no ephemerals (a subscriber's default)", () => {
  expect(consumesEvent(undefined, { type: "a" })).toBe(true);
  expect(consumesEvent(undefined, { type: "eph", ephemeral: true })).toBe(false);
});

test("consumesEvent: a NAMED type opts that type in, INCLUDING when ephemeral", () => {
  expect(consumesEvent(["eph"], { type: "eph", ephemeral: true })).toBe(true);
  expect(consumesEvent(["eph"], { type: "other", ephemeral: true })).toBe(false);
  expect(consumesEvent(["a"], { type: "a" })).toBe(true);
  expect(consumesEvent(["a"], { type: "b" })).toBe(false);
});

test("consumesEvent: a live-state delta is an ephemeral like any other here: never swept by default or '*', delivered when NAMED", () => {
  // (That no PROCESSOR may reduce a delta is the engine's `reducesEvent`, not this rule: a
  // SUBSCRIPTION names the type to watch live state.)
  expect(
    consumesEvent(undefined, {
      type: "events.iterate.com/itx/live-state-changed",
      ephemeral: true,
    }),
  ).toBe(false);
  expect(
    consumesEvent(["*"], { type: "events.iterate.com/itx/live-state-changed", ephemeral: true }),
  ).toBe(false);
  expect(
    consumesEvent(["events.iterate.com/itx/live-state-changed"], {
      type: "events.iterate.com/itx/live-state-changed",
      ephemeral: true,
    }),
  ).toBe(true);
});

// ── the concurrency contract ──

test("redelivery dedupes against the persisted cursor", async () => {
  const { engine, processor, tick } = setup();
  tick();
  await engine.catchUpFromLog();
  await engine.catchUpFromLog(); // nothing new — no re-processing
  expect(processor.trace.filter((t) => t === "start 1")).toHaveLength(1);
});

test("a gapped push triggers repair from the own cursor (nothing skipped)", async () => {
  const mem = memoryStream();
  mem.stream.append({ type: "events.iterate.com/test/counter-ticked" }); // history
  const storage = memoryStorage();
  const late = new CounterProcessor();
  mem.engines.push(new ProcessorEngine(late, { stream: mem.stream, storage })); // registered AFTER history exists
  mem.stream.append({ type: "events.iterate.com/test/counter-ticked" }); // gapped push
  await settle();
  expect(late.trace.filter((t) => t.startsWith("start"))).toEqual(["start 1", "start 2"]);
  expect(mem.reads).toBeGreaterThan(0); // repair read the gap
});

test("ephemeral events: shared offsets; named-type opt-in; '*' never sweeps; zero persists for ephemeral-only scannedOffsetRanges", async () => {
  const mem = memoryStream();
  const ephStorage = memoryStorage();
  const starStorage = memoryStorage();
  const eph = new ProcessorEngine(new EphProcessor(), {
    stream: mem.stream,
    storage: ephStorage,
  });
  const star = new ProcessorEngine(new StarProcessor(), {
    stream: mem.stream,
    storage: starStorage,
  });
  mem.engines.push(eph, star);

  mem.stream.append({ type: "loud" }); // offset 1, durable
  await settle();
  const ephWrites = ephStorage.writes;
  const starWrites = starStorage.writes;

  mem.stream.append({ type: "chunk", ephemeral: true }); // offset 2, ephemeral
  mem.stream.append({ type: "chunk", ephemeral: true }); // offset 3
  await settle();
  // the NAMED consumer reduced both ephemerals in memory…
  expect(await eph.snapshot()).toMatchObject({ state: { seen: ["loud@1", "chunk@2", "chunk@3"] } });
  // …the "*" consumer saw neither…
  expect(await star.snapshot()).toMatchObject({ state: { seen: ["loud@1"] } });
  // …and the ephemeral-only scannedOffsetRanges persisted NOTHING for either.
  expect(ephStorage).toMatchObject({ writes: ephWrites });
  expect(starStorage).toMatchObject({ writes: starWrites });

  mem.stream.append({ type: "loud" }); // offset 4 — durable, AFTER the gap
  await settle();
  expect(await star.snapshot()).toMatchObject({ state: { seen: ["loud@1", "loud@4"] } }); // holes invisible
});

test("version bump re-reduces via reduce only — effects never re-run", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  const make = (version: string, effects: string[]) => {
    const Contract = defineProcessorContract({
      slug: "reduce",
      version,
      description: "",
      stateSchema: z.object({ n: z.number().default(0) }),
      consumes: ["events.iterate.com/test/counter-ticked"],
      emits: [],
    });
    return new ProcessorEngine(
      new (class extends StreamProcessor<{ n: number }> {
        readonly contract = Contract;
        override reduce({ state }: ReduceArgs<{ n: number }>) {
          return { n: state.n + 1 };
        }
        override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
          if (args.event) effects.push(`effect ${args.event.offset}`);
        }
      })(),
      { stream: mem.stream, storage },
    );
  };
  const effects: string[] = [];
  const p1 = make("1.0.0", effects);
  mem.stream.append(
    { type: "events.iterate.com/test/counter-ticked" },
    { type: "events.iterate.com/test/counter-ticked" },
  );
  await p1.catchUpFromLog();
  expect(effects).toHaveLength(2);
  // new incarnation with a bumped contract version: re-reduce, but NO new effects for old events
  const p2 = make("2.0.0", effects);
  expect(await p2.snapshot()).toMatchObject({ state: { n: 2 } }); // re-reduced
  expect(effects).toHaveLength(2); // side effects did NOT re-run
});

// ── emit rules + idempotency ──

test("undeclared emit throws", async () => {
  const mem = memoryStream();
  const Contract = defineProcessorContract({
    slug: "rogue",
    version: "1",
    description: "",
    stateSchema: z.object({}),
    consumes: ["e"],
    emits: [],
  });
  class RogueProcessor extends StreamProcessor<object> {
    readonly contract = Contract;
    override processEvent(args: ProcessEventArgs<object>): undefined {
      if (args.event) args.blockProcessorWhile(() => args.append({ type: "not-declared" }));
    }
  }
  const rogue = new ProcessorEngine(new RogueProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.stream.append({ type: "e" });
  await expect(rogue.catchUpFromLog()).rejects.toThrow(/without declaring/);
});

test("live state: a reduce that changes the projection emits ONE ephemeral change event carrying the patch", async () => {
  const mem = memoryStream();
  const p = new ProcessorEngine(new TallyProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.engines.push(p);
  mem.stream.append({ type: "tick" });
  await settle();
  expect(changes(mem)).toHaveLength(1); // ONE change event per changed scannedOffsetRange, not per event
  const [c] = changes(mem);
  expect(c).toMatchObject({
    ephemeral: true,
    payload: { key: "tally", patch: [{ op: "replace", path: "/count", value: 1 }] },
  });
});

test("live state: revisions chain: each emission's `from` equals the previous emission's `to`", async () => {
  const mem = memoryStream();
  const p = new ProcessorEngine(new TallyProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.engines.push(p);
  mem.stream.append({ type: "tick" });
  await settle();
  mem.stream.append({ type: "other" }); // not consumed — a silent batch
  await settle();
  mem.stream.append({ type: "tick" });
  await settle();
  const [c1, c2] = changes(mem).map((e) => e.payload as { from: number; to: number });
  expect(c2).toMatchObject({ from: c1.to }); // the silent batch did NOT break the chain
});

test("liveSnapshot() mints the rev the next emission chains from ({rev,state} atomically)", async () => {
  const mem = memoryStream();
  const p = new ProcessorEngine(new TallyProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.engines.push(p);
  mem.stream.append({ type: "other" }); // advance the cursor, no projection change
  await settle();
  const seed = await p.liveSnapshot();
  expect(seed).toEqual(expect.objectContaining({ state: { count: 0 } })); // exactly the projection: `secret` never leaks
  mem.stream.append({ type: "tick" });
  await settle();
  const [c] = changes(mem).map((e) => e.payload as { from: number });
  expect(c).toMatchObject({ from: seed.rev }); // seed → first patch, no re-seed needed
});

test("the loop guard: a processor's reduce never sees a live-state delta, even when its contract names the type", async () => {
  // The refusal lives in the ENGINE (`reducesEvent`), not in `consumesEvent`: naming
  // `events.iterate.com/itx/live-state-changed` in a SUBSCRIPTION's `consumes` is how a live tab
  // receives deltas, so `consumesEvent` says yes to a named delta — and the engine still never
  // reduces one (a delta feeding a reduce is the feedback-loop class, made unspellable here).
  const contract3 = defineProcessorContract({
    slug: "sneaky",
    version: "1.0.0",
    description: "tries to consume the platform live-state type",
    stateSchema: z.object({ seen: z.number().default(0) }),
    consumes: ["*", "events.iterate.com/itx/live-state-changed"],
    emits: [],
  });
  class SneakyProcessor extends StreamProcessor<z.infer<typeof contract3.stateSchema>> {
    contract = contract3;
    reduce({ state }: ReduceArgs<z.infer<typeof contract3.stateSchema>>) {
      return { seen: state.seen + 1 };
    }
    // Opt out of its OWN live-state emit so the assertion counts only tally's change event — the
    // point here is that SneakyProcessor never CONSUMES a change event (the loop guard), not what it emits.
    override projectLiveState() {
      return null;
    }
  }
  const mem = memoryStream();
  const tally = new ProcessorEngine(new TallyProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  const sneaky = new ProcessorEngine(new SneakyProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.engines.push(tally, sneaky);
  mem.stream.append({ type: "tick" }); // tally emits a change event
  await settle();
  expect(changes(mem)).toHaveLength(1);
  expect(await sneaky.snapshot()).toMatchObject({ state: { seen: 1 } }); // the tick — NOT the change event
});

// ── the two-class shape: the author class stands alone; the engine re-projects after every batch ──

test("payload key ORDER is insignificant — a reordered retry is the same event", () => {
  expect(
    sameIdempotentEvent(
      { type: "j", payload: { a: 1, b: { c: 2, d: 3 } } },
      { type: "j", payload: { b: { d: 3, c: 2 }, a: 1 } },
    ),
  ).toBe(true);
});

test("differing metadata makes it a DIFFERENT event (conflict, not dedupe)", () => {
  expect(
    sameIdempotentEvent(
      { type: "j", payload: { x: 1 }, metadata: { trace: "a" } },
      { type: "j", payload: { x: 1 }, metadata: { trace: "b" } },
    ),
  ).toBe(false);
});

test("payload validation: a valid payload folds; a malformed one is skipped, leaving reduced state schema-valid", async () => {
  const mem = memoryStream();
  const p = new ProcessorEngine(new GuardedProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.engines.push(p);
  mem.stream.append({ type: "demo/set", payload: { n: 5 } });
  await settle();
  expect(await p.snapshot()).toMatchObject({ state: { last: 5 } });

  mem.stream.append({ type: "demo/set", payload: { n: "not-a-number" } }); // malformed: n is a string
  await settle();
  // Skipped — reduced state keeps the last valid value and still parses against its own schema.
  const { state } = await p.snapshot();
  expect(state).toEqual({ last: 5 });
  expect(GuardedContract.stateSchema.safeParse(state)).toMatchObject({ success: true });
});

test("the reducer receives the schema's z.output (coercions applied), not the raw appended payload", async () => {
  const coerceContract = defineProcessorContract({
    slug: "coerce-payload",
    version: "1",
    description: "sums a coerced n",
    stateSchema: z.object({ sum: z.number().default(0) }),
    events: {
      "demo/add": { description: "add n", payloadSchema: z.object({ n: z.coerce.number() }) },
    },
    consumes: ["demo/add"],
    emits: [],
  });
  class CoerceProcessor extends StreamProcessor<z.infer<typeof coerceContract.stateSchema>> {
    contract = coerceContract;
    reduce({ event, state }: ReduceArgs<z.infer<typeof coerceContract.stateSchema>>) {
      // The engine normalizes the payload to z.output, so `n` is a NUMBER here even for `"2"`.
      if (event.type === "demo/add") return { sum: state.sum + (event.payload as { n: number }).n };
      return undefined;
    }
  }
  const mem = memoryStream();
  const p = new ProcessorEngine(new CoerceProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.engines.push(p);
  mem.stream.append({ type: "demo/add", payload: { n: "2" } }); // a numeric STRING
  mem.stream.append({ type: "demo/add", payload: { n: 3 } });
  await settle();
  // Normalized: 0 + 2 + 3 = 5. Without normalization, "2" would concat to "02" then "023".
  expect(await p.snapshot()).toMatchObject({ state: { sum: 5 } });
});

test("an ephemeral event of a type the contract defines durable is neither reduced nor processed; a type defined ephemeral, or not defined, is", async () => {
  const contract = defineProcessorContract({
    slug: "ephemeral-of-durable",
    version: "1",
    description: "records the types its reduce and its effect hook see",
    stateSchema: z.object({ reduced: z.array(z.string()).default([]) }),
    events: {
      "demo/durable": { description: "a durable event", payloadSchema: z.object({}) },
      "demo/frame": {
        description: "an ephemeral event",
        payloadSchema: z.object({}),
        ephemeral: true,
      },
    },
    // Each type is named, so delivery hands the engine its ephemerals; "demo/undefined" has no definition.
    consumes: ["demo/durable", "demo/frame", "demo/undefined"],
    emits: [],
  });
  const effects: string[] = [];
  class P extends StreamProcessor<z.infer<typeof contract.stateSchema>> {
    contract = contract;
    reduce({ event, state }: ReduceArgs<z.infer<typeof contract.stateSchema>>) {
      return {
        reduced: [...state.reduced, `${event.type}${event.ephemeral ? " (ephemeral)" : ""}`],
      };
    }
    override processEvent({
      event,
    }: ProcessEventArgs<z.infer<typeof contract.stateSchema>>): undefined {
      if (event) effects.push(`${event.type}${event.ephemeral ? " (ephemeral)" : ""}`);
    }
  }
  const issues = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const mem = memoryStream();
    const p = new ProcessorEngine(new P(), { stream: mem.stream, storage: memoryStorage() });
    mem.engines.push(p);
    mem.stream.append({ type: "demo/durable", ephemeral: true }); // an untyped append made it ephemeral
    mem.stream.append({ type: "demo/frame", ephemeral: true });
    mem.stream.append({ type: "demo/undefined", ephemeral: true });
    mem.stream.append({ type: "demo/durable" });
    await settle();
    const seen = ["demo/frame (ephemeral)", "demo/undefined (ephemeral)", "demo/durable"];
    expect(effects).toEqual(seen);
    expect(await p.snapshot()).toMatchObject({ state: { reduced: seen } });
    expect(issues).toHaveBeenCalledTimes(1);
    expect(issues.mock.calls[0]![0]).toMatchObject({
      failureSite: "processor.reduce.ephemeral",
      type: "demo/durable",
    });
  } finally {
    issues.mockRestore();
  }
});

const CounterContract = defineProcessorContract({
  slug: "counter",
  version: "1.0.0",
  description: "counts ticks; emits a milestone every 3",
  stateSchema: z.object({ ticks: z.number().default(0) }),
  consumes: ["events.iterate.com/test/counter-ticked"],
  emits: ["events.iterate.com/test/counter-milestone-reached"],
});

class CounterProcessor extends StreamProcessor<{ ticks: number }> {
  readonly contract = CounterContract;
  readonly trace: string[] = [];

  override reduce({ event, state }: ReduceArgs<{ ticks: number }>) {
    if (event.type !== "events.iterate.com/test/counter-ticked") return undefined;
    return { ticks: state.ticks + 1 };
  }

  override processEvent(args: ProcessEventArgs<{ ticks: number }>): undefined {
    if (args.event === null) {
      this.trace.push(`at-head ticks=${args.state.ticks}`);
      return;
    }
    const offset = args.event.offset;
    this.trace.push(`start ${offset}`);
    args.blockProcessorWhile(async () => {
      await new Promise((r) => setTimeout(r, 5)); // slow on purpose: proves the barrier
      this.trace.push(`blocked-done ${offset}`);
    });
    if (args.state.ticks % 3 === 0)
      args.blockProcessorWhile(() =>
        args.append({
          type: "events.iterate.com/test/counter-milestone-reached",
          payload: { at: args.state.ticks },
          idempotencyKey: this.idempotencyKey(`milestone-${args.state.ticks}`),
        }),
      );
  }
}

function setup() {
  const mem = memoryStream();
  const storage = memoryStorage();
  const processor = new CounterProcessor();
  const engine = new ProcessorEngine(processor, { stream: mem.stream, storage });
  mem.engines.push(engine);
  return {
    ...mem,
    storage,
    processor, // the author instance — `trace` lives here
    engine, // drives it: wake / snapshot / processEventBatch
    tick: () => commit(mem, { type: "events.iterate.com/test/counter-ticked" })[0],
  };
}

// ── the at-head pass is tied to the SHOWN head ──

const CaughtUpContract = defineProcessorContract({
  slug: "caughtup-probe",
  version: "1.0.0",
  description: "counts delivery.caughtUp firings — the at-head-pass probe",
  stateSchema: z.object({ n: z.number().default(0) }),
  consumes: ["*"],
  emits: [],
});
class CaughtUpProbeProcessor extends StreamProcessor<{ n: number }> {
  readonly contract = CaughtUpContract;
  caughtUps = 0;
  override reduce({ state }: ReduceArgs<{ n: number }>) {
    return { n: state.n + 1 };
  }
  override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
    if (args.delivery.caughtUp) this.caughtUps++;
  }
}
/** A probe over a stream with nothing to read; `readFails` makes every self-pull reject. Returns
 *  the author (`probe`, for its counter) and the engine that drives it. */
function caughtUpProbe(readFails?: Error) {
  const probe = new CaughtUpProbeProcessor();
  const engine = new ProcessorEngine(probe, {
    stream: {
      append: () => [],
      read: () =>
        readFails
          ? Promise.reject(readFails)
          : Promise.resolve({ events: [], scannedThroughOffset: 0, atHead: true }),
      claim: () => Promise.reject(new Error("the probe runs no background work")),
    },
    storage: memoryStorage(),
  });
  return { probe, engine };
}

// ── the read verbs' suite: a ledger processor, pushed the way a row of its context pushes it ──

const LedgerContract = defineProcessorContract({
  slug: "ledger",
  version: "1",
  description: "the offsets of the `counted` events it reduced — what a read must hold",
  stateSchema: z.object({ counted: z.array(z.number()).default([]) }),
  consumes: ["counted"],
  emits: [],
});
class LedgerProcessor extends StreamProcessor<{ counted: number[] }> {
  readonly contract = LedgerContract;
  /** Offsets whose batch blocks for 20 ms: a push still in flight when the next commit lands. */
  readonly #slowOffsets: readonly number[];
  constructor(slowOffsets: readonly number[] = []) {
    super();
    this.#slowOffsets = slowOffsets;
  }
  override reduce({ event, state }: ReduceArgs<{ counted: number[] }>) {
    return { counted: [...state.counted, event.offset] };
  }
  override processEvent(args: ProcessEventArgs<{ counted: number[] }>): undefined {
    if (args.event && this.#slowOffsets.includes(args.event.offset))
      args.blockProcessorWhile(() => new Promise((resolve) => setTimeout(resolve, 20)));
  }
}

/** A LedgerProcessor's engine over a fresh stream and storage — `history` committed before it
 *  exists (nothing pushes it that) — and, with `pushedByARow`, pushed as a row pushes it. */
function ledger(options: {
  fedByPushes: boolean;
  pushedByARow: boolean;
  slowOffsets?: number[];
  history?: StreamEventInput[];
}) {
  const mem = memoryStream();
  if (options.history) mem.stream.append(...options.history);
  const engine = new ProcessorEngine(new LedgerProcessor(options.slowOffsets), {
    stream: mem.stream,
    storage: memoryStorage(),
    fedByPushes: options.fedByPushes,
  });
  if (options.pushedByARow) pushedByARow(mem, engine, LedgerContract.consumes);
  return { mem, engine };
}

/** A subscription row pushing `engine`, as the context's delivery loop does (os
 *  subscription-delivery.ts): a commit is pushed only when it carries an event the row consumes, its
 *  range opening where the row's last push closed (a skipped commit rides inside the next range),
 *  and one push at a time — a push waits in the row's queue until the one ahead of it settled. The
 *  loop queues a push in the commit's own turn, so a push behind nothing reaches the facet before
 *  the appender hears back; that is modelled by sending it at once. `unsubscribe()` ends the row's
 *  pushes (the incarnation it fed is gone). */
function pushedByARow<State>(
  mem: ReturnType<typeof memoryStream>,
  engine: ProcessorEngine<State>,
  consumes: readonly string[],
) {
  let subscribed = true;
  let lastDeliveredThroughOffset: number | undefined;
  let pushesOutstanding = 0;
  let queueTail: Promise<unknown> = Promise.resolve();
  const pump = {
    processEventBatch(events: StreamEvent[], range: ScannedRange): Promise<void> {
      const consumed = events.filter((event) => consumesEvent(consumes, event));
      if (!subscribed || consumed.length === 0) return Promise.resolve();
      const pushRange = {
        after: lastDeliveredThroughOffset ?? range.after,
        through: range.through,
      };
      lastDeliveredThroughOffset = range.through;
      pushesOutstanding++;
      const send = () =>
        engine
          .processEventBatch(consumed, pushRange)
          .catch(() => {})
          .finally(() => pushesOutstanding--);
      queueTail = pushesOutstanding === 1 ? send() : queueTail.then(send);
      return Promise.resolve();
    },
  };
  // The pump only needs `processEventBatch` (test-support.ts `engines`).
  mem.engines.push(pump as unknown as ProcessorEngine<unknown>);
  return {
    unsubscribe: () => {
      subscribed = false;
    },
  };
}

// ── the ephemeral-events suite's processors ──

const EphContract = defineProcessorContract({
  slug: "eph",
  version: "1",
  description: "",
  stateSchema: z.object({ seen: z.array(z.string()).default([]) }),
  consumes: ["loud", "chunk"], // "chunk" arrives ephemeral — NAMED, so it is consumed
  emits: [],
});
class EphProcessor extends StreamProcessor<{ seen: string[] }> {
  readonly contract = EphContract;
  override reduce({ event, state }: ReduceArgs<{ seen: string[] }>) {
    return { seen: [...state.seen, `${event.type}@${event.offset}`] };
  }
  // This suite asserts exact offsets; opt out of the default live-state emit (a constant projection
  // never diffs) so its ephemeral deltas don't consume offsets under test.
  override projectLiveState() {
    return null;
  }
}
const StarContract = defineProcessorContract({
  slug: "star",
  version: "1",
  description: "",
  stateSchema: z.object({ seen: z.array(z.string()).default([]) }),
  consumes: ["*"], // star NEVER sweeps ephemerals
  emits: [],
});
class StarProcessor extends StreamProcessor<{ seen: string[] }> {
  readonly contract = StarContract;
  override reduce({ event, state }: ReduceArgs<{ seen: string[] }>) {
    return { seen: [...state.seen, `${event.type}@${event.offset}`] };
  }
  override projectLiveState() {
    return null;
  }
}

// ── the live-state suite's processor and its change-event reader ──

const TallyContract = defineProcessorContract({
  slug: "tally",
  version: "1.0.0",
  description: "counts events; minds a trimmed live shape",
  stateSchema: z.object({ count: z.number().default(0), secret: z.string().default("hidden") }),
  consumes: ["tick"],
  emits: [],
});
class TallyProcessor extends StreamProcessor<z.infer<typeof TallyContract.stateSchema>> {
  contract = TallyContract;
  reduce({ event, state }: ReduceArgs<z.infer<typeof TallyContract.stateSchema>>) {
    if (event.type === "tick") return { ...state, count: state.count + 1 };
    return undefined;
  }
  projectLiveState(state: z.infer<typeof TallyContract.stateSchema>) {
    return { count: state.count }; // the projection REDACTS — diffs never see `secret`
  }
}

function changes(mem: ReturnType<typeof memoryStream>) {
  return mem.pushedEvents.filter((e) => e.type === "events.iterate.com/itx/live-state-changed");
}

// ── the persisted cursor across evictions and version bumps; the barrier's failure modes ──

/** Reduces ticks AND records an effect per consumed event — the two things a re-reduce and an
 *  eviction must treat differently (state is rebuilt from the log; effects never re-run). */
function CountContract(version: string) {
  return defineProcessorContract({
    slug: "count",
    version,
    description: "counts ticks, records an effect per consumed event",
    stateSchema: z.object({ ticks: z.number().default(0) }),
    consumes: ["tick"],
    emits: [],
  });
}
class CountProcessor extends StreamProcessor<{ ticks: number }> {
  readonly contract: ReturnType<typeof CountContract>;
  readonly effects: number[] = []; // offsets whose processEvent fired
  constructor(version = "1.0.0") {
    super();
    this.contract = CountContract(version);
  }
  override reduce({ event, state }: ReduceArgs<{ ticks: number }>) {
    return event.type === "tick" ? { ticks: state.ticks + 1 } : undefined;
  }
  override processEvent(args: ProcessEventArgs<{ ticks: number }>): undefined {
    if (args.event) this.effects.push(args.event.offset);
  }
  override projectLiveState() {
    return null; // exact-offset suite: opt out of the default live-state emit
  }
}
/** A reduce that NEVER changes state — so the state key is never written, only the cursor. */
const EffectOnlyContract = defineProcessorContract({
  slug: "eff",
  version: "1.0.0",
  description: "pure side-effect processor: reduce never changes state",
  stateSchema: z.object({}),
  consumes: ["*"],
  emits: [],
});
class EffectOnlyProcessor extends StreamProcessor<Record<string, never>> {
  readonly contract = EffectOnlyContract;
  readonly effects: number[] = [];
  override reduce(): undefined {
    return undefined;
  }
  override processEvent(args: ProcessEventArgs<Record<string, never>>): undefined {
    if (args.event) this.effects.push(args.event.offset);
  }
}

// ── the payload-validation suite's processor ──

const GuardedContract = defineProcessorContract({
  slug: "guarded-payload",
  version: "1",
  description: "folds a validated payload; skips a malformed one",
  stateSchema: z.object({ last: z.number().default(0) }),
  events: {
    "demo/set": { description: "set last to n", payloadSchema: z.object({ n: z.number() }) },
  },
  consumes: ["demo/set"],
  emits: [],
});
class GuardedProcessor extends StreamProcessor<z.infer<typeof GuardedContract.stateSchema>> {
  contract = GuardedContract;
  reduce({ event }: ReduceArgs<z.infer<typeof GuardedContract.stateSchema>>) {
    // A reducer TRUSTS the contract's payload shape — the engine's payload validation is what makes
    // this safe; without it a malformed `n` would land in state and violate the exported schema.
    if (event.type === "demo/set") return { last: (event.payload as { n: number }).n };
    return undefined;
  }
}

// ── the LiveState suite's sink ──

type Frame = { key: string; from: number; to: number; patch: PatchOp[] };

function collectingSink() {
  const frames: Frame[] = [];
  return {
    frames,
    append(event: { type: string; ephemeral?: true; payload?: Record<string, unknown> }) {
      frames.push(event.payload as Frame);
      return Promise.resolve();
    },
  };
}

// ── the rule 3 claim suite's processor ──

const AttemptsContract = defineProcessorContract({
  slug: "attempts",
  version: "1",
  description: "every consumed event starts one attempt; the test ends each by hand",
  stateSchema: z.object({}),
  consumes: ["e"],
  emits: [],
});
class AttemptsProcessor extends StreamProcessor<object> {
  readonly contract = AttemptsContract;
  readonly trace: string[] = [];
  readonly endings: (() => void)[] = [];
  override processEvent(args: ProcessEventArgs<object>): undefined {
    if (!args.event) {
      this.trace.push("at-head");
      return;
    }
    args.runInBackground(async () => {
      this.trace.push(`attempt ${args.event!.offset} started`);
      await new Promise<void>((end) => this.endings.push(end));
    });
  }
}

/** `memoryStream` commits synchronously, but `ProcessorStream` declares `append` as
 *  `Promise | array`: the one cast, so a test reads the committed events straight back. */
function commit(mem: ReturnType<typeof memoryStream>, ...events: StreamEventInput[]) {
  return mem.stream.append(...events) as StreamEvent[];
}

// ── the kept chain ── `LiveStateTable`: a reborn holder goes on from the last one's revision,
// and a watcher reads what changed since the revision it holds.

type Rows = Record<string, { title: string; n: number }>;

/** A sink that keeps each delta, and a watcher's value: the seed with every delta applied. */
function deltaSink() {
  const deltas: { from: number; to: number; patch: PatchOp[] | null }[] = [];
  return {
    deltas,
    append(event: { payload?: Record<string, unknown> }) {
      deltas.push(event.payload as (typeof deltas)[number]);
    },
  };
}

test("a kept chain: a reborn holder goes on from the last one's revision, and its watchers get one delta, no seed", async () => {
  const { sql } = nodeSqliteDurableObjectStorage();
  const sink = deltaSink();
  const first = new LiveState<Rows>(
    sink,
    "rows",
    { a: { title: "a", n: 0 } },
    new LiveStateTable(sql),
  );
  const seed = first.snapshot();
  first.set({ a: { title: "a", n: 1 } });
  first.set({ a: { title: "a", n: 1 }, b: { title: "b", n: 0 } });
  await settle(0);
  // what a watcher holds when the first incarnation ends
  let watched = seed.state;
  let watchedRev = seed.rev;
  const follow = () => {
    for (const delta of sink.deltas.splice(0)) {
      expect(delta.from).toBe(watchedRev); // never a gap
      watched = applyPatch(watched, delta.patch!);
      watchedRev = delta.to;
    }
  };
  follow();
  expect(watchedRev).toBe(seed.rev + 2);

  // the next incarnation starts from another value (a runtime field that went with the host)
  const second = new LiveState<Rows>(
    sink,
    "rows",
    { a: { title: "a", n: 0 }, b: { title: "b", n: 0 } },
    new LiveStateTable(sql),
  );
  await settle(0);
  // two deltas: the move to this incarnation's epoch, which changes nothing, and its change
  expect(sink.deltas.map((delta) => delta.patch!.length)).toEqual([0, 1]);
  expect(second.snapshot().rev).toBeGreaterThan(seed.rev + 3);
  follow();
  expect(watchedRev).toBe(second.snapshot().rev);
  expect(watched).toEqual(second.snapshot().state);

  // … and one that starts from the same value sends its move alone
  const third = new LiveState<Rows>(sink, "rows", second.get(), new LiveStateTable(sql));
  await settle(0);
  expect(third.get()).toEqual(second.get());
  expect(sink.deltas.map((delta) => delta.patch)).toEqual([[]]);
  follow();
  expect(watchedRev).toBe(third.snapshot().rev);
});

test("changesSince: the patches a watcher missed, as one; the seed when the chain does not reach its revision", async () => {
  const { sql } = nodeSqliteDurableObjectStorage();
  const sink = deltaSink();
  const live = new LiveState<Rows>(
    sink,
    "rows",
    { a: { title: "a", n: 0 } },
    new LiveStateTable(sql),
  );
  const held = live.snapshot();
  expect(live.changesSince(held.rev)).toEqual({ rev: held.rev, from: held.rev, patch: [] });
  live.set({ a: { title: "a", n: 1 } });
  live.set({ a: { title: "a", n: 1 }, b: { title: "b", n: 0 } });
  live.set({ b: { title: "b", n: 2 } });
  const changes = live.changesSince(held.rev);
  expect(changes).toMatchObject({ rev: held.rev + 3, from: held.rev });
  if (!("patch" in changes)) throw new Error("the patch was expected");
  expect(applyPatch(held.state, changes.patch)).toEqual({ b: { title: "b", n: 2 } });
  // the same from the next incarnation, which adds its own change. Its epoch is the clock's: in
  // the first one's millisecond it may be no higher, and the move is then to the next revision,
  // so `held.rev + 5` below would be this incarnation's own revision and no gap
  while (Date.now() * 4096 <= held.rev + 5) await new Promise((done) => setTimeout(done, 1));
  const reborn = new LiveState<Rows>(
    sink,
    "rows",
    { b: { title: "b", n: 3 } },
    new LiveStateTable(sql),
  );
  const later = reborn.changesSince(held.rev + 1);
  if (!("patch" in later)) throw new Error("the patch was expected");
  expect(later.rev).toBe(reborn.snapshot().rev);
  expect(later.rev).toBeGreaterThan(held.rev + 5);
  expect(applyPatch({ a: { title: "a", n: 1 } }, later.patch)).toEqual({ b: { title: "b", n: 3 } });
  // a revision of no chain here: before it, in the gap below the new epoch, past it, of another
  // epoch
  for (const rev of [held.rev - 1, held.rev + 5, later.rev + 1, 7, Number.NaN])
    expect(reborn.changesSince(rev)).toEqual(reborn.snapshot());
  // no kept chain: the seed, always
  const unkept = new LiveState<Rows>(sink, "rows", {});
  const before = unkept.snapshot().rev;
  unkept.set({ a: { title: "a", n: 1 } });
  expect(unkept.changesSince(before)).toEqual(unkept.snapshot());
});

test("checkpoint: a state of 2.6 M three-byte characters (7.8 MB UTF-8) is refused and writes nothing", () => {
  const table = new ReduceCheckpointTable(nodeSqliteDurableObjectStorage().sql);
  table.write("agents", { reducerVersion: "1", reducedThroughOffset: 10 }, { body: "before" }, true);
  const chars = Math.ceil(2.6 * 1024 * 1024);
  const oversize = { body: "€".repeat(chars) };
  const expectedBytes = chars * 3 + '{"body":""}'.length;
  let caught: unknown;
  try {
    table.write("agents", { reducerVersion: "1", reducedThroughOffset: 11 }, oversize, true);
  } catch (error) {
    caught = error;
  }
  expect(errorCode(caught)).toBe("REDUCE_CHECKPOINT_TOO_LARGE");
  expect((caught as Error).message).toContain(`${expectedBytes} UTF-8 bytes`);
  expect((caught as Error).message).toContain(`${7.5 * 1024 * 1024}-byte ceiling`);
  expect((caught as { data?: unknown }).data).toEqual({
    slug: "agents",
    bytes: expectedBytes,
    maxBytes: 7.5 * 1024 * 1024,
  });
  expect(table.read("agents")).toEqual({
    reducerVersion: "1",
    reducedThroughOffset: 10,
    state: { body: "before" },
  });
});

test("checkpoint: a state of 2 M three-byte characters (6 MB UTF-8) is written and read back", () => {
  const table = new ReduceCheckpointTable(nodeSqliteDurableObjectStorage().sql);
  const state = { body: "€".repeat(2 * 1024 * 1024) };
  table.write("agents", { reducerVersion: "1", reducedThroughOffset: 99 }, state, true);
  expect(table.read<typeof state>("agents")).toEqual({
    reducerVersion: "1",
    reducedThroughOffset: 99,
    state,
  });
});
