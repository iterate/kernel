// The sandbox's processor and its `idle` schedule, which lives on the sandbox's context and so
// outlives the processor that `deleted` turns off. The processor runs on the in-memory stream and the
// real checkpoint table; the context's schedules are a map. And the idle clock: one schedule, set
// for the moment at which the idle period of the last known use ends, never an interval.
import type { ItxEntrypointScope } from "core-itx";
import { ProcessorEngine } from "iterate/stream/processor";
import { memoryStorage, memoryStream, reduceProcessor } from "iterate/stream/test-support";
import { expect, test, vi } from "vitest";
import { SandboxContract } from "./contract.ts";
import { lastUseOf, nextCheckAt, SandboxProcessor, type SandboxCheckDeps } from "./processor.ts";

test("a sandbox deleted by a fresh incarnation leaves no idle schedule on its context", async () => {
  const sandbox = sandboxOf({ usedAt: async () => Date.now() });
  sandbox.log.stream.append(
    { type: "events.iterate.com/sandbox/created", payload: { path: sandbox.path } },
    { type: "events.iterate.com/sandbox/started", payload: { from: "image" } },
  );
  // the first incarnation reaches the head and sets the clock
  await sandbox.incarnation().catchUpFromLog();
  await vi.waitFor(() => expect(sandbox).toMatchObject({ schedules: ["idle"] }));
  // the object slept: the delete wakes a new incarnation on the same storage, with no clock in memory
  sandbox.log.engines.push(sandbox.incarnation());
  sandbox.log.stream.append({ type: "events.iterate.com/sandbox/delete-requested", payload: {} });
  await vi.waitFor(() => expect(sandbox).toMatchObject({ deleted: 1 }));
  // exact: no schedule at all may stay on a deleted sandbox's context
  expect({ schedules: sandbox.schedules, deleted: sandbox.deleted }).toEqual({
    schedules: [],
    deleted: 1,
  });
});

const MINUTE = 60_000;
const started = [
  { type: "events.iterate.com/sandbox/created", payload: { path: "/sandbox" } },
  { type: "events.iterate.com/sandbox/started", payload: { from: "image" } },
];

test("a sandbox in use is asked once, and its schedule is set for the end of the idle period of that use", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z"), toFake: ["Date"] });
  try {
    // used two minutes ago, idle after five: the check is due in three
    const usedAt = vi.fn(async () => Date.now() - 2 * MINUTE);
    const park = vi.fn(async () => true);
    const sandbox = sandboxOf({ usedAt, park });
    sandbox.log.stream.append(...started);
    await sandbox.incarnation().catchUpFromLog();
    await vi.waitFor(() => expect(sandbox.schedules).toEqual(["idle"]));
    // exact: one instant, no interval, and nothing parked
    expect({
      when: sandbox.when("idle"),
      asked: usedAt.mock.calls.length,
      parked: park.mock.calls.length,
    }).toEqual({
      when: { at: "2026-01-01T00:03:00.000Z" },
      asked: 1,
      parked: 0,
    });
  } finally {
    vi.useRealTimers();
  }
});

test("an idle check after the period parks the sandbox and sets no schedule; one that finds a later use sets the schedule for the end of that use's period", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z"), toFake: ["Date"] });
  try {
    let used = Date.now();
    const park = vi.fn(async () => true);
    const sandbox = sandboxOf({ usedAt: async () => used, park });
    sandbox.log.stream.append(...started);
    const engine = sandbox.incarnation();
    sandbox.log.engines.push(engine);
    await engine.catchUpFromLog();
    await vi.waitFor(() =>
      expect(sandbox.when("idle")).toEqual({ at: "2026-01-01T00:05:00.000Z" }),
    );
    // the deadline came, and the sandbox was used a minute before it
    vi.setSystemTime(Date.parse("2026-01-01T00:05:00Z"));
    used = Date.parse("2026-01-01T00:04:00Z");
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    await vi.waitFor(() =>
      expect(sandbox.when("idle")).toEqual({ at: "2026-01-01T00:09:00.000Z" }),
    );
    expect(park).not.toHaveBeenCalled();
    // that deadline came with no use since
    vi.setSystemTime(Date.parse("2026-01-01T00:09:00Z"));
    sandbox.setCount = 0;
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    await vi.waitFor(() => expect(park).toHaveBeenCalledTimes(1));
    // exact: the park's own `stopped` cancels the schedule, and the check set none
    expect(sandbox.setCount).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a check that cannot ask the container still sets the schedule, a whole idle period on", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z"), toFake: ["Date"] });
  try {
    const sandbox = sandboxOf({
      usedAt: async () => {
        throw new Error("the container's object did not answer");
      },
    });
    sandbox.log.stream.append(...started);
    await sandbox.incarnation().catchUpFromLog();
    await vi.waitFor(() =>
      expect(sandbox.when("idle")).toEqual({ at: "2026-01-01T00:05:00.000Z" }),
    );
  } finally {
    vi.useRealTimers();
  }
});

