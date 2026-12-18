// The processor engine's concurrency contract, rule by rule (the header of
// processor.ts): the per-event barrier under slow and nested
// blockers (rule 2), background work that never blocks the commit (rule 3), one durable commit per
// batch — all or nothing (rule 4), exactly one caughtUp per at-head batch (rule 5),
// waitUntilProcessed under gap repair and concurrent timeouts, the version-bump re-reduce's edges, a flaky live-state projection, and ephemeral windows across a stale
// push, an eviction and a non-contiguous push. The hook-by-hook spec is processor.test.ts; the
// in-memory stream and storage are stream/test-support.ts. Each processor is the pure author class
// (`new X()`), driven by a `ProcessorEngine` — the engine is what wakes, snapshots and takes pushes.
import { expect, test } from "vitest";
import * as v from "valibot";
import {
  defineProcessorContract,
  type StreamEvent,
  type StreamEventInput,
  ProcessorEngine,
  StreamProcessor,
  type ProcessEventArgs,
  type ReduceArgs,
} from "./processor.ts";
import { committedEvent, memoryStorage, memoryStream, settle } from "./test-support.ts";

// ── rule 2 — per-event barrier under slow blockers ──

test("rule 2: event N's slow blocker completes (by timestamp) before event N+1's processEvent starts", async () => {
  const mem = memoryStream();
  const startAt = new Map<number, number>();
  const blockedDoneAt = new Map<number, number>();
  const Contract = contractOf("slowbar", "1", ["e"]);
  class SlowProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      if (!args.event) return;
      const offset = args.event.offset;
      startAt.set(offset, performance.now());
      args.blockProcessorWhile(async () => {
        await settle(30); // slow on purpose — a scheduling hiccup must not let N+1 sneak in
        blockedDoneAt.set(offset, performance.now());
      });
    }
  }
  const p = new ProcessorEngine(new SlowProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.stream.append({ type: "e" }, { type: "e" }, { type: "e" });
  await p.catchUpFromLog();
  for (const offset of [1, 2]) {
    expect(blockedDoneAt.get(offset)).toBeDefined();
    expect(startAt.get(offset + 1)!).toBeGreaterThanOrEqual(blockedDoneAt.get(offset)!);
  }
});

test("rule 2: a blocker registered from INSIDE a blocker holds the cursor (rule 2 fixed point)", async () => {
  // A blockProcessorWhile call made while a blocker of the SAME event is running is still THIS
  // event's blocking work: the chain drains to a fixed point, so `nested-done 1` precedes
  // `start 2` (rule 2) and the batch cannot commit while nested work is in flight (rule 4).
  const mem = memoryStream();
  const trace: string[] = [];
  const Contract = contractOf("nested", "1", ["e"]);
  class NestedProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      if (!args.event) return;
      const offset = args.event.offset;
      trace.push(`start ${offset}`);
      args.blockProcessorWhile(async () => {
        await settle(10);
        args.blockProcessorWhile(async () => {
          await settle(40);
          trace.push(`nested-done ${offset}`);
        });
        trace.push(`outer-done ${offset}`);
      });
    }
  }
  const p = new ProcessorEngine(new NestedProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  mem.stream.append({ type: "e" }, { type: "e" });
  await p.catchUpFromLog();
  await settle(120); // let stragglers land so the trace is complete either way
  expect(trace.indexOf("start 2")).toBeGreaterThan(trace.indexOf("nested-done 1"));
});

// ── rule 3 — runInBackground never blocks the batch commit ──

test("rule 3: the batch commits (cursor persisted) while background work is still in flight; a bg failure never fails the batch", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  let bgDone = false;
  const Contract = contractOf("bg", "1", ["e"]);
  class BgProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    override reduce({ state }: ReduceArgs<{ n: number }>) {
      return { n: state.n + 1 };
    }
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      if (!args.event) return;
      args.runInBackground(async () => {
        await settle(80);
        bgDone = true;
        throw new Error("background attempt failed — must be swallowed, never the batch");
      });
    }
  }
  const p = new ProcessorEngine(new BgProcessor(), { stream: mem.stream, storage });
  const committed = commit(mem, { type: "e" });
  await p.processEventBatch(committed, { after: 0, through: 1 });
  // The batch is durably committed BEFORE the background work lands (overtaking allowed):
  expect(bgDone).toBe(false);
  expect(storage.read("bg")).toMatchObject({ reducedThroughOffset: 1 });
  await settle(120);
  expect(bgDone).toBe(true); // and the attempt did run (droppable, not dropped here)
  // the failed background attempt never poisoned the chain — the next batch still commits
  const next = commit(mem, { type: "e" });
  await p.processEventBatch(next, { after: 1, through: 2 });
  expect(await p.snapshot()).toMatchObject({ offset: 2 });
});

