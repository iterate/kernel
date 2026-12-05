// catalog-replay.test.ts — the agents catalog's version re-reduce over a long log on `/agents`
// (iterate.com had 492k events over 6,500 agents on 5 Dec 2026, and its re-reduce died on the CPU
// limit): `reduceRun` folds a page as `reduce` folds it event by event, a re-reduce cut off midway
// goes on from its progress, and 500k events re-reduce in seconds.
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { ProcessorEngine, type ProcessorStream, type StreamEvent } from "../stream/processor.ts";
import { memoryStorage } from "../stream/test-support.ts";
import { AgentCatalogProcessor, type AgentCatalogState } from "./catalog.ts";
import { longLog } from "./test-support.ts";

const EVENTS = Number(process.env.CATALOG_REPLAY_EVENTS || 500_000);
/** A sample of a real `/agents` log, one event a line, read when the variable names it. */
const SAMPLE = process.env.CATALOG_REPLAY_SAMPLE;

test("reduceRun folds each page of a log to the state reduce folds event by event", () => {
  const log = longLog(20_000, 400);
  const processor = catalog();
  let byEvent = processor.contract.initialState();
  let byRun = byEvent;
  for (let at = 0; at < log.length; at += 500) {
    const page = log.slice(at, at + 500);
    const before = byEvent;
    for (const event of page) byEvent = processor.reduce({ state: byEvent, event } as never) ?? byEvent;
    byRun = processor.reduceRun({ state: byRun, events: page } as never) ?? byRun;
    expect(byRun).toEqual(byEvent);
    // the state that went in is not changed
    expect(processor.reduceRun({ state: deepFrozen(before), events: page } as never)).toEqual(
      byEvent,
    );
  }
  expect(Object.keys(byRun.agents).some((path) => path.startsWith("/elsewhere/"))).toBe(true);
  expect(Object.keys(byRun.deleted).length).toBeGreaterThan(0);
});

test.skipIf(!SAMPLE)("reduceRun folds a real /agents log as reduce does", () => {
  const log = readFileSync(SAMPLE!, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ ...JSON.parse(line), path: "/agents" }) as StreamEvent);
  const processor = catalog();
  const consumed = log.filter((event) => processor.contract.consumes.includes(event.type));
  let byEvent = processor.contract.initialState();
  let byRun = byEvent;
  for (let at = 0; at < consumed.length; at += 500) {
    const page = consumed.slice(at, at + 500);
    for (const event of page) byEvent = processor.reduce({ state: byEvent, event } as never) ?? byEvent;
    byRun = processor.reduceRun({ state: byRun, events: page } as never) ?? byRun;
    expect(byRun).toEqual(byEvent);
  }
  console.info({
    sample: SAMPLE,
    events: log.length,
    consumed: consumed.length,
    agents: Object.keys(byRun.agents).length,
    deleted: Object.keys(byRun.deleted).length,
  });
});

test("a re-reduce cut off midway goes on from its progress, and ends with the state of one whole run", async () => {
  const log = longLog(120_000, 300);
  const processor = catalog();
  const storage = memoryStorage();
  stale(storage, processor, log.length);
  // the first incarnation dies after 150 pages, past one progress write
  let pages = 0;
  const dying = logStream(log, () => {
    if (++pages > 150) throw new Error("Worker exceeded CPU time limit");
  });
  await expect(
    new ProcessorEngine(processor, { stream: dying, storage }).catchUpFromLog(),
  ).rejects.toThrow("CPU time limit");
  const reads: number[] = [];
  const next = new ProcessorEngine(catalog(), {
    stream: logStream(log, (after) => void reads.push(after)),
    storage,
  });
  const { state, offset } = await next.snapshot();
  expect(reads[0]).toBe(50_000);
  expect(offset).toBe(log.length);
  const whole = new ProcessorEngine(catalog(), { stream: logStream(log), storage: fresh(log) });
  expect(state).toEqual((await whole.snapshot()).state);
  expect(storage.read("agents#rereduce")).toBeUndefined();
});

test(`a version bump re-reduces ${String(EVENTS)} events over 6,500 agents in seconds`, async () => {
  const log = longLog(EVENTS, 6_500);
  const processor = catalog();
  const storage = memoryStorage();
  stale(storage, processor, log.length);
  let readMs = 0;
  let reduceMs = 0;
  const timed = logStream(log);
  const read = timed.read;
  timed.read = async (...args) => {
    const started = performance.now();
    try {
      return await read(...args);
    } finally {
      readMs += performance.now() - started;
    }
  };
  const reduceRun = processor.reduceRun.bind(processor);
  processor.reduceRun = (args) => {
    const started = performance.now();
    try {
      return reduceRun(args);
    } finally {
      reduceMs += performance.now() - started;
    }
  };
  const engine = new ProcessorEngine(processor, { stream: timed, storage });
  const started = performance.now();
  await engine.catchUpFromLog();
  const ms = performance.now() - started;
  const { state, offset } = await engine.snapshot();
  console.info({
    events: EVENTS,
    agents: Object.keys(state.agents).length,
    replayMs: Math.round(ms),
    readMs: Math.round(readMs),
    reduceMs: Math.round(reduceMs),
    validateAndRestMs: Math.round(ms - readMs - reduceMs),
    stateBytes: JSON.stringify(state).length,
  });
  expect(offset).toBe(log.length);
  expect(ms).toBeLessThan(Math.max(5_000, EVENTS / 10));
}, 300_000);

function deepFrozen<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFrozen(child);
  }
  return value;
}

function catalog() {
  return new AgentCatalogProcessor(() => ({ cd: () => ({}), [Symbol.dispose]() {} }) as never);
}

/** A checkpoint of another version through `offset`: the next catch-up re-reduces. */
function stale(
  storage: ReturnType<typeof memoryStorage>,
  processor: AgentCatalogProcessor,
  offset: number,
) {
  storage.write(
    processor.contract.slug,
    { reducerVersion: "an older one", reducedThroughOffset: offset },
    processor.contract.initialState() satisfies AgentCatalogState,
    true,
  );
}

function fresh(log: StreamEvent[]) {
  const storage = memoryStorage();
  stale(storage, catalog(), log.length);
  return storage;
}

/** The log as a stream reads it: pages by offset, which here is the index plus one. `onRead` sees
 *  each read's floor first, and may throw. */
function logStream(log: StreamEvent[], onRead?: (after: number) => void): ProcessorStream {
  return {
    append: () => Promise.reject(new Error("the replay appends nothing")),
    read: (afterOffset = 0, limit = 500) => {
      onRead?.(afterOffset);
      const events = log.slice(afterOffset, afterOffset + limit);
      const through = events.at(-1)?.offset ?? afterOffset;
      return Promise.resolve({
        events,
        scannedThroughOffset: through,
        atHead: through >= log.length,
      });
    },
    claim: () => Promise.resolve(),
  };
}
