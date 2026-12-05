import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { ReadEventsOptions, StreamPage } from "../api.ts";
import { codedError } from "../lib.ts";
import { consumesEvent, type StreamEvent, type StreamEventInput } from "../stream/processor.ts";
import { connectEventLog, readEventPage, type EventLogItx } from "./event-log.ts";

type RealStreamInstance = {
  append(...inputs: StreamEventInput[]): StreamEvent[];
  read(afterOffset?: number, limit?: number, options?: ReadEventsOptions): StreamPage;
  startNewVersion(
    input: { reason?: string },
    caller: undefined,
  ): { ended: StreamEvent; created: StreamEvent };
};
const hostMod = (await import(
  new URL("../../../itx/src/host.ts", import.meta.url).pathname
)) as { defineItxHost(input: { firstPartyFacets: Record<string, never> }): void };
const streamMod = (await import(
  new URL("../../../itx/src/stream/stream.ts", import.meta.url).pathname
)) as {
  READ_SCAN_BUDGET_BYTES: number;
  READ_SCAN_BUDGET_ROWS: number;
  Stream: new (opts: {
    storage: unknown;
    deployId: string;
    path: string;
    onCommit: (batch: StreamEvent[]) => void;
  }) => RealStreamInstance;
};
const { READ_SCAN_BUDGET_BYTES, READ_SCAN_BUDGET_ROWS, Stream } = streamMod;
hostMod.defineItxHost({ firstPartyFacets: {} });

// ── real Stream harness over in-memory SQLite ──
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

type RecordedRead = {
  afterOffset: number | undefined;
  limit: number | undefined;
  options: ReadEventsOptions | undefined;
  returned: number;
  scannedThroughOffset: number;
  atHead: boolean;
  atStart?: boolean;
  stoppedBy?: "rows" | "size";
  version?: number;
};

function realContext() {
  const db = new DatabaseSync(":memory:");
  const rows: {
    consumes: string[] | undefined;
    deliver: (batch: StreamEvent[]) => void;
    disposed: boolean;
  }[] = [];
  const reads: RecordedRead[] = [];
  let readHook:
    | ((
        callIndex: number,
        afterOffset: number | undefined,
        limit: number | undefined,
        options: ReadEventsOptions | undefined,
      ) => Promise<void> | void)
    | undefined;
  let unavailableReads = 0;

  let suppressDeliver = false;
  const deliverLive = (committed: StreamEvent[]) => {
    if (suppressDeliver) return;
    for (const row of rows) {
      if (row.disposed) continue;
      const matched = committed.filter((e) => consumesEvent(row.consumes, e));
      if (matched.length > 0) row.deliver(matched);
    }
  };

  const openStream = () =>
    new Stream({
      storage: storageOf(db) as never,
      deployId: "test",
      path: "/agents/example",
      onCommit: (batch) => deliverLive(batch),
    });

  let stream = openStream();
  stream.append({ type: "events.iterate.com/itx/created", payload: { path: "/agents/example" } });

  const itx: EventLogItx = {
    async subscribe(input) {
      const row = {
        consumes: input.consumes,
        deliver: (batch: StreamEvent[]) => input.target(batch, undefined),
        disposed: false,
      };
      rows.push(row);
      return {
        [Symbol.dispose]() {
          row.disposed = true;
        },
      };
    },
    async readEvents(afterOffset, limit, options) {
      const callIndex = reads.length;
      if (readHook) await readHook(callIndex, afterOffset, limit, options);
      if (unavailableReads > 0) {
        unavailableReads -= 1;
        throw codedError("UNAVAILABLE", "the context restarts", {
          kind: "deploy-reset",
          retryAfterMs: 1,
        });
      }
      await Promise.resolve();
      const page = stream.read(afterOffset, limit, options);
      reads.push({
        afterOffset,
        limit,
        options,
        returned: page.events.length,
        scannedThroughOffset: page.scannedThroughOffset,
        atHead: page.atHead,
        atStart: page.atStart,
        stoppedBy: page.stoppedBy,
        version: page.version,
      });
      return page;
    },
  };

  return {
    itx,
    get stream() {
      return stream;
    },
    reads,
    rows,
    append(...inputs: StreamEventInput[]) {
      return stream.append(...inputs);
    },
    setReadHook(hook: typeof readHook) {
      readHook = hook;
    },
    refuseReads(count: number) {
      unavailableReads = count;
    },
    startNewVersion(after: StreamEventInput[] = [], deliver = true) {
      const activeBefore = rows.filter((row) => !row.disposed);
      suppressDeliver = true;
      let ended: StreamEvent;
      let created: StreamEvent;
      try {
        ({ ended, created } = stream.startNewVersion({ reason: "start over" }, undefined));
        stream = openStream();
        if (deliver) {
          for (const row of activeBefore) row.deliver([ended, created]);
        }
        if (after.length > 0) {
          const appended = stream.append(...after);
          if (deliver) {
            suppressDeliver = false;
            deliverLive(appended);
          }
        }
      } finally {
        suppressDeliver = false;
      }
      return { ended, created };
    },
  };
}