test.for([
  {
    name: "a sandbox saved since its last use is checked when the idle period of that use ends",
    input: {
      usedAt: 10 * MINUTE,
      savedAt: 11 * MINUTE,
      idleAfterMs: 60 * MINUTE,
      now: 30 * MINUTE,
    },
    expected: 70 * MINUTE,
  },
  {
    name: "a sandbox used since its last save is checked when its checkpoint is due, if that is first",
    input: {
      usedAt: 12 * MINUTE,
      savedAt: 11 * MINUTE,
      idleAfterMs: 60 * MINUTE,
      now: 12 * MINUTE,
    },
    expected: 26 * MINUTE,
  },
  {
    name: "a deadline that is past is a second from now, never a loop",
    input: { usedAt: 12 * MINUTE, savedAt: 11 * MINUTE, idleAfterMs: MINUTE, now: 13 * MINUTE },
    expected: 13 * MINUTE + 1_000,
  },
])("$name", ({ input, expected }) => {
  expect(nextCheckAt(input)).toBe(expected);
});

const exposed = {
  type: "events.iterate.com/sandbox/port-exposed",
  payload: { port: 8080, name: "web", command: ["node", "/root/server.mjs"] },
};

test.for([
  {
    name: "an exposed port is in the state with its name and command",
    events: [exposed],
    expected: { 8080: { name: "web", command: ["node", "/root/server.mjs"] } },
  },
  {
    name: "a second exposure of a port replaces the first",
    events: [exposed, { ...exposed, payload: { port: 8080, name: "web" } }],
    expected: { 8080: { name: "web" } },
  },
  {
    name: "an unexposed port leaves the state, and the other ports stay",
    events: [
      exposed,
      { type: "events.iterate.com/sandbox/port-exposed", payload: { port: 9090, name: "api" } },
      { type: "events.iterate.com/sandbox/port-unexposed", payload: { port: 8080 } },
    ],
    expected: { 9090: { name: "api" } },
  },
])("$name", ({ events, expected }) => {
  // exact: a port that stayed in the state would keep its host through the sandbox's delete
  const { ports } = reduceProcessor(sandboxOf().processor(), events);
  expect({ ports }).toEqual({ ports: expected });
});

test("a sandbox whose stored state was reduced before holds existed is parked at its idle check", async () => {
  vi.useFakeTimers({ now: 0, toFake: ["Date"] });
  try {
    const park = vi.fn(async () => true);
    const sandbox = sandboxOf({ usedAt: async () => 0, park });
    const appended = sandbox.log.stream.append(...started) as unknown as { offset: number }[];
    const { holds: _holds, releasedAt: _releasedAt, ...before } = reduceProcessor(
      sandbox.processor(),
      started,
    );
    sandbox.storage.write(
      SandboxContract.slug,
      { reducerVersion: "1", reducedThroughOffset: appended.at(-1)!.offset },
      before,
      true,
    );
    const engine = sandbox.incarnation();
    sandbox.log.engines.push(engine);
    await engine.catchUpFromLog();
    vi.setSystemTime(5 * MINUTE);
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    await vi.waitFor(() => expect(park).toHaveBeenCalledTimes(1));
  } finally {
    vi.useRealTimers();
  }
});

test("an idle check delivered in one batch with a later event still sets the next schedule", async () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00Z"), toFake: ["Date"] });
  try {
    let used = Date.now();
    const sandbox = sandboxOf({ usedAt: async () => used });
    sandbox.log.stream.append(...started);
    const engine = sandbox.incarnation();
    sandbox.log.engines.push(engine);
    await engine.catchUpFromLog();
    await vi.waitFor(() =>
      expect(sandbox.when("idle")).toEqual({ at: "2026-01-01T00:05:00.000Z" }),
    );
    vi.setSystemTime(Date.parse("2026-01-01T00:05:00Z"));
    used = Date.parse("2026-01-01T00:04:00Z");
    sandbox.log.stream.append(
      { type: "events.iterate.com/sandbox/idle-check", payload: {} },
      { type: "events.iterate.com/sandbox/port-exposed", payload: { port: 8080, name: "web" } },
    );
    await vi.waitFor(() =>
      expect(sandbox.when("idle")).toEqual({ at: "2026-01-01T00:09:00.000Z" }),
    );
  } finally {
    vi.useRealTimers();
  }
});

// memoryStream stamps every event at the epoch, so a hold's clock starts there
const at = (minutes: number) => new Date(minutes * MINUTE).toISOString();

