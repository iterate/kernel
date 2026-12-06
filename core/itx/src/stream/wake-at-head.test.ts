// A WAKE THAT ONLY READS STORES NO RECORD (stream.ts `announceOwedWake`), and each row that a stored
// `itx/woken` would reach still gets its at-head pass: an empty push at the durable head
// (subscription-delivery.ts `pushWakeAtHead`). On a real Stream, the real SubscriptionDelivery and
// the SDK's real ProcessorEngine per facet, over an in-memory SQLite, as
// ./facet-push-catch-up.test.ts has them. The rows have the shapes that iterate.com's have
// (6 Dec 2026): unfiltered (repo, sandbox), "*" (meld), naming the wake (mind, integration,
// email), naming other types only (agent and the rest), and a raw handler that keeps the last
// offset it was given (config's process-event).
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import {
  ProcessorEngine,
  StreamProcessor,
  defineProcessorContract,
  type ProcessEventArgs,
  type ReduceArgs,
  type ScannedRange,
  type StreamEvent,
} from "iterate/stream/processor";
import { memoryStorage } from "iterate/stream/test-support";
import { z } from "zod";
import { FacetHandle } from "../context/dispatch.ts";
import { defineItxHost } from "../host.ts";
import { normalizeControlEvent } from "./core-processor.ts";
import { Stream } from "./stream.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";

const TICKED = "events.iterate.com/test/counter-ticked";
const WOKEN = "events.iterate.com/itx/woken";
const CALL = { cause: "call", caller: "loaded", call: "itx.readEvents" } as const;

const ROWS = {
  plain: undefined,
  star: ["*"],
  named: [TICKED, WOKEN],
  never: [TICKED],
} as const;

test("a wake that only reads gives every row a stored wake would reach its at-head pass, and stores nothing", async () => {
  using context = await contextWithRows();
  context.tick();
  await context.settled();

  const next = await context.nextIncarnation();
  const head = next.stream.highestDurableOffset();
  next.stream.oweWakeRecord(CALL);
  next.stream.announceOwedWake();
  await next.settled();

  expect(next.stream.highestDurableOffset()).toBe(head);
  expect(next.traces()).toEqual({
    plain: ["at head: 1 ticks"],
    star: ["at head: 1 ticks"],
    named: ["at head: 1 ticks"],
    never: [],
  });
  // the raw handler is shown no event, and the offset it keeps does not move
  expect(next.raw.batches).toEqual([{ events: [], range: { after: head, through: head } }]);
  expect(next.raw.kept).toBe(head);
});

test("an incarnation that is read and then written stores its record first; the rows take a second at-head pass", async () => {
  using context = await contextWithRows();
  context.tick();
  await context.settled();

  const next = await context.nextIncarnation();
  next.stream.oweWakeRecord(CALL);
  next.stream.announceOwedWake();
  await next.settled();
  const ticked = next.tick();
  await next.settled();

  const types = next.stream.read(ticked - 2, 10).events.map((event) => event.type);
  expect(types).toEqual([WOKEN, TICKED]);
  expect(next.traces()).toEqual({
    plain: ["at head: 1 ticks", `event ${ticked - 1}`, `event ${ticked}`, "at head: 2 ticks"],
    star: ["at head: 1 ticks", `event ${ticked - 1}`, `event ${ticked}`, "at head: 2 ticks"],
    named: ["at head: 1 ticks", `event ${ticked - 1}`, `event ${ticked}`, "at head: 2 ticks"],
    // not pushed the record: the engine's gap repair read it from the log, as this test's
    // contract takes every type
    never: [`event ${ticked - 1}`, `event ${ticked}`, "at head: 2 ticks"],
  });
  expect(next.raw.kept).toBe(ticked);
});

const CounterContract = defineProcessorContract({
  slug: "counter",
  version: "1.0.0",
  description: "counts ticks",
  stateSchema: z.object({ ticks: z.number().default(0) }),
  consumes: ["*"],
  emits: [],
});

/** Says each event it is given and each at-head pass, in the order it was given them. */
class CounterProcessor extends StreamProcessor<{ ticks: number }> {
  readonly contract = CounterContract;
  readonly trace: string[] = [];

  override reduce({ event, state }: ReduceArgs<{ ticks: number }>) {
    return event.type === TICKED ? { ticks: state.ticks + 1 } : undefined;
  }

  override processEvent({
    event,
    state,
    delivery,
  }: ProcessEventArgs<{ ticks: number }>): undefined {
    if (event) this.trace.push(`event ${event.offset}`);
    if (delivery.caughtUp) this.trace.push(`at head: ${state.ticks} ticks`);
  }
}

/** process-event's shape: each batch it is given, and the last offset it keeps, `range.through`. */
class RawHandler {
  readonly batches: { events: StreamEvent[]; range: ScannedRange }[] = [];
  kept = 0;
  processEventBatch(events: StreamEvent[], range: ScannedRange) {
    this.batches.push({ events, range: { ...range } });
    if (range.through > this.kept) this.kept = range.through;
  }
}