const offsetsOf = (events: StreamEvent[]) => events.map((e) => e.offset);

async function settle() {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
}

// ── 1. Real SQL floor with `before` + `afterOffset` ──
test("real Stream: before with afterOffset enforces strict offset > afterOffset AND offset < before", () => {
  const ctx = realContext();
  for (let i = 0; i < 10; i += 1) {
    ctx.append({ type: "events.iterate.com/test/msg", payload: { i } });
  }
  const page = ctx.stream.read(3, 20, { before: 8, types: ["events.iterate.com/test/msg"] });
  expect(offsetsOf(page.events)).toEqual([4, 5, 6, 7]);
  expect(page.atStart).toBe(true);
  expect(page.scannedThroughOffset).toBe(4);
});

// ── 2. Exported readEventPage (both directions + retryWhileUnavailable) ──
test("readEventPage reads both directions, reports short pages at once, and retries UNAVAILABLE", async () => {
  const ctx = realContext();
  const listedOffsets: number[] = [];
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 6_000; i += 1) {
    const listed = i === 500 || i === 5_500;
    batch.push({
      type: listed ? "events.iterate.com/thread/replied" : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }
  const appended = ctx.append(...batch);
  for (const e of appended) {
    if (e.type === "events.iterate.com/thread/replied") listedOffsets.push(e.offset);
  }

  ctx.refuseReads(2);
  const downChunks: number[][] = [];
  const down = await readEventPage(ctx.itx, {
    limit: 5,
    before: true,
    types: ["events.iterate.com/thread/replied"],
    onPage: (events) => downChunks.push(offsetsOf(events)),
  });
  expect(down).toBeDefined();
  expect(offsetsOf(down!.events)).toEqual(listedOffsets);
  expect(down!.atHead).toBe(true);
  expect(down!.atStart).toBe(true);
  expect(downChunks).toEqual([[listedOffsets[1]], [listedOffsets[0]]]);

  const upChunks: number[][] = [];
  const up = await readEventPage(ctx.itx, {
    afterOffset: 0,
    limit: 5,
    types: ["events.iterate.com/thread/replied"],
    onPage: (events) => upChunks.push(offsetsOf(events)),
  });
  expect(up).toBeDefined();
  expect(offsetsOf(up!.events)).toEqual(listedOffsets);
  expect(up!.atHead).toBe(true);
  expect(upChunks).toEqual([[listedOffsets[0]], [listedOffsets[1]]]);
});

// ── 3. Bounds: 5,000 rows per call + short pages published as they come ──
test("5,000-row scan bound: multi-call tail publishes short pages as they arrive and collects every listed row once", async () => {
  const ctx = realContext();
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 11_000; i += 1) {
    const listed = i === 500 || i === 5_500 || i === 10_500;
    batch.push({
      type: listed ? "events.iterate.com/thread/replied" : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }
  const appended = ctx.append(...batch);
  const expected = appended
    .filter((e) => e.type === "events.iterate.com/thread/replied")
    .map((e) => e.offset);

  let releaseSecond = () => {};
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  ctx.setReadHook(async (callIndex) => {
    if (callIndex === 1) await secondGate;
  });

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: ["events.iterate.com/thread/replied"],
  });

  await vi.waitFor(() => expect(offsetsOf(log.get().events)).toEqual([expected[2]]));
  expect(log.get().caughtUp).toBe(false);
  expect(ctx.reads[0]?.stoppedBy).toBe("rows");
  expect(READ_SCAN_BUDGET_ROWS).toBe(5_000);

  releaseSecond();
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));

  expect(offsetsOf(log.get().events)).toEqual(expected);
  expect(log.get().older).toEqual({ loading: false, exhausted: true });
  expect(ctx.reads.filter((r) => r.stoppedBy === "rows").length).toBeGreaterThanOrEqual(2);
  log.dispose();
});