test("a held sandbox is not parked past its idle period, and is parked once released", async () => {
  vi.useFakeTimers({ now: 0, toFake: ["Date"] });
  try {
    const park = vi.fn(async () => true);
    const sandbox = sandboxOf({ usedAt: async () => 0, park });
    sandbox.log.stream.append(...started, {
      type: "events.iterate.com/sandbox/use-held",
      payload: { key: "turn" },
    });
    const engine = sandbox.incarnation();
    sandbox.log.engines.push(engine);
    await engine.catchUpFromLog();
    await vi.waitFor(() => expect(sandbox.when("idle")).toEqual({ at: at(5) }));
    vi.setSystemTime(5 * MINUTE);
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    // the hold is a use now: the next check is an idle period on
    await vi.waitFor(() => expect(sandbox.when("idle")).not.toEqual({ at: at(5) }));
    expect(Date.parse(Object(sandbox.when("idle")).at) - 10 * MINUTE).toBeLessThan(1_000);
    expect(park).not.toHaveBeenCalled();
    sandbox.log.stream.append({
      type: "events.iterate.com/sandbox/use-released",
      payload: { key: "turn" },
    });
    vi.setSystemTime(10 * MINUTE);
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    await vi.waitFor(() => expect(park).toHaveBeenCalledTimes(1));
  } finally {
    vi.useRealTimers();
  }
});

test("a hold whose release never comes lapses at maxMs, and the sandbox is parked an idle period later", async () => {
  vi.useFakeTimers({ now: 0, toFake: ["Date"] });
  try {
    const park = vi.fn(async () => true);
    const sandbox = sandboxOf({ usedAt: async () => null, park });
    sandbox.log.stream.append(...started, {
      type: "events.iterate.com/sandbox/use-held",
      payload: { key: "turn", maxMs: 20 * MINUTE },
    });
    const engine = sandbox.incarnation();
    sandbox.log.engines.push(engine);
    await engine.catchUpFromLog();
    await vi.waitFor(() => expect(sandbox.when("idle")).toEqual({ at: at(5) }));
    vi.setSystemTime(21 * MINUTE);
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    await vi.waitFor(() => expect(sandbox.when("idle")).toEqual({ at: at(25) }));
    expect(park).not.toHaveBeenCalled();
    vi.setSystemTime(25 * MINUTE);
    sandbox.log.stream.append({ type: "events.iterate.com/sandbox/idle-check", payload: {} });
    await vi.waitFor(() => expect(park).toHaveBeenCalledTimes(1));
  } finally {
    vi.useRealTimers();
  }
});

test("the last use is the latest of the container's, a release, and each hold: now while it stands, else its lapse", () => {
  const state = reduceProcessor(sandboxOf().processor(), started);
  const now = 30 * MINUTE;
  expect([
    lastUseOf(null, state, now),
    lastUseOf(MINUTE, { ...state, releasedAt: 7 * MINUTE }, now),
    lastUseOf(MINUTE, { ...state, holds: { turn: 20 * MINUTE } }, now),
    lastUseOf(MINUTE, { ...state, holds: { turn: 60 * MINUTE, other: 20 * MINUTE } }, now),
  ]).toEqual([null, 7 * MINUTE, 20 * MINUTE, now]);
});

test("a hold of a sandbox that does not run is ignored, and a stop drops every hold", () => {
  const held = { type: "events.iterate.com/sandbox/use-held", payload: { key: "turn" } };
  const stopped = { type: "events.iterate.com/sandbox/stopped", payload: { reason: "idle" } };
  expect(reduceProcessor(sandboxOf().processor(), [started[0]!, held]).holds).toEqual({});
  const after = reduceProcessor(sandboxOf().processor(), [...started, held, stopped]);
  expect({ holds: after.holds, releasedAt: after.releasedAt }).toEqual({
    holds: {},
    releasedAt: null,
  });
});

/** A sandbox's log, its context's schedules, and a new processor incarnation on demand, each on the
 *  same checkpoint table, as an object that wakes again finds its storage. */
function sandboxOf(check: Partial<SandboxCheckDeps> = {}) {
  const path = "/sandbox";
  const log = memoryStream(path);
  const storage = memoryStorage();
  const schedules = new Map<string, { when: unknown }>();
  let setCount = 0;
  // The members of the context's `itx` that the processor reaches: its schedules, and `cd("/")` for
  // the certificate it cross-posts to the mind catalog, which this test does not read.
  const itx = {
    schedules: {
      set: async (schedule: { key: string; when: unknown }) => {
        setCount += 1;
        schedules.set(schedule.key, schedule);
      },
      cancel: async (key: string) => void schedules.delete(key),
    },
    cd: () => ({ append: async () => [] }),
    [Symbol.dispose]() {},
  } as unknown as ItxEntrypointScope & Disposable;
  const processor = () =>
    new SandboxProcessor(
      SandboxContract,
      () => itx,
      () => path,
      // the container's erase
      { teardown: async () => {} },
      { usedAt: async () => null, park: async () => true, checkpoint: async () => {}, ...check },
    );
  return {
    path,
    log,
    storage,
    processor,
    incarnation: () => new ProcessorEngine(processor(), { stream: log.stream, storage }),
    get schedules() {
      return [...schedules.keys()];
    },
    when: (key: string) => schedules.get(key)?.when,
    get setCount() {
      return setCount;
    },
    set setCount(count: number) {
      setCount = count;
    },
    get deleted() {
      return log.events.filter((event) => event.type === "events.iterate.com/sandbox/deleted")
        .length;
    },
  };
}