// ── rule 4 — one durable commit per batch, all-or-nothing ──

test("rule 4: a throwing REDUCE on the last event is contained: the batch still commits exactly once, the event is skipped", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  const effects: number[] = [];
  const Contract = contractOf("redthrow", "1", ["e"]);
  class RedThrowProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    override reduce({ event, state }: ReduceArgs<{ n: number }>) {
      if ((event.payload as { boom?: boolean } | undefined)?.boom)
        throw new Error("hostile payload");
      return { n: state.n + 1 };
    }
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      if (args.event) effects.push(args.event.offset);
    }
  }
  const p = new ProcessorEngine(new RedThrowProcessor(), { stream: mem.stream, storage });
  const committed = commit(
    mem,
    { type: "e" },
    { type: "e" },
    { type: "e", payload: { boom: true } },
  );
  const before = storage.writes;
  await p.processEventBatch(committed, { after: 0, through: 3 });
  expect(storage.writes - before).toBe(1); // ONE persist: the checkpoint row, nothing extra
  expect(effects).toEqual([1, 2, 3]); // each event's processEvent ran exactly once
  const snap = await p.snapshot();
  expect(snap).toMatchObject({
    offset: 3, // cursor covers the skipped event — no wedge, no retry loop
    state: { n: 2 }, // the throwing event contributed nothing
  });
});

test("rule 4: a throwing BLOCKER on the LAST event persists NOTHING; the wake retries the batch WHOLE", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  const effects: number[] = [];
  let attempts = 0;
  const Contract = contractOf("lastfail", "1", ["e"]);
  class LastFailProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    override reduce({ state }: ReduceArgs<{ n: number }>) {
      return { n: state.n + 1 };
    }
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      if (!args.event) return;
      const offset = args.event.offset;
      effects.push(offset);
      args.blockProcessorWhile(async () => {
        if (offset === 3 && ++attempts === 1) throw new Error("boom on the last event");
      });
    }
  }
  const p = new ProcessorEngine(new LastFailProcessor(), { stream: mem.stream, storage });
  const committed = commit(mem, { type: "e" }, { type: "e" }, { type: "e" });
  await expect(p.processEventBatch(committed, { after: 0, through: 3 })).rejects.toThrow(/boom/);
  expect(storage).toMatchObject({ writes: 0 }); // events 1+2 fully processed, yet NOTHING persisted
  await p.catchUpFromLog(); // retried whole — 1 and 2 run again (droppable-attempt semantics)
  expect(effects).toEqual([1, 2, 3, 1, 2, 3]);
  expect(storage).toMatchObject({ writes: 1 }); // and then exactly one persist
  expect(await p.snapshot()).toMatchObject({ state: { n: 3 } }); // the reduce restarted from the persisted state
});

// ── rule 5 — exactly one caughtUp per at-head batch ──

test.each(["tick", "noise"])("revive cannot act on a %s page overtaken by a pushed Stop", async type => {
  const mem = memoryStream();
  const { RecProcessor, deliveries } = deliveryRecorder("delayed", ["tick", "stop"]);
  const p = new ProcessorEngine(new RecProcessor(), { stream: mem.stream, storage: memoryStorage() });
  commit(mem, { type });
  const read = mem.stream.read;
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  mem.stream.read = async (...args) => {
    const page = await read(...args);
    captured.resolve();
    await release.promise;
    return page;
  };
  const wake = p.revive();
  await captured.promise;
  const stop = p.processEventBatch(commit(mem, { type: "stop" }), { after: 1, through: 2 });
  release.resolve();
  await Promise.all([wake, stop]);
  expect(deliveries.filter(d => d.caughtUp)).toEqual([{ offset: 2, caughtUp: true }]);
  expect((await p.snapshot()).offset).toBe(2);
});