// ── 4. Bounds: 8 MiB byte scan bound + short pages published as they come ──
test("8 MiB scan bound: multi-call tail stops by size, publishes short pages as they arrive, and collects every listed row once", async () => {
  const ctx = realContext();
  const bigPad = "x".repeat(20_000);
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 950; i += 1) {
    if (i === 100 || i === 500 || i === 900) {
      batch.push({ type: "events.iterate.com/thread/replied", payload: { i } });
    } else {
      batch.push({ type: "events.iterate.com/itx/woken", payload: { i, pad: bigPad } });
    }
  }
  const appended = ctx.append(...batch);
  const expected = appended
    .filter((e) => e.type === "events.iterate.com/thread/replied")
    .map((e) => e.offset);

  let releaseSecond = () => {};
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  ctx.setReadHook(async (callIndex) => {
    if (callIndex === 1) await secondGate;
  });

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: ["events.iterate.com/thread/replied"],
  });

  await vi.waitFor(() => expect(offsetsOf(log.get().events)).toEqual([expected[2]]));
  expect(log.get().caughtUp).toBe(false);
  expect(ctx.reads[0]?.stoppedBy).toBe("size");
  expect(READ_SCAN_BUDGET_BYTES).toBe(8 * 1024 * 1024);

  releaseSecond();
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));

  expect(offsetsOf(log.get().events)).toEqual(expected);
  expect(log.get().older).toEqual({ loading: false, exhausted: true });
  expect(ctx.reads.filter((r) => r.stoppedBy === "size").length).toBeGreaterThanOrEqual(2);
  log.dispose();
});