async function contextWithRows() {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  const checkpoints = Object.fromEntries(
    Object.keys(ROWS).map((name) => [name, memoryStorage()]),
  );
  const raw = new RawHandler();
  return {
    ...(await incarnation(new DatabaseSync(":memory:"), checkpoints, raw, true)),
    [Symbol.dispose]() {
      vi.restoreAllMocks();
    },
  };
}

/** One incarnation of the context `/x` over `db`: a facet per row, each with its checkpoint, and
 *  the raw handler, whose kept offset outlives the incarnation as a facet's storage does. The
 *  first is born; a later one has not entered, and its wake is the test's to owe or record. */
async function incarnation(
  db: DatabaseSync,
  checkpoints: Record<string, ReturnType<typeof memoryStorage>>,
  raw: RawHandler,
  first: boolean,
) {
  const counters = Object.fromEntries(
    Object.keys(ROWS).map((name) => [name, new CounterProcessor()]),
  );
  const handles = new Map<FacetHandle, string>();
  const stream = new Stream({
    // The cast: the stream's own storage type is not exported, and this has its two members.
    storage: storageOf(db) as never,
    path: "/x",
    onCommit: (events, after, through) => void delivery.onCommit(events, after, through),
    wakeSaid: () => delivery.pushWakeAtHead(),
  });
  const engines = Object.fromEntries(
    Object.entries(counters).map(([name, counter]) => [
      name,
      new ProcessorEngine(counter, {
        stream: {
          append: (...events) => stream.append(...events),
          read: async (afterOffset, limit) => stream.read(afterOffset, limit),
          claim: async () => undefined,
        },
        storage: checkpoints[name]!,
        fedByPushes: true,
      }),
    ]),
  );
  const delivery = new SubscriptionDelivery({
    stream,
    evaluateItxExpression: async (expression) => {
      const handle = new FacetHandle(() => {});
      handles.set(handle, JSON.stringify(expression).match(/"get","(\w+)"/)?.[1] ?? "");
      return { value: handle, validUntil: Infinity, routedTo: JSON.stringify(expression) };
    },
    refuseHeldVerb: async () => {},
    pushEventBatchToFacet: async (facet, events, range) => {
      const name = handles.get(facet as FacetHandle)!;
      if (name === "raw") return raw.processEventBatch(events, range);
      return engines[name]!.processEventBatch(events, range);
    },
    catchUpFacetFromLog: async (facet) => {
      const name = handles.get(facet as FacetHandle)!;
      if (name !== "raw") await engines[name]!.catchUpFromLog();
    },
    reconcileAlarm: () => {},
    runAsDelivery: (_events, call) => call(),
    appendCopy: async () => {},
    abortIncarnation: () => {},
    metrics: () => {},
  });
  if (first) stream.appendWakeRecord({ cause: "alarm", due: ["retry"] });
  for (const [name, consumes] of [...Object.entries(ROWS), ["raw", undefined] as const])
    if (!stream.coreReducedState.subscriptions[name])
      stream.append(
        normalizeControlEvent(
          {
            type: "events.iterate.com/itx/subscription-configured",
            payload: {
              name,
              target: `itx.builtins.facets.get('${name}').processEventBatch`,
              ...(consumes && { consumes: [...consumes] }),
            },
          },
          "/x",
        ),
      );
  /** Every push and catch-up that a commit started has ended. */
  const settled = async () => {
    for (let turn = 0; turn < 20; turn++)
      for (const name of [...Object.keys(ROWS), "raw"])
        await delivery.deliveriesQueuedFor(name);
  };
  await settled();
  for (const counter of Object.values(counters)) counter.trace.length = 0;
  raw.batches.length = 0;
  return {
    stream,
    raw,
    traces: () =>
      Object.fromEntries(Object.entries(counters).map(([name, counter]) => [name, counter.trace])),
    tick: () => stream.append({ type: TICKED })[0]!.offset,
    settled,
    /** The same storage under a new Stream, delivery and facet instances. */
    nextIncarnation: () => incarnation(db, checkpoints, raw, false),
  };
}

/** A context's storage over `db`: a read answers its rows, a write answers none. */
function storageOf(db: DatabaseSync) {
  return {
    sql: {
      exec(query: string, ...params: unknown[]) {
        const statement = db.prepare(query);
        const rows = /^\s*(select|with|pragma)/i.test(query)
          ? (statement.all(...(params as never[])) as Record<string, unknown>[])
          : (statement.run(...(params as never[])), []);
        return {
          toArray: () => rows,
          one: () => rows[0],
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN");
      try {
        const out = closure();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

// the kernel's reducer reads the host's roots when it resolves a row's target
defineItxHost({ firstPartyFacets: {} });