test("a normal push overtaking a queued revival fallback supplies the only caughtUp", async () => {
  const mem = memoryStream();
  const { RecProcessor, deliveries } = deliveryRecorder("queued", ["task"]);
  const p = new ProcessorEngine(new RecProcessor(), { stream: mem.stream, storage: memoryStorage() });
  const read = mem.stream.read;
  const queued = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  mem.stream.read = async (...args) => {
    const page = await read(...args);
    if (mem.reads === 2) {
      queued.resolve();
      await release.promise;
    }
    return page;
  };
  const wake = p.revive();
  const aheadOfFallback = p.catchUpFromLog();
  await queued.promise;
  const task = p.processEventBatch(commit(mem, { type: "task" }), { after: 0, through: 1 });
  release.resolve();
  await Promise.all([wake, aheadOfFallback, task]);
  expect(deliveries).toEqual([{ offset: 1, caughtUp: true }]);
});

test.each(["empty", "gap", "race"])(
  "revive after failed ephemeral delivery checks the durable tail (%s)",
  async (tail) => {
    const mem = memoryStream();
    const { RecProcessor, deliveries } = deliveryRecorder("wake", ["task", "frame", "stop"]);
    class Frames extends RecProcessor {
      override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
        super.processEvent(args);
        if (args.event?.type === "frame")
          args.blockProcessorWhile(async () => {
            throw new Error("failed frame");
          });
      }
    }
    const p = new ProcessorEngine(new Frames(), { stream: mem.stream, storage: memoryStorage() });
    commit(mem, { type: "task" });
    await p.catchUpFromLog();
    deliveries.length = 0;
    const read = mem.stream.read;
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let reads = 0;
    let stop: Promise<void> | undefined;
    mem.stream.read = async (...args) => {
      const page = await read(...args);
      if (++reads === 1) {
        captured.resolve();
        await release.promise;
      } else if (tail === "gap" && reads === 2) {
        throw new Error("failed gap repair");
      } else if (tail === "race" && !stop) {
        stop = p.processEventBatch(commit(mem, { type: "stop" }), { after: 3, through: 4 });
      }
      // As in Stream.read, trailing ephemeral frames are absent from the durable head.
      return { ...page, scannedThroughOffset: page.events.at(-1)?.offset ?? (args[0] ?? 0) };
    };
    const wake = p.revive();
    await captured.promise;
    if (tail === "gap") commit(mem, { type: "stop" });
    const frames = commit(mem, { type: "frame", ephemeral: true }, { type: "frame", ephemeral: true });
    const push = p.processEventBatch(frames, { after: frames[0].offset - 1, through: frames[1].offset });
    release.resolve();
    await expect(push).rejects.toThrow(/failed/);
    await wake;
    await stop;
    if (tail === "gap") {
      expect(deliveries).toEqual([
        { offset: 2, caughtUp: false },
        { offset: null, caughtUp: true },
      ]);
    } else {
      expect(deliveries.filter((d) => d.caughtUp)).toEqual([
        { offset: tail === "race" ? 4 : null, caughtUp: true },
      ]);
    }
  },
);

test("rule 5: last event of the batch NOT consumable → the last CONSUMABLE event carries the one caughtUp (no extra eventless pass)", async () => {
  const mem = memoryStream();
  const { RecProcessor, deliveries } = deliveryRecorder("lastfiltered", ["tick"]);
  const p = new ProcessorEngine(new RecProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  const committed = commit(mem, { type: "tick" }, { type: "noise" });
  await p.processEventBatch(committed, { after: 0, through: 2 });
  expect(deliveries.filter((d) => d.caughtUp)).toHaveLength(1);
  expect(deliveries).toEqual([{ offset: 1, caughtUp: true }]); // the tick, not a null pass
});

test("rule 5: no consumable event at all → exactly one eventless caughtUp pass", async () => {
  const mem = memoryStream();
  const { RecProcessor, deliveries } = deliveryRecorder("nonecons", ["tick"]);
  const p = new ProcessorEngine(new RecProcessor(), {
    stream: mem.stream,
    storage: memoryStorage(),
  });
  const committed = commit(mem, { type: "noise" }, { type: "noise" });
  await p.processEventBatch(committed, { after: 0, through: 2 });
  expect(deliveries).toEqual([{ offset: null, caughtUp: true }]);
});

test("version rebuild crosses empty filtered pages and stops at the old checkpoint", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  const effects: string[] = [];
  storage.write("vbump", { reducerVersion: "1", reducedThroughOffset: 52_000 }, { n: 99 }, true);
  const reads: unknown[] = [];
  mem.stream.read = async (after, _, options) => {
    reads.push([after, options?.types]);
    if (!after) return { events: [committedEvent(1, "noise")], scannedThroughOffset: 1, atHead: false };
    if (after === 1) return { events: [], scannedThroughOffset: 50_000, atHead: false };
    if (after === 50_000) {
      expect(storage.read("vbump#rereduce")?.reducedThroughOffset).toBe(50_000);
    }
    const events = [committedEvent(52_000, "e"), committedEvent(52_001, "e")];
    return { events: events.filter((e) => e.offset > after), scannedThroughOffset: 52_001, atHead: true };
  };
  const engine = makeVersioned(mem, storage, "2", effects);
  await engine.catchUpFromLog();
  expect(reads.slice(0, 4)).toEqual([
    [0, undefined], [1, ["e"]], [50_000, ["e"]], [52_000, undefined],
  ]);
  expect(effects).toEqual(["effect 52001"]);
  expect(storage.read("vbump#rereduce")).toBeUndefined();
  expect(storage.read("vbump")?.state).toEqual({ n: 2 });
});