// ── 5. Two mixes: sparse (0.4% listed) and live chat log (2,533 rows) ──
test("sparse mix (0.4% listed): tail and loadOlder collect every listed row once to atStart", async () => {
  const ctx = realContext();
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 10_000; i += 1) {
    const listed = i % 250 === 0;
    batch.push({
      type: listed ? "events.iterate.com/thread/replied" : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }
  const appended = ctx.append(...batch);
  const expected = appended
    .filter((e) => e.type === "events.iterate.com/thread/replied")
    .map((e) => e.offset);
  expect(expected).toHaveLength(40);

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 25,
    types: ["events.iterate.com/thread/replied"],
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(expected.slice(-25));
  expect(log.get().older.exhausted).toBe(false);

  log.loadOlder();
  await vi.waitFor(() => expect(log.get().older.exhausted).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(expected);
  log.dispose();
});

test("live chat log mix (2,533 rows): tail and loadOlder return every listed row once and zero unlisted rows", async () => {
  const ctx = realContext();
  const listedTypes = [
    "events.iterate.com/thread/replied",
    "events.iterate.com/llm-request/started",
    "events.iterate.com/llm-request/finished",
    "events.iterate.com/activity/updated",
    "events.iterate.com/itx/run-started",
    "events.iterate.com/itx/run-finished",
    "events.iterate.com/agent/context-added",
    "events.iterate.com/agent/summary-updated",
    "events.iterate.com/agent-ui/message-sent",
  ];
  const counts: [string, number, string?][] = [
    ["events.iterate.com/thread/replied", 324],
    ["events.iterate.com/llm-request/started", 81],
    ["events.iterate.com/llm-request/finished", 81],
    ["events.iterate.com/activity/updated", 134],
    ["events.iterate.com/itx/run-started", 54],
    ["events.iterate.com/itx/run-finished", 53],
    ["events.iterate.com/agent/context-added", 69],
    ["events.iterate.com/agent/summary-updated", 54],
    ["events.iterate.com/agent-ui/message-sent", 66],
    ["events.iterate.com/itx/woken", 920],
    ["events.iterate.com/schedule/fired", 372],
    ["events.iterate.com/llm/raw-request", 54, "p".repeat(160_000)],
    ["events.iterate.com/timer/tick", 102],
    ["events.iterate.com/itx/internal-note", 169],
  ];
  const entries: StreamEventInput[] = [];
  const total = counts.reduce((sum, [, n]) => sum + n, 0);
  expect(total).toBe(2_533);
  const remaining = counts.map(([type, n, pad]) => ({ type, n, pad }));
  for (let i = 0; i < total; i += 1) {
    const slot = remaining.find((entry) => entry.n > 0 && (i + entry.n) % 3 === 0) ??
      remaining.find((entry) => entry.n > 0)!;
    slot.n -= 1;
    entries.push({
      type: slot.type,
      payload: slot.pad ? { i, body: slot.pad } : { i },
    });
  }
  const appended = ctx.append(...entries);
  const listedSet = new Set(listedTypes);
  const expected = appended.filter((e) => listedSet.has(e.type)).map((e) => e.offset);
  expect(expected).toHaveLength(916);

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 100,
    types: listedTypes,
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(expected.slice(-100));

  for (let i = 0; i < 15 && !log.get().older.exhausted; i += 1) {
    const before = log.get().events.length;
    log.loadOlder();
    await vi.waitFor(() =>
      expect(log.get().events.length > before || log.get().older.exhausted).toBe(true),
    );
    await vi.waitFor(() => expect(log.get().older.loading).toBe(false));
  }
  expect(log.get().older.exhausted).toBe(true);
  expect(offsetsOf(log.get().events)).toEqual(expected);
  expect(log.get().events.every((e) => listedSet.has(e.type))).toBe(true);
  log.dispose();
});

// ── 6. No types, by rows ──
test("no types, by rows: tail returns newest N rows, loadOlder steps by N without doubling to atStart", async () => {
  const ctx = realContext();
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 64; i += 1) {
    batch.push({
      type: i % 2 === 0 ? "events.iterate.com/thread/replied" : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }
  ctx.append(...batch);
  // 1 (itx/created) + 64 = 65 total rows (offsets 1..65)
  const log = connectEventLog(ctx.itx, { consumes: ["*"], history: "tail", rows: 25 });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(Array.from({ length: 25 }, (_, i) => 41 + i));
  expect(log.get().older.exhausted).toBe(false);
  expect(ctx.reads[0]).toMatchObject({ afterOffset: 0, limit: 25, options: { before: true } });

  log.loadOlder();
  await vi.waitFor(() => expect(log.get().events).toHaveLength(50));
  expect(offsetsOf(log.get().events)).toEqual(Array.from({ length: 50 }, (_, i) => 16 + i));
  expect(log.get().older.exhausted).toBe(false);
  expect(ctx.reads[1]).toMatchObject({ afterOffset: 0, limit: 25, options: { before: 41 } });

  log.loadOlder();
  await vi.waitFor(() => expect(log.get().older.exhausted).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(Array.from({ length: 65 }, (_, i) => 1 + i));
  expect(ctx.reads[2]).toMatchObject({ afterOffset: 0, limit: 25, options: { before: 16 } });
  log.dispose();
});

// ── 7. Reconnect with rows appended meanwhile ──
test("reconnect with rows appended meanwhile: joined list holds every listed row in [lowest held, head] with no hole or duplicate", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  for (let i = 1; i <= 60; i += 1) {
    ctx.append({
      type: i % 2 === 0 ? listed : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }

  const first = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: [listed],
  });
  await vi.waitFor(() => expect(first.get().caughtUp).toBe(true));
  first.loadOlder();
  await vi.waitFor(() => expect(first.get().events).toHaveLength(20));
  const saved = first.get().events;
  const savedLast = saved.at(-1)!;
  const lowestHeld = saved[0]!.offset;
  first.dispose();

  for (let i = 61; i <= 76; i += 1) {
    ctx.append({
      type: i % 2 === 0 ? listed : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }

  const second = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: [listed],
    since: savedLast.offset,
  });
  await vi.waitFor(() => expect(second.get().caughtUp).toBe(true));
  const fresh = second.get().events;
  expect(fresh[0]?.offset).toBe(savedLast.offset);
  const merged = [...saved, ...fresh.filter((e) => e.offset > savedLast.offset)];

  const allListedInRange = ctx.stream
    .read(lowestHeld - 1, 1000, { types: [listed] })
    .events.map((e) => e.offset);
  expect(offsetsOf(merged)).toEqual(allListedInRange);
  expect(new Set(offsetsOf(merged)).size).toBe(merged.length);
  second.dispose();
});

// ── 8. Append between subscribe and first read ──
test("an append between subscribe and first read is held once", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  for (let i = 1; i <= 10; i += 1) ctx.append({ type: listed, payload: { i } });

  let releaseRead = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  ctx.setReadHook(async (callIndex) => {
    if (callIndex === 0) await gate;
  });

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 20,
    types: [listed],
  });
  await vi.waitFor(() => expect(ctx.rows).toHaveLength(1));

  const [raced] = ctx.append({ type: listed, payload: { i: 11 } });
  await vi.waitFor(() => expect(offsetsOf(log.get().events)).toEqual([raced!.offset]));
  expect(log.get()).toMatchObject({ caughtUp: false, older: { loading: true, exhausted: false } });

  releaseRead();
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  const expected = ctx.stream.read(0, 100, { types: [listed] }).events.map((e) => e.offset);
  expect(offsetsOf(log.get().events)).toEqual(expected);
  expect(log.get().events.filter((e) => e.offset === raced!.offset)).toHaveLength(1);
  log.dispose();
});

