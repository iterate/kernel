// Executable spec for the processor layer — each block names the concurrency rule it proves.
// The in-memory stream (stream/test-support.ts) mirrors the DO's commit semantics: one shared
// offset sequence (ephemerals consume offsets but never land in the log), the scanned-offset-range
// proof on both pushes and reads, and a fire-and-forget push to every registered engine after
// each append. Every processor here is the PURE author class (`new X()` — no stream, no storage);
// a `ProcessorEngine` drives it, and a test keeps the author handle where it reads a field. The
// rule-by-rule spec under slow blockers, failing batches and version bumps is
// processor-rules.test.ts.
import { expect, test, vi } from "vitest";
import * as v from "valibot";
import { validate } from "./contract.ts";
import { applyPatch, type PatchOp } from "../lib.ts";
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
  type StreamEventInput,
} from "./processor.ts";
import {
  memoryStorage,
  memoryStream,
  nodeSqliteDurableObjectStorage,
  settle,
} from "./test-support.ts";

test("consumesEvent: '*' and undefined sweep durables only; a named type opts in ephemerals too", () => {
  expect(consumesEvent(["*"], { type: "a" })).toBe(true);
  expect(consumesEvent(["*"], { type: "eph", ephemeral: true })).toBe(false);
  expect(consumesEvent(undefined, { type: "a" })).toBe(true);
  expect(consumesEvent(undefined, { type: "eph", ephemeral: true })).toBe(false);
  expect(consumesEvent(["eph"], { type: "eph", ephemeral: true })).toBe(true);
  expect(consumesEvent(["eph"], { type: "other", ephemeral: true })).toBe(false);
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

const finiteNumber = v.pipe(v.number(), v.finite());

test("version bump re-reduces via reduce only — effects never re-run", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  const make = (version: string, effects: string[]) => {
    const Contract = defineProcessorContract({
      slug: "reduce",
      version,
      description: "",
      stateSchema: v.object({ n: v.optional(finiteNumber, 0) }),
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

test("memory stream validates an idempotent batch before committing any of it", () => {
  const mem = memoryStream();
  commit(mem, { type: "old", payload: { value: 1 }, idempotencyKey: "already-there" });

  expect(() =>
    commit(
      mem,
      { type: "would-have-been-first" },
      { type: "old", payload: { value: 2 }, idempotencyKey: "already-there" },
    ),
  ).toThrow(/already names a different event/);

  // The failed later item has not left an earlier sibling, an assigned offset,
  // or a push behind.  The next real commit is exactly offset 2.
  expect(mem.events.map((event) => [event.offset, event.type])).toEqual([[1, "old"]]);
  expect(mem.pushedEvents.map((event) => [event.offset, event.type])).toEqual([[1, "old"]]);
  expect(commit(mem, { type: "after-conflict" })[0]).toMatchObject({ offset: 2 });
});

test("memory stream returns dedup echoes without delivering them again", async () => {
  const { processor, ...mem } = setup();
  const [first] = commit(mem, {
    type: "events.iterate.com/test/counter-ticked",
    idempotencyKey: "tick:one",
  });
  await settle();

  const [echo, second] = commit(
    mem,
    { type: "events.iterate.com/test/counter-ticked", idempotencyKey: "tick:one" },
    { type: "events.iterate.com/test/counter-ticked", idempotencyKey: "tick:two" },
  );
  await settle();

  expect(echo).toBe(first);
  // The first reduce also emitted its ephemeral live-state patch at offset 2.
  // The echoed durable event has not become another processor delivery.
  expect(second).toMatchObject({ offset: 3 });
  expect(processor.trace.filter((entry) => entry.startsWith("start "))).toEqual(["start 1", "start 3"]);
  expect(
    mem.pushedEvents
      .filter((event) => event.type === "events.iterate.com/test/counter-ticked")
      .map((event) => event.offset),
  ).toEqual([1, 3]);
});

test("undeclared emit throws", async () => {
  const mem = memoryStream();
  const Contract = defineProcessorContract({
    slug: "rogue",
    version: "1",
    description: "",
    stateSchema: v.object({}),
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
    stateSchema: v.object({ seen: v.optional(finiteNumber, 0) }),
    consumes: ["*", "events.iterate.com/itx/live-state-changed"],
    emits: [],
  });
  class SneakyProcessor extends StreamProcessor<v.InferOutput<typeof contract3.stateSchema>> {
    contract = contract3;
    reduce({ state }: ReduceArgs<v.InferOutput<typeof contract3.stateSchema>>) {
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
  expect(v.safeParse(GuardedContract.stateSchema, state)).toMatchObject({ success: true });
});

test("an ephemeral event of a type the contract defines durable is neither reduced nor processed; a type defined ephemeral, or not defined, is", async () => {
  const contract = defineProcessorContract({
    slug: "ephemeral-of-durable",
    version: "1",
    description: "records the types its reduce and its effect hook see",
    stateSchema: v.object({ reduced: v.optional(v.array(v.string()), () => []) }),
    events: {
      "demo/durable": { description: "a durable event", payloadSchema: v.object({}) },
      "demo/frame": {
        description: "an ephemeral event",
        payloadSchema: v.object({}),
        ephemeral: true,
      },
    },
    // Each type is named, so delivery hands the engine its ephemerals; "demo/undefined" has no definition.
    consumes: ["demo/durable", "demo/frame", "demo/undefined"],
    emits: [],
  });
  const effects: string[] = [];
  class P extends StreamProcessor<v.InferOutput<typeof contract.stateSchema>> {
    contract = contract;
    reduce({ event, state }: ReduceArgs<v.InferOutput<typeof contract.stateSchema>>) {
      return {
        reduced: [...state.reduced, `${event.type}${event.ephemeral ? " (ephemeral)" : ""}`],
      };
    }
    override processEvent({
      event,
    }: ProcessEventArgs<v.InferOutput<typeof contract.stateSchema>>): undefined {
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
  stateSchema: v.object({ ticks: v.optional(finiteNumber, 0) }),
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

const EphContract = defineProcessorContract({
  slug: "eph",
  version: "1",
  description: "",
  stateSchema: v.object({ seen: v.optional(v.array(v.string()), () => []) }),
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
  stateSchema: v.object({ seen: v.optional(v.array(v.string()), () => []) }),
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
  stateSchema: v.object({ count: v.optional(finiteNumber, 0), secret: v.optional(v.string(), "hidden") }),
  consumes: ["tick"],
  emits: [],
});
class TallyProcessor extends StreamProcessor<v.InferOutput<typeof TallyContract.stateSchema>> {
  contract = TallyContract;
  reduce({ event, state }: ReduceArgs<v.InferOutput<typeof TallyContract.stateSchema>>) {
    if (event.type === "tick") return { ...state, count: state.count + 1 };
    return undefined;
  }
  projectLiveState(state: v.InferOutput<typeof TallyContract.stateSchema>) {
    return { count: state.count }; // the projection REDACTS — diffs never see `secret`
  }
}

function changes(mem: ReturnType<typeof memoryStream>) {
  return mem.pushedEvents.filter((e) => e.type === "events.iterate.com/itx/live-state-changed");
}

test("a processor can validate events with a plain synchronous check", () => {
  const id = {
    "~standard": {
      version: 1 as const,
      vendor: "app",
      validate: (input: unknown) =>
        typeof input === "string" ? { value: { id: input } } : { issues: [{ message: "Expected a string" }] },
    },
  };
  const contract = defineProcessorContract({
    slug: "example",
    version: "1",
    description: "A plain check alongside a library schema",
    stateSchema: v.object({}),
    events: { "demo/add": { description: "add one", payloadSchema: id } },
    consumes: ["demo/add"],
    emits: [],
  });
  const schema = contract.payloadSchemaFor("demo/add")!;
  expect(validate(schema, "ok")).toEqual({ value: { id: "ok" } });
  expect(validate(schema, 4).issues).toEqual([{ message: "Expected a string" }]);
  expect(() =>
    validate(
      {
        "~standard": { ...id["~standard"], validate: async () => ({ value: "late" }) },
      },
      "ok",
    ),
  ).toThrow("synchronous");
});

const GuardedContract = defineProcessorContract({
  slug: "guarded-payload",
  version: "1",
  description: "folds a validated payload; skips a malformed one",
  stateSchema: v.object({ last: v.optional(finiteNumber, 0) }),
  events: {
    "demo/set": { description: "set last to n", payloadSchema: v.object({ n: finiteNumber }) },
  },
  consumes: ["demo/set"],
  emits: [],
});
class GuardedProcessor extends StreamProcessor<v.InferOutput<typeof GuardedContract.stateSchema>> {
  contract = GuardedContract;
  reduce({ event }: ReduceArgs<v.InferOutput<typeof GuardedContract.stateSchema>>) {
    // A reducer TRUSTS the contract's payload shape — the engine's payload validation is what makes
    // this safe; without it a malformed `n` would land in state and violate the exported schema.
    if (event.type === "demo/set") return { last: (event.payload as { n: number }).n };
    return undefined;
  }
}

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

// ── the checkpoint ── `ReduceCheckpointTable` keeps a state as a chain: a batch writes the patch
// of its change, and a reborn reader gets the state back from the base and its patches.

/** A catalog of `n` rows of ~300 characters: the shape of the agents app's state. */
function catalog(n: number): Rows {
  return Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`/agents/a${i}`, { title: "x".repeat(300), n: 0 }]),
  );
}

const charsIn = (
  sql: ReturnType<typeof nodeSqliteDurableObjectStorage>["sql"],
  table: "base" | "patches",
) =>
  Number(
    sql
      .exec<{ chars: number }>(
        `SELECT COALESCE(SUM(length(${table === "base" ? "body" : "patch"})), 0) AS chars
         FROM reduce_checkpoint_${table}`,
      )
      .toArray()[0]!.chars,
  );

test("a checkpoint: a batch that changes one row of a large state writes that row's patch, and a reborn reader gets the whole state", () => {
  const { sql } = nodeSqliteDurableObjectStorage();
  const table = new ReduceCheckpointTable(sql);
  const cursor = (offset: number) => ({ reducerVersion: "1", reducedThroughOffset: offset });
  let state = catalog(2_000);
  table.write("catalog", cursor(1), state, true);
  const base = charsIn(sql, "base");
  expect(base).toBeGreaterThan(600_000);
  for (let offset = 2; offset <= 50; offset++) {
    state = { ...state, [`/agents/a${offset}`]: { title: "y", n: offset } };
    table.write("catalog", cursor(offset), state, true);
  }
  expect(charsIn(sql, "base")).toBe(base);
  // 49 batches: ~5 KB of patches, where 49 whole states would be ~30 MB
  expect(charsIn(sql, "patches")).toBeLessThan(10_000);
  const reborn = new ReduceCheckpointTable(sql).read<Rows>("catalog");
  expect(reborn).toEqual({ reducerVersion: "1", reducedThroughOffset: 50, state });
  // … and a reader goes on from there, its patches on the chain the last one left
  const next = new ReduceCheckpointTable(sql);
  next.read("catalog");
  state = { ...state, "/agents/a0": { title: "z", n: 1 } };
  next.write("catalog", cursor(51), state, true);
  expect(new ReduceCheckpointTable(sql).read<Rows>("catalog")?.state).toEqual(state);
  // a write that changes no state moves the offset alone
  next.write("catalog", cursor(52), state, false);
  expect(new ReduceCheckpointTable(sql).read<Rows>("catalog")).toEqual({
    reducerVersion: "1",
    reducedThroughOffset: 52,
    state,
  });
});

test("a checkpoint written whole in its row is read as it is, with no write, and its next write moves it to the chain", () => {
  const { sql } = nodeSqliteDurableObjectStorage();
  ReduceCheckpointTable.createTable(sql);
  const old = catalog(3);
  sql.exec(
    "INSERT INTO reduce_checkpoints (slug, reducer_version, reduced_through_offset, state) VALUES (?, ?, ?, ?)",
    "catalog",
    "1",
    7,
    JSON.stringify(old),
  );
  const table = new ReduceCheckpointTable(sql, { createTable: false });
  expect(table.read<Rows>("catalog")).toEqual({
    reducerVersion: "1",
    reducedThroughOffset: 7,
    state: old,
  });
  const tables = () =>
    sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .toArray()
      .map((row) => row.name);
  expect(tables()).toEqual(["reduce_checkpoints"]); // the read wrote nothing
  // a write that changes nothing still moves the state, so the row holds no second copy of it
  table.write("catalog", { reducerVersion: "1", reducedThroughOffset: 8 }, old, false);
  expect(sql.exec("SELECT state FROM reduce_checkpoints").toArray()).toEqual([{ state: null }]);
  const moved = { ...old, b: { title: "b", n: 1 } };
  table.write("catalog", { reducerVersion: "1", reducedThroughOffset: 9 }, moved, true);
  expect(new ReduceCheckpointTable(sql).read<Rows>("catalog")).toEqual({
    reducerVersion: "1",
    reducedThroughOffset: 9,
    state: moved,
  });
  table.delete("catalog");
  expect(new ReduceCheckpointTable(sql).read("catalog")).toBeUndefined();
  expect(charsIn(sql, "base") + charsIn(sql, "patches")).toBe(0);
});

test("invalid input, reducer and background failures leave scrubbed recoverable events", async () => {
  const type = "events.iterate.com/test/item";
  const contract = defineProcessorContract({
    slug: "sample",
    version: "1",
    description: "sample",
    stateSchema: v.object({ last: v.optional(finiteNumber, 0) }),
    events: { [type]: { description: "item", payloadSchema: v.object({ n: finiteNumber }) } },
    consumes: ["*"],
    emits: [],
  });
  type State = { last: number };
  class Sample extends StreamProcessor<State> {
    contract = contract;
    reduce({ event }: ReduceArgs<State>) {
      if (event.type !== type || event.payload?.n === 2) throw new Error("private message");
      return { last: Number(event.payload?.n) };
    }
    override processEvent({ event, runInBackground }: ProcessEventArgs<State>): undefined {
      if (event?.payload?.n === 3)
        runInBackground(async () => {
          throw new Error("private message");
        });
    }
  }
  const issues = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const log = memoryStream();
    const engine = new ProcessorEngine(new Sample(), { storage: memoryStorage(), stream: log.stream });
    log.engines.push(engine);
    for (const n of [1, "private input", 2, 3, 4]) {
      log.stream.append({ type, payload: { n } });
      await settle();
    }
    expect((await engine.snapshot()).state.last).toBe(4);
    const errors = log.events.filter((e) => e.type === "events.iterate.com/itx/error");
    const inputs = log.events.filter((e) => e.type === type);
    expect(errors.map((e) => e.payload?.revision)).toEqual(inputs.slice(1, 4).map((e) => e.offset));
    expect(JSON.stringify(errors)).not.toContain("private");
    expect(errors.every((e) => e.payload?.code === "PROCESSOR_ERROR")).toBe(true);
  } finally {
    issues.mockRestore();
  }
});

test("a processor can check events in plain TypeScript with no schema", async () => {
  class Counter extends StreamProcessor<number> {
    readonly contract = {
      slug: "counter",
      version: "1",
      consumes: ["increment"],
      emits: [],
      initialState: () => 0,
    };
    reduce({ event, state }: ReduceArgs<number>) {
      const amount = event.payload?.amount;
      if (typeof amount !== "number") throw new Error("Expected a numeric increment");
      return state + amount;
    }
  }
  const mem = memoryStream();
  const engine = new ProcessorEngine(new Counter(), { stream: mem.stream, storage: memoryStorage() });
  mem.engines.push(engine);
  mem.stream.append({ type: "increment", payload: { amount: 3 } });
  await settle();
  mem.stream.append({ type: "increment", payload: { amount: "wrong" } });
  await settle();
  mem.stream.append({ type: "increment", payload: { amount: 4 } });
  await settle();
  expect(await engine.snapshot()).toMatchObject({ state: 7 });
  expect(mem.events.some(event => event.type === "events.iterate.com/itx/error")).toBe(true);
});