test("version bump: a push in flight on a bumped incarnation keeps the NEW event's processEvent", async () => {
  // The re-reduce's ceiling is the STORED cursor, not the current head: old events replay through
  // reduce only (their effects already ran), and a durable event that landed while the processor
  // was behind is NEW work whose processEvent runs exactly once — "deploy a new version" plus
  // "traffic during the deploy" is the normal case, and its side effects must not vanish.
  const mem = memoryStream();
  const storage = memoryStorage();
  const effects: string[] = [];
  const p1 = makeVersioned(mem, storage, "1.0.0", effects);
  mem.stream.append({ type: "e" }, { type: "e" });
  await p1.catchUpFromLog(); // v1 processed offsets 1,2 — cursor 2 persisted
  expect(effects).toEqual(["effect 1", "effect 2"]);
  const committed = commit(mem, { type: "e" }); // offset 3 — v1 never saw it
  const p2 = makeVersioned(mem, storage, "2.0.0", effects);
  // The in-flight push lands on the bumped incarnation's chain (contiguous with the durable cursor).
  await p2.processEventBatch(committed, { after: 2, through: 3 });
  expect(await p2.snapshot()).toMatchObject({ state: { n: 3 } }); // the reduce saw it…
  // …its side effects ran exactly once, and the re-reduce replayed NONE of the old ones
  expect(effects).toEqual(["effect 1", "effect 2", "effect 3"]);
});

test("ephemeral windows: EVICTION after an ephemeral-only window: the rebuilt incarnation repairs from its durable cursor; dead ephemerals are gaps, durables appear exactly once", async () => {
  const mem = memoryStream();
  const storage = memoryStorage();
  mem.engines.push(new ProcessorEngine(new EphProcessor(), { stream: mem.stream, storage })); // the doomed incarnation
  mem.stream.append({ type: "tick" }); // offset 1 — durable, cursor 1 persisted
  await settle();
  const writesAfterDurable = storage.writes;
  mem.stream.append({ type: "chunk", ephemeral: true }); // offset 2
  mem.stream.append({ type: "chunk", ephemeral: true }); // offset 3
  await settle();
  expect(storage).toMatchObject({ writes: writesAfterDurable }); // the window persisted NOTHING (regression on eviction is by design)

  // EVICTION: the old incarnation dies; a fresh one shares its storage (durable cursor 1).
  mem.engines.length = 0;
  const b = new EphProcessor();
  const engineB = new ProcessorEngine(b, { stream: mem.stream, storage });
  mem.engines.push(engineB);
  const readsBefore = mem.reads;
  mem.stream.append({ type: "tick" }); // offset 4 — pushed as range (3,4]
  await settle();
  // (3,4] is non-contiguous with b's durable cursor 1 → gap repair from the log: the dead
  // ephemerals are simply offset gaps; the durable events each reduce exactly once.
  expect(b).toMatchObject({ seen: ["tick@4"] }); // reduce calls THIS incarnation made (tick@1 came from the checkpoint)
  expect(await engineB.snapshot()).toMatchObject({
    state: { n: 2 }, // tick@1 (persisted reduce) + tick@4 — no double-consume
    offset: 4,
  });
  expect(mem.reads).toBeGreaterThan(readsBefore); // it really was a repair, not a blind fast path
});