// ── 9. Version border during a read and between reads ──
test("version border during a read and between reads clears earlier version, re-subscribes, and reads new version by rows", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const v1Batch: StreamEventInput[] = [];
  for (let i = 1; i <= 6_000; i += 1) {
    v1Batch.push({
      type: i === 500 || i === 5_500 ? listed : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }
  ctx.append(...v1Batch);

  // Border DURING a multi-call read
  let releaseSecond = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  ctx.setReadHook(async (callIndex) => {
    if (callIndex === 1) await gate;
  });

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: [listed],
  });
  await vi.waitFor(() => expect(log.get().events).toHaveLength(1));
  expect(log.get().caughtUp).toBe(false);

  const v2 = ctx.startNewVersion([
    { type: "events.iterate.com/itx/woken", payload: { v: 2 } },
    { type: listed, payload: { v: 2, n: 1 } },
    { type: listed, payload: { v: 2, n: 2 } },
  ]);
  releaseSecond();

  await vi.waitFor(() => expect(log.get()).toMatchObject({ version: 2, caughtUp: true }));
  const v2Listed = ctx.stream.read(0, 100, { types: [listed] }).events.map((e) => e.offset);
  expect(offsetsOf(log.get().events)).toEqual(v2Listed);
  expect(log.get().events.every((e) => e.offset > v2.created.offset)).toBe(true);
  expect(log.get().older.exhausted).toBe(true);
  expect(ctx.rows.map((r) => r.disposed)).toEqual([true, false]);

  // Border BETWEEN reads (after caught up)
  const v3 = ctx.startNewVersion([
    { type: listed, payload: { v: 3, n: 1 } },
    { type: "events.iterate.com/itx/woken", payload: { v: 3 } },
  ]);
  await vi.waitFor(() => expect(log.get()).toMatchObject({ version: 3, caughtUp: true }));
  const v3Listed = ctx.stream.read(0, 100, { types: [listed] }).events.map((e) => e.offset);
  expect(offsetsOf(log.get().events)).toEqual(v3Listed);
  expect(log.get().tableVersion).toBeGreaterThanOrEqual(v3.created.offset);
  expect(ctx.rows.map((r) => r.disposed)).toEqual([true, true, false]);
  log.dispose();
});

