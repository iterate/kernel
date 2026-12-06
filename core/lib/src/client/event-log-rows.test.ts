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