test("ephemeral windows: fresh NAMED ephemerals riding a non-contiguous push are delivered (repair the gap, then process the push)", async () => {
  // An ephemeral is lost only when nobody could deliver it. Here the processor is alive and WAS
  // handed the event: a non-contiguous push repairs the log up to its scannedAfterOffset and then
  // consumes the pushed batch itself — otherwise one transient failure would swallow a whole
  // window of the named ephemerals voice and telemetry streams ride (pushes are their ONLY delivery).
  const mem = memoryStream();
  const storage = memoryStorage();
  let attempts = 0;
  const Contract = contractOf("ephdrop", "1", ["tick", "chunk"]);
  class FlakyProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    readonly seen: string[] = [];
    override reduce({ event, state }: ReduceArgs<{ n: number }>) {
      this.seen.push(`${event.type}@${event.offset}`);
      return { n: state.n + 1 };
    }
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      if (!args.event) return;
      args.blockProcessorWhile(async () => {
        if (++attempts === 1) throw new Error("transient");
      });
    }
  }
  const p = new FlakyProcessor();
  mem.engines.push(new ProcessorEngine(p, { stream: mem.stream, storage }));
  mem.stream.append({ type: "tick" }); // offset 1 — its push FAILS once (cursor stays 0)
  await settle();
  // One push carrying a fresh named ephemeral + a durable event, range (1,3] — non-contiguous
  // with the (still unrepaired) cursor 0.
  mem.stream.append({ type: "chunk", ephemeral: true }, { type: "tick" });
  await settle(50);
  expect(p.seen).toContain("tick@1"); // repaired from the log
  expect(p.seen).toContain("tick@3"); // repaired from the log
  expect(p.seen).toContain("chunk@2"); // delivered by push — must not be thrown away
});

function deliveryRecorder(slug: string, consumes: readonly string[]) {
  const deliveries: { offset: number | null; caughtUp: boolean }[] = [];
  const Contract = contractOf(slug, "1", consumes);
  class RecProcessor extends StreamProcessor<{ n: number }> {
    readonly contract = Contract;
    override reduce({ state }: ReduceArgs<{ n: number }>) {
      return { n: state.n + 1 };
    }
    override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
      deliveries.push({ offset: args.event?.offset ?? null, caughtUp: args.delivery.caughtUp });
    }
    // Opt out of the default live-state emit — these suites assert exact offsets, and a constant
    // projection never diffs (so no ephemeral delta consumes an offset under test).
    override projectLiveState() {
      return null;
    }
  }
  return { RecProcessor, deliveries };
}

function makeVersioned(
  mem: ReturnType<typeof memoryStream>,
  storage: ReturnType<typeof memoryStorage>,
  version: string,
  effects: string[],
) {
  const Contract = contractOf("vbump", version, ["e"]);
  return new ProcessorEngine(
    new (class extends StreamProcessor<{ n: number }> {
      readonly contract = Contract;
      override reduce({ state }: ReduceArgs<{ n: number }>) {
        return { n: state.n + 1 };
      }
      override processEvent(args: ProcessEventArgs<{ n: number }>): undefined {
        if (args.event) effects.push(`effect ${args.event.offset}`);
      }
      override projectLiveState() {
        return null; // exact-offset suite: opt out of the default live-state emit
      }
    })(),
    { stream: mem.stream, storage },
  );
}

function contractOf(slug: string, version: string, consumes: readonly string[]) {
  return defineProcessorContract({
    slug,
    version,
    description: "",
    stateSchema: v.object({ n: v.optional(v.number(), 0) }),
    consumes,
    emits: [],
  });
}

/** The ephemeral-window suite's processor: `chunk` arrives ephemeral and is NAMED in consumes. */
class EphProcessor extends StreamProcessor<{ n: number }> {
  readonly contract = contractOf("ephwin", "1", ["tick", "chunk"]);
  readonly seen: string[] = [];
  override reduce({ event, state }: ReduceArgs<{ n: number }>) {
    this.seen.push(`${event.type}@${event.offset}`);
    return { n: state.n + 1 };
  }
  override projectLiveState() {
    return null; // exact-offset suite: opt out of the default live-state emit
  }
}

/** `memoryStream` commits synchronously, but `ProcessorStream` declares `append` as
 *  `Promise | array`: the one cast, so a test hands the committed events straight to a batch. */
function commit(mem: ReturnType<typeof memoryStream>, ...events: StreamEventInput[]) {
  return mem.stream.append(...events) as StreamEvent[];
}