// ── 10. since: joined, far behind (5,000 listed rows), another version ──
test("since joined (2 new rows): one call with floor since - 1 returns since as lowest row and loadOlder continues cleanly", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const allListed: number[] = [];
  for (let i = 1; i <= 40; i += 1) {
    const [e] = ctx.append({
      type: i % 2 === 0 ? listed : "events.iterate.com/itx/woken",
      payload: { i },
    });
    if (e!.type === listed) allListed.push(e!.offset);
  }
  const since = allListed.at(-3)!; // 2 newer listed rows exist

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: [listed],
    since,
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(ctx.reads).toHaveLength(1);
  expect(ctx.reads[0]).toMatchObject({
    afterOffset: since - 1,
    limit: 10,
    options: { before: true, types: [listed] },
    atStart: true,
  });
  expect(offsetsOf(log.get().events)).toEqual(allListed.slice(-3));
  expect(log.get().older.exhausted).toBe(false);

  log.loadOlder();
  await vi.waitFor(() => expect(log.get().events).toHaveLength(13));
  expect(offsetsOf(log.get().events)).toEqual(allListed.slice(-13));
  log.dispose();
});

test("since far behind (5,000 listed rows behind): same call count as plain open and head page replaces copy", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 5_100; i += 1) batch.push({ type: listed, payload: { i } });
  const appended = ctx.append(...batch);
  const since = appended[99]!.offset; // 5,000 listed rows behind head

  const plainLog = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 20,
    types: [listed],
  });
  await vi.waitFor(() => expect(plainLog.get().caughtUp).toBe(true));
  const plainCalls = ctx.reads.length;
  const plainOffsets = offsetsOf(plainLog.get().events);
  plainLog.dispose();

  const readsBefore = ctx.reads.length;
  const sinceLog = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 20,
    types: [listed],
    since,
  });
  await vi.waitFor(() => expect(sinceLog.get().caughtUp).toBe(true));
  const sinceCalls = ctx.reads.length - readsBefore;

  expect(plainCalls).toBe(1);
  expect(sinceCalls).toBe(plainCalls);
  expect(offsetsOf(sinceLog.get().events)).toEqual(plainOffsets);
  expect(sinceLog.get().events[0]!.offset).toBeGreaterThan(since);
  expect(sinceLog.get().older.exhausted).toBe(false);
  sinceLog.dispose();
});

test("since from an earlier version: one call returns only the current version and replaces the copy", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const v1 = ctx.append(
    ...Array.from({ length: 50 }, (_, i) => ({ type: listed, payload: { v: 1, i } })),
  );
  const v1Since = v1[39]!.offset;

  const { created } = ctx.startNewVersion(
    Array.from({ length: 5 }, (_, i) => ({ type: listed, payload: { v: 2, i } })),
    false,
  );

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 20,
    types: [listed],
    since: v1Since,
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));

  expect(ctx.reads).toHaveLength(1);
  expect(log.get().version).toBe(2);
  expect(log.get().events).toHaveLength(5);
  expect(log.get().events.every((e) => e.offset > created.offset)).toBe(true);
  expect(log.get().events.some((e) => e.offset === v1Since)).toBe(false);
  expect(log.get().older.exhausted).toBe(true);
  log.dispose();
});

test("since above head (recreated shorter log): head page replaces copy", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const appended = ctx.append(
    ...Array.from({ length: 12 }, (_, i) => ({ type: listed, payload: { i } })),
  );
  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 20,
    types: [listed],
    since: 500,
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(appended.map((e) => e.offset));
  expect(log.get().older.exhausted).toBe(true);
  log.dispose();
});

// ── 11. Old kernel (hand-made page fake: real 7f25f4e Stream always sets atStart on before) ──
test("old kernel (before page missing atStart): refuses with an error naming kernel 5376556 or later", async () => {
  const oldKernelItx: EventLogItx = {
    async subscribe() {
      return { [Symbol.dispose]() {} };
    },
    async readEvents() {
      // Pre-5376556 kernels ignore unknown `before`/`types` options and omit `atStart`.
      return {
        events: [],
        atHead: true,
        scannedThroughOffset: 0,
      };
    },
  };

  await expect(readEventPage(oldKernelItx, { limit: 10, before: true })).rejects.toThrow(
    /5376556.*kernel must move|kernel must move.*5376556/i,
  );

  const log = connectEventLog(oldKernelItx, { consumes: ["*"], history: "tail", rows: 10 });
  await vi.waitFor(() => expect(log.get().error).toBeDefined());
  expect(log.get().error).toMatch(/5376556/);
  expect(log.get().error).toMatch(/kernel must move/i);
  expect(log.get().caughtUp).toBe(false);
  log.dispose();
});

// ── 12. Unlisted live rows: STEP 1 rule (both halves) ──
test("unlisted live rows update client state (head, tableVersion, actors, version border) and are dropped from published events", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const [initial] = ctx.append({ type: listed, payload: { n: 1 } });

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 20,
    types: [listed],
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual([initial!.offset]);

  const [subEvent] = ctx.append({
    type: "events.iterate.com/itx/subscription-configured",
    payload: { name: "proc-1", target: null },
    source: { origin: "/", principal: { actor: "user_live", email: "alex@example.com" } },
  });
  const [wokenEvent] = ctx.append({
    type: "events.iterate.com/itx/woken",
    payload: { cause: "call" },
  });
  await settle();

  // Half 1: client used unlisted live rows for head, tableVersion, and actors
  expect(log.get().head).toBe(wokenEvent!.offset);
  expect(log.get().tableVersion).toBe(subEvent!.offset);
  expect(log.get().actors.map((a) => a.actor)).toEqual(["user_live"]);
  // Half 2: published events drops unlisted live rows
  expect(offsetsOf(log.get().events)).toEqual([initial!.offset]);

  // Listed live row still enters published events
  const [replied] = ctx.append({ type: listed, payload: { n: 2 } });
  await vi.waitFor(() => expect(offsetsOf(log.get().events)).toEqual([initial!.offset, replied!.offset]));

  // Unlisted version border still transitions version and is omitted from events
  ctx.startNewVersion([{ type: listed, payload: { n: 3 } }]);
  await vi.waitFor(() => expect(log.get()).toMatchObject({ version: 2, caughtUp: true }));
  expect(log.get().events.every((e) => e.type === listed)).toBe(true);
  expect(log.get().events).toHaveLength(1);
  log.dispose();
});

test("readEventPage stop() aborts multi-call reads and returns undefined", async () => {
  const ctx = realContext();
  const batch: StreamEventInput[] = Array.from({ length: 6_000 }, (_, i) => ({
    type: i === 5_500 ? "events.iterate.com/thread/replied" : "events.iterate.com/itx/woken",
    payload: { i },
  }));
  ctx.append(...batch);
  let stopped = false;
  const page = await readEventPage(ctx.itx, {
    limit: 5,
    before: true,
    types: ["events.iterate.com/thread/replied"],
    stop: () => stopped,
    onPage: () => {
      stopped = true;
    },
  });
  expect(page).toBeUndefined();
  expect(ctx.reads).toHaveLength(1);
});

test("history: all with types reads forward through readEventPage to atHead", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const batch: StreamEventInput[] = Array.from({ length: 6_000 }, (_, i) => ({
    type: i === 500 || i === 5_500 ? listed : "events.iterate.com/itx/woken",
    payload: { i },
  }));
  const appended = ctx.append(...batch);
  const expected = appended.filter((e) => e.type === listed).map((e) => e.offset);

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "all",
    rows: 10,
    types: [listed],
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual(expected);
  expect(log.get().older.exhausted).toBe(true);
  log.dispose();
});

// ── 13. F1: consumed ephemeral live row passes `types`; unlisted durable live row does not ──
test("F1: consumed ephemeral row of an unlisted type keeps ephemeral: true on real Stream and reaches events when types is set; unlisted durable live row does not", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const frameType = "events.iterate.com/llm-request/response-frame-received";
  const unconsumedEphemeralType = "events.iterate.com/agent-ui/typing";
  const [initial] = ctx.append({ type: listed, payload: { n: 1 } });
  expect(initial!.ephemeral).toBeUndefined();

  const log = connectEventLog(ctx.itx, {
    consumes: ["*", frameType],
    history: "tail",
    rows: 20,
    types: [listed],
  });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(offsetsOf(log.get().events)).toEqual([initial!.offset]);

  const [frame] = ctx.append({
    type: frameType,
    ephemeral: true,
    payload: { delta: "Hello" },
  });
  const [typing] = ctx.append({
    type: unconsumedEphemeralType,
    ephemeral: true,
    payload: { typing: true },
  });
  const [woken] = ctx.append({
    type: "events.iterate.com/itx/woken",
    payload: { cause: "call" },
  });
  // Proof on real Stream: committed ephemeral row carries ephemeral: true; durable omits it.
  expect(frame!.ephemeral).toBe(true);
  expect(typing!.ephemeral).toBe(true);
  expect(woken!.ephemeral).toBeUndefined();

  await vi.waitFor(() => expect(log.get().head).toBe(woken!.offset));
  await settle();

  // Consumed unlisted ephemeral reaches published events (retaining ephemeral: true after toStreamEvents);
  // unlisted durable live row and unconsumed ephemeral do not.
  expect(offsetsOf(log.get().events)).toEqual([initial!.offset, frame!.offset]);
  expect(log.get().events[0]?.ephemeral).toBeUndefined();
  expect(log.get().events[1]?.ephemeral).toBe(true);
  log.dispose();
});

// ── 14. F2: no-option offset path ignores a later version on a subsequent page (byte-for-byte 7f25f4e) ──
test("F2: no-option offset read ignores a later version on a subsequent page, matching 7f25f4e", async () => {
  const ctx = realContext();
  const batch: StreamEventInput[] = Array.from({ length: 2_500 }, (_, i) => ({
    type: "events.iterate.com/thread/replied",
    payload: { i },
  }));
  ctx.append(...batch);

  const log = connectEventLog(ctx.itx, { consumes: ["*"], history: "tail" });
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));
  expect(log.get().version).toBe(1);
  expect(log.get().older.exhausted).toBe(false);
  expect(log.get().events).toHaveLength(1_000);
  expect(ctx.rows).toHaveLength(1);

  const readsBefore = ctx.reads.length;
  // A new version starts without its live border having arrived on the row yet: the next
  // offset read of (501, 1501] returns v1 rows with `version: 2` in page metadata.
  ctx.startNewVersion([{ type: "events.iterate.com/thread/replied", payload: { v: 2 } }], false);

  log.loadOlder();
  await vi.waitFor(() => expect(log.get().events).toHaveLength(2_000));
  await settle();

  // Confirm the offset read actually saw version: 2 on the page (would have hit the new branch).
  expect(ctx.reads.slice(readsBefore).some((r) => r.version === 2)).toBe(true);
  // Matches 7f25f4e: holdVersionOf stays a no-op once versionHeld is set on the old path.
  expect(log.get().version).toBe(1);
  expect(ctx.rows).toHaveLength(1);
  expect(log.get().events[0]?.offset).toBe(502);
  expect(log.get().events.at(-1)?.offset).toBe(2_501);
  log.dispose();
});

// ── 15. Live row arriving during a multi-call page (between first short page and last call) ──
test("a live row arriving during a multi-call page is held once, in order, and not lost", async () => {
  const ctx = realContext();
  const listed = "events.iterate.com/thread/replied";
  const batch: StreamEventInput[] = [];
  for (let i = 1; i <= 11_000; i += 1) {
    const isListed = i === 500 || i === 5_500 || i === 10_500;
    batch.push({
      type: isListed ? listed : "events.iterate.com/itx/woken",
      payload: { i },
    });
  }
  const appended = ctx.append(...batch);
  const expected = appended.filter((e) => e.type === listed).map((e) => e.offset);

  let releaseSecond = () => {};
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  ctx.setReadHook(async (callIndex) => {
    if (callIndex === 1) await secondGate;
  });

  const log = connectEventLog(ctx.itx, {
    consumes: ["*"],
    history: "tail",
    rows: 10,
    types: [listed],
  });

  // First short page arrives and publishes while call 2 is gated.
  await vi.waitFor(() => expect(offsetsOf(log.get().events)).toEqual([expected[2]]));
  expect(log.get().caughtUp).toBe(false);

  // Live row arrives mid-page, between the first short page and the remaining calls.
  const [liveRow] = ctx.append({ type: listed, payload: { live: true } });
  await vi.waitFor(() =>
    expect(offsetsOf(log.get().events)).toEqual([expected[2], liveRow!.offset]),
  );
  expect(log.get().caughtUp).toBe(false);

  releaseSecond();
  await vi.waitFor(() => expect(log.get().caughtUp).toBe(true));

  expect(offsetsOf(log.get().events)).toEqual([...expected, liveRow!.offset]);
  expect(log.get().head).toBe(liveRow!.offset);
  expect(log.get().older).toEqual({ loading: false, exhausted: true });
  log.dispose();
});
