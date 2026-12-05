import { DatabaseSync } from "node:sqlite";
import { errorCode } from "iterate/lib";
import { asAPersonReads } from "iterate/principal";
import { expect, test, vi } from "vitest";
import { defineItxHost } from "../host.ts";
import { PersonContextRpcTarget } from "../person-context.ts";
import { CoreContract } from "./core-processor.ts";
import { READ_SCAN_BUDGET_BYTES, READ_SCAN_BUDGET_ROWS, Stream } from "./stream.ts";

defineItxHost({ firstPartyFacets: {} });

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

function freshStream() {
  const db = new DatabaseSync(":memory:");
  const stream = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });
  return { db, stream };
}

function personViewOf(stream: Stream) {
  const context = {
    invoke: vi.fn(async (expression: unknown) => {
      const [, , call] = expression as [string, string, [string, ...unknown[]]];
      const [method, afterOffset, limit, options] = call;
      if (method !== "readEvents") throw new Error(`unexpected method: ${method}`);
      return stream.read(
        afterOffset as number | undefined,
        limit as number | undefined,
        options as Parameters<Stream["read"]>[2],
      );
    }),
    subscribe: vi.fn(),
    provide: vi.fn(),
  };
  return new PersonContextRpcTarget(
    "/agents/example",
    { actor: "user_2", name: "eve" },
    context as never,
    vi.fn(),
    (value) => asAPersonReads(value, "user_2"),
  );
}

test("plain read without types or before answers the exact legacy shape", () => {
  const { stream } = freshStream();
  stream.append(
    { type: "events.iterate.com/itx/woken", payload: { n: 1 } },
    { type: "events.iterate.com/thread/replied", payload: { n: 2 } },
  );
  const page = stream.read(0, 10);
  expect(Object.keys(page).sort()).toEqual(["atHead", "events", "scannedThroughOffset"]);
  expect(page.events.map((e) => e.offset)).toEqual([1, 2]);
  expect(page.atHead).toBe(true);
  expect(page.scannedThroughOffset).toBe(2);
});

test("forward filtered read matches exact types, counts matches against limit, and reports scannedThroughOffset", () => {
  const { stream } = freshStream();
  const entries: { type: string; payload: Record<string, unknown> }[] = [
    { type: "events.iterate.com/itx/subscription-configured", payload: { name: "sub", target: null } },
    { type: "events.iterate.com/thread/replied", payload: { i: 1 } },
    { type: "events.iterate.com/itx/woken", payload: { i: 2 } },
    { type: "events.iterate.com/thread/replied-extra", payload: { i: 3 } },
    { type: "events.iterate.com/agent-ui/message-sent", payload: { i: 4 } },
    { type: "events.iterate.com/itx/woken", payload: { i: 5 } },
    { type: "events.iterate.com/thread/replied", payload: { i: 6 } },
    { type: "events.iterate.com/itx/woken", payload: { i: 7 } },
  ];
  for (const entry of entries) stream.append(entry);

  const filter = [
    "events.iterate.com/thread/replied",
    "events.iterate.com/agent-ui/message-sent",
  ];
  const first = stream.read(0, 2, { types: filter });
  expect(first.events.map((e) => [e.offset, e.type])).toEqual([
    [2, "events.iterate.com/thread/replied"],
    [5, "events.iterate.com/agent-ui/message-sent"],
  ]);
  expect(first.scannedThroughOffset).toBe(5);
  expect(first.atHead).toBe(false);

  const second = stream.read(first.scannedThroughOffset, 2, { types: filter });
  expect(second.events.map((e) => [e.offset, e.type])).toEqual([
    [7, "events.iterate.com/thread/replied"],
  ]);
  expect(second.scannedThroughOffset).toBe(8);
  expect(second.atHead).toBe(true);
});

test("descending filtered read pages from head and before an offset with no gap and no overlap", () => {
  const { stream } = freshStream();
  const matchedOffsets: number[] = [];
  for (let i = 1; i <= 50; i++) {
    const isMatch = i % 7 === 0;
    const type = isMatch
      ? i % 14 === 0
        ? "events.iterate.com/agent-ui/message-sent"
        : "events.iterate.com/thread/replied"
      : "events.iterate.com/itx/woken";
    const [committed] = stream.append({ type, payload: { i } });
    if (isMatch) matchedOffsets.push(committed!.offset);
  }

  const filter = [
    "events.iterate.com/thread/replied",
    "events.iterate.com/agent-ui/message-sent",
  ];
  const collected: number[] = [];
  let before: number | true = true;
  let pages = 0;
  for (;;) {
    const page = stream.read(0, 3, { types: filter, before });
    pages += 1;
    // Each page's events stay in ascending offset order.
    expect(page.events.map((e) => e.offset)).toEqual(
      [...page.events.map((e) => e.offset)].sort((a, b) => a - b),
    );
    if (pages === 1) expect(page.atHead).toBe(true);
    else expect(page.atHead).toBe(false);
    collected.unshift(...page.events.map((e) => e.offset));
    if (page.atStart) break;
    expect(page.scannedThroughOffset).toBeLessThan(before === true ? Infinity : before);
    before = page.scannedThroughOffset;
    if (pages > 20) throw new Error("descending paging did not terminate");
  }

  expect(collected).toEqual(matchedOffsets);
});

test("forward filtered read pages across the whole log with no gap and no overlap, including offset gaps", () => {
  const { db, stream } = freshStream();
  const matchedOffsets: number[] = [];
  for (let i = 1; i <= 60; i++) {
    const isMatch = i % 5 === 0;
    const [committed] = stream.append({
      type: isMatch ? "events.iterate.com/thread/replied" : "events.iterate.com/itx/woken",
      payload: { i },
    });
    if (isMatch) matchedOffsets.push(committed!.offset);
  }
  // Remove a few non-matching rows to simulate pruned gaps.
  db.exec("DELETE FROM events WHERE offset IN (1, 2, 17, 18, 19, 59)");

  const collected: number[] = [];
  let after = 0;
  let pages = 0;
  for (;;) {
    const page = stream.read(after, 3, { types: ["events.iterate.com/thread/replied"] });
    pages += 1;
    collected.push(...page.events.map((e) => e.offset));
    if (page.atHead) break;
    expect(page.scannedThroughOffset).toBeGreaterThan(after);
    after = page.scannedThroughOffset;
    if (pages > 20) throw new Error("forward paging did not terminate");
  }
  expect(collected).toEqual(matchedOffsets);
});

test("descending unfiltered read pages backward cleanly from head to start", () => {
  const { stream } = freshStream();
  for (let i = 1; i <= 7; i++) stream.append({ type: "app/item", payload: { i } });

  const p1 = stream.read(0, 3, { before: true });
  expect(p1.events.map((e) => e.offset)).toEqual([5, 6, 7]);
  expect(p1.scannedThroughOffset).toBe(5);
  expect(p1.atHead).toBe(true);
  expect(p1.atStart).toBe(false);

  const p2 = stream.read(0, 3, { before: p1.scannedThroughOffset });
  expect(p2.events.map((e) => e.offset)).toEqual([2, 3, 4]);
  expect(p2.scannedThroughOffset).toBe(2);
  expect(p2.atHead).toBe(false);
  expect(p2.atStart).toBe(false);

  const p3 = stream.read(0, 3, { before: p2.scannedThroughOffset });
  expect(p3.events.map((e) => e.offset)).toEqual([1]);
  expect(p3.scannedThroughOffset).toBe(1);
  expect(p3.atHead).toBe(false);
  expect(p3.atStart).toBe(true);
});

test("byte-budget split preserves the seam with no gap and no overlap in both directions", () => {
  const { stream } = freshStream();
  const big = "x".repeat(5 * 1024 * 1024);
  stream.append(
    { type: "events.iterate.com/itx/woken", payload: {} },
    { type: "events.iterate.com/thread/replied", payload: { big } },
    { type: "events.iterate.com/itx/woken", payload: {} },
    { type: "events.iterate.com/thread/replied", payload: { big } },
    { type: "events.iterate.com/itx/woken", payload: {} },
  );

  const f1 = stream.read(0, 10, { types: ["events.iterate.com/thread/replied"] });
  expect(f1.events.map((e) => e.offset)).toEqual([2]);
  expect(f1.atHead).toBe(false);
  const f2 = stream.read(f1.scannedThroughOffset, 10, {
    types: ["events.iterate.com/thread/replied"],
  });
  expect(f2.events.map((e) => e.offset)).toEqual([4]);
  expect(f2.atHead).toBe(true);

  const d1 = stream.read(0, 10, { types: ["events.iterate.com/thread/replied"], before: true });
  expect(d1.events.map((e) => e.offset)).toEqual([4]);
  expect(d1.atStart).toBe(false);
  const d2 = stream.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: d1.scannedThroughOffset,
  });
  expect(d2.events.map((e) => e.offset)).toEqual([2]);
  expect(d2.atStart).toBe(true);
});

test("filtered descending read fills 60 matches at 3% density in one call and uses the PK without a temp B-tree", async () => {
  const { db, stream } = freshStream();
  const pad = "w".repeat(500);
  const insert = db.prepare(
    "INSERT INTO events (offset, body, idempotency_key) VALUES (?, ?, NULL)",
  );
  db.exec("BEGIN");
  for (let i = 1; i <= 10_000; i++) {
    const type =
      i % 100 < 63
        ? "events.iterate.com/itx/subscription-configured"
        : i % 100 < 97
          ? "events.iterate.com/itx/woken"
          : "events.iterate.com/thread/replied";
    insert.run(i, JSON.stringify({ type, payload: { i, pad }, createdAt: "2026-12-05T19:00:00Z" }));
  }
  db.exec("COMMIT");
  stream.storage.reduceCheckpoints.write(
    CoreContract.slug,
    { reducerVersion: CoreContract.version, reducedThroughOffset: 10_000 },
    CoreContract.initialState(),
    true,
  );

  const loaded = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });

  const plan = db
    .prepare(
      `EXPLAIN QUERY PLAN
       SELECT offset,
              CASE
                WHEN body = '' THEN ''
                WHEN json_valid(body) AND json_extract(body, '$.type') IN (SELECT value FROM json_each(?)) THEN body
                ELSE NULL
              END AS body,
              length(CAST(body AS BLOB)) AS body_bytes
         FROM events
        WHERE offset > ? AND offset < ?
        ORDER BY offset DESC
        LIMIT ?`,
    )
    .all(JSON.stringify(["events.iterate.com/thread/replied"]), 0, 10_001, 1000) as {
    detail: string;
  }[];
  expect(plan.map((p) => p.detail)).toContain(
    "SEARCH events USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)",
  );
  expect(plan.some((p) => /TEMP B-TREE/i.test(p.detail))).toBe(false);

  const page = loaded.read(0, 60, {
    types: ["events.iterate.com/thread/replied"],
    before: true,
  });
  expect(page.events).toHaveLength(60);
  expect(page.atHead).toBe(true);
  expect(page.atStart).toBe(false);
  expect(page.stoppedBy).toBeUndefined();
  expect(page.events[0]!.offset).toBe(page.scannedThroughOffset);
  const scannedBytesRow = db
    .prepare(
      "SELECT SUM(length(CAST(body AS BLOB))) AS total FROM events WHERE offset >= ? AND offset <= 10000",
    )
    .get(page.scannedThroughOffset) as { total: number };
  expect(scannedBytesRow.total).toBeLessThan(READ_SCAN_BUDGET_BYTES);
  const person = personViewOf(loaded);
  expect(
    await person.readEvents(0, 60, { types: ["events.iterate.com/thread/replied"], before: true }),
  ).toEqual(page);
  const rowStopped = loaded.read(0, 60, {
    types: ["events.iterate.com/never/matched"],
    before: true,
  });
  expect(rowStopped.stoppedBy).toBe("rows");
  expect(
    await person.readEvents(0, 60, { types: ["events.iterate.com/never/matched"], before: true }),
  ).toEqual(rowStopped);
});

test("sparse 12,000-row log with no match answers three calls (5,000, 5,000, 2,000), the last with atStart: true, no gap and no overlap", () => {
  expect(READ_SCAN_BUDGET_ROWS).toBe(5_000);
  const { db, stream } = freshStream();
  const insert = db.prepare(
    "INSERT INTO events (offset, body, idempotency_key) VALUES (?, ?, NULL)",
  );
  db.exec("BEGIN");
  for (let i = 1; i <= 12_000; i++) {
    insert.run(
      i,
      JSON.stringify({
        type: "events.iterate.com/itx/woken",
        payload: { i },
        createdAt: "2026-12-05T19:00:00Z",
      }),
    );
  }
  db.exec("COMMIT");
  stream.storage.reduceCheckpoints.write(
    CoreContract.slug,
    { reducerVersion: CoreContract.version, reducedThroughOffset: 12_000 },
    CoreContract.initialState(),
    true,
  );
  const loaded = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });

  const filter = ["events.iterate.com/never/matched"];
  const p1 = loaded.read(0, 60, { types: filter, before: true });
  expect(p1).toMatchObject({
    events: [],
    scannedThroughOffset: 7_001,
    atHead: true,
    atStart: false,
    stoppedBy: "rows",
  });

  const p2 = loaded.read(0, 60, { types: filter, before: p1.scannedThroughOffset });
  expect(p2).toMatchObject({
    events: [],
    scannedThroughOffset: 2_001,
    atHead: false,
    atStart: false,
    stoppedBy: "rows",
  });

  const p3 = loaded.read(0, 60, { types: filter, before: p2.scannedThroughOffset });
  expect(p3).toMatchObject({
    events: [],
    scannedThroughOffset: 1,
    atHead: false,
    atStart: true,
  });
  expect(p3.stoppedBy).toBeUndefined();

  // Scanned inclusive ranges: [7001, 12000], [2001, 7000], [1, 2000] -> 5000 + 5000 + 2000 = 12000.
  const ranges: [number, number][] = [
    [p1.scannedThroughOffset, 12_000],
    [p2.scannedThroughOffset, p1.scannedThroughOffset - 1],
    [p3.scannedThroughOffset, p2.scannedThroughOffset - 1],
  ];
  expect(ranges.map(([lo, hi]) => hi - lo + 1)).toEqual([5_000, 5_000, 2_000]);

  // Forward sparse paging also stops at 5,000 rows per call with no gap and no overlap.
  const f1 = loaded.read(0, 60, { types: filter });
  expect(f1).toMatchObject({ events: [], scannedThroughOffset: 5_000, atHead: false, stoppedBy: "rows" });
  const f2 = loaded.read(f1.scannedThroughOffset, 60, { types: filter });
  expect(f2).toMatchObject({ events: [], scannedThroughOffset: 10_000, atHead: false, stoppedBy: "rows" });
  const f3 = loaded.read(f2.scannedThroughOffset, 60, { types: filter });
  expect(f3).toMatchObject({ events: [], scannedThroughOffset: 12_000, atHead: true });
  expect(f3.stoppedBy).toBeUndefined();
});

test("a run of chunked bodies stops on READ_SCAN_BUDGET_BYTES with stoppedBy: 'size' and resumes cleanly", () => {
  const { stream } = freshStream();
  const big = "c".repeat(2_000_000);
  for (let i = 1; i <= 6; i++) {
    stream.append({ type: "events.iterate.com/itx/woken", payload: { i, big } });
  }
  const p1 = stream.read(0, 10, { types: ["events.iterate.com/never/matched"], before: true });
  expect(p1).toMatchObject({
    events: [],
    scannedThroughOffset: 2,
    atHead: true,
    atStart: false,
    stoppedBy: "size",
  });
  const p2 = stream.read(0, 10, {
    types: ["events.iterate.com/never/matched"],
    before: p1.scannedThroughOffset,
  });
  expect(p2).toMatchObject({
    events: [],
    scannedThroughOffset: 1,
    atHead: false,
    atStart: true,
  });
  expect(p2.stoppedBy).toBeUndefined();

  // Inline and chunked bodies share the same single 8 MiB bound.
  const { stream: mixed } = freshStream();
  const inlinePad = "i".repeat(500_000);
  const chunkPad = "k".repeat(3_000_000);
  mixed.append({ type: "events.iterate.com/thread/replied", payload: { n: 1 } });
  mixed.append({ type: "events.iterate.com/itx/woken", payload: { chunkPad } });
  for (let i = 1; i <= 11; i++) {
    mixed.append({ type: "events.iterate.com/itx/woken", payload: { i, inlinePad } });
  }
  // Descending from 13: 11 inline rows (~5.5 MB) + chunked row at offset 2 (~3 MB) >= 8 MiB.
  const m1 = mixed.read(0, 10, { types: ["events.iterate.com/thread/replied"], before: true });
  expect(m1).toMatchObject({
    events: [],
    scannedThroughOffset: 2,
    atHead: true,
    atStart: false,
    stoppedBy: "size",
  });
  const m2 = mixed.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: m1.scannedThroughOffset,
  });
  expect(m2.events.map((e) => e.offset)).toEqual([1]);
  expect(m2).toMatchObject({ scannedThroughOffset: 1, atHead: false, atStart: true });
  expect(m2.stoppedBy).toBeUndefined();
});

test("large-body 3,000-row log with no match stops with stoppedBy: 'size' before 5,000 rows and covers every offset once on both roads", async () => {
  const { db, stream } = freshStream();
  const pad = "a".repeat(20_000);
  const insert = db.prepare(
    "INSERT INTO events (offset, body, idempotency_key) VALUES (?, ?, NULL)",
  );
  db.exec("BEGIN");
  for (let i = 1; i <= 3_000; i++) {
    insert.run(
      i,
      JSON.stringify({
        type: "events.iterate.com/itx/woken",
        payload: { i, pad },
        createdAt: "2026-12-05T19:00:00Z",
      }),
    );
  }
  db.exec("COMMIT");
  stream.storage.reduceCheckpoints.write(
    CoreContract.slug,
    { reducerVersion: CoreContract.version, reducedThroughOffset: 3_000 },
    CoreContract.initialState(),
    true,
  );
  const loaded = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });
  const person = personViewOf(loaded);
  const filter = ["events.iterate.com/never/matched"];

  const descRanges: [number, number][] = [];
  let before: number | true = true;
  for (;;) {
    const memberPage = loaded.read(0, 60, { types: filter, before });
    const personPage = await person.readEvents(0, 60, { types: filter, before });
    expect(personPage).toEqual(memberPage);
    const hi = before === true ? 3_000 : before - 1;
    descRanges.push([memberPage.scannedThroughOffset, hi]);
    if (descRanges.length === 1) {
      expect(memberPage.atHead).toBe(true);
      expect(memberPage.atStart).toBe(false);
      expect(memberPage.stoppedBy).toBe("size");
      expect(hi - memberPage.scannedThroughOffset + 1).toBe(418);
    }
    if (memberPage.atStart) {
      expect(memberPage.stoppedBy).toBeUndefined();
      break;
    }
    expect(memberPage.stoppedBy).toBe("size");
    before = memberPage.scannedThroughOffset;
    if (descRanges.length > 20) throw new Error("descending size-bounded paging did not terminate");
  }
  expect(descRanges).toEqual([
    [2_583, 3_000],
    [2_165, 2_582],
    [1_747, 2_164],
    [1_329, 1_746],
    [911, 1_328],
    [493, 910],
    [75, 492],
    [1, 74],
  ]);
  expect(descRanges.map(([lo, hi]) => hi - lo + 1)).toEqual([418, 418, 418, 418, 418, 418, 418, 74]);

  const ascRanges: [number, number][] = [];
  let after = 0;
  for (;;) {
    const memberPage = loaded.read(after, 60, { types: filter });
    const personPage = await person.readEvents(after, 60, { types: filter });
    expect(personPage).toEqual(memberPage);
    ascRanges.push([after + 1, memberPage.scannedThroughOffset]);
    if (ascRanges.length === 1) {
      expect(memberPage.atHead).toBe(false);
      expect(memberPage.stoppedBy).toBe("size");
      expect(memberPage.scannedThroughOffset - after).toBe(418);
    }
    if (memberPage.atHead) {
      expect(memberPage.stoppedBy).toBeUndefined();
      break;
    }
    expect(memberPage.stoppedBy).toBe("size");
    after = memberPage.scannedThroughOffset;
    if (ascRanges.length > 20) throw new Error("forward size-bounded paging did not terminate");
  }
  expect(ascRanges).toEqual([
    [1, 418],
    [419, 836],
    [837, 1_254],
    [1_255, 1_672],
    [1_673, 2_090],
    [2_091, 2_508],
    [2_509, 2_926],
    [2_927, 3_000],
  ]);
  expect(ascRanges.map(([lo, hi]) => hi - lo + 1)).toEqual([418, 418, 418, 418, 418, 418, 418, 74]);
  expect(READ_SCAN_BUDGET_BYTES).toBe(8 * 1024 * 1024);
});

test("a single row larger than the byte budget is scanned alone and the next call moves past it on both roads", async () => {
  const { db, stream } = freshStream();
  const insert = db.prepare(
    "INSERT INTO events (offset, body, idempotency_key) VALUES (?, ?, NULL)",
  );
  const oversized = JSON.stringify({
    type: "events.iterate.com/itx/woken",
    payload: { pad: "z".repeat(8 * 1024 * 1024 + 1024) },
    createdAt: "2026-12-05T19:00:00Z",
  });
  insert.run(
    1,
    JSON.stringify({
      type: "events.iterate.com/thread/replied",
      payload: { n: 1 },
      createdAt: "2026-12-05T19:00:00Z",
    }),
  );
  insert.run(2, oversized);
  insert.run(
    3,
    JSON.stringify({
      type: "events.iterate.com/thread/replied",
      payload: { n: 3 },
      createdAt: "2026-12-05T19:00:00Z",
    }),
  );
  stream.storage.reduceCheckpoints.write(
    CoreContract.slug,
    { reducerVersion: CoreContract.version, reducedThroughOffset: 3 },
    CoreContract.initialState(),
    true,
  );
  const loaded = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });
  const person = personViewOf(loaded);
  const filter = ["events.iterate.com/thread/replied"];

  // Descending starting directly on the oversized row scans offset 2 alone, then moves to offset 1.
  const d1 = loaded.read(0, 10, { types: filter, before: 3 });
  expect(await person.readEvents(0, 10, { types: filter, before: 3 })).toEqual(d1);
  expect(d1).toMatchObject({
    events: [],
    scannedThroughOffset: 2,
    atHead: false,
    atStart: false,
    stoppedBy: "size",
  });
  const d2 = loaded.read(0, 10, { types: filter, before: d1.scannedThroughOffset });
  expect(await person.readEvents(0, 10, { types: filter, before: d1.scannedThroughOffset })).toEqual(
    d2,
  );
  expect(d2.events.map((e) => e.offset)).toEqual([1]);
  expect(d2).toMatchObject({ scannedThroughOffset: 1, atHead: false, atStart: true });
  expect(d2.stoppedBy).toBeUndefined();

  // Forward starting directly on the oversized row scans offset 2 alone, then moves to offset 3.
  const f1 = loaded.read(1, 10, { types: filter });
  expect(await person.readEvents(1, 10, { types: filter })).toEqual(f1);
  expect(f1).toMatchObject({
    events: [],
    scannedThroughOffset: 2,
    atHead: false,
    stoppedBy: "size",
  });
  const f2 = loaded.read(f1.scannedThroughOffset, 10, { types: filter });
  expect(await person.readEvents(f1.scannedThroughOffset, 10, { types: filter })).toEqual(f2);
  expect(f2.events.map((e) => e.offset)).toEqual([3]);
  expect(f2).toMatchObject({ scannedThroughOffset: 3, atHead: true });
  expect(f2.stoppedBy).toBeUndefined();

  // Matching an oversized row returns that row alone with stoppedBy: "size", then moves on.
  const m1 = loaded.read(0, 10, { types: ["events.iterate.com/itx/woken"], before: 3 });
  expect(await person.readEvents(0, 10, { types: ["events.iterate.com/itx/woken"], before: 3 })).toEqual(
    m1,
  );
  expect(m1.events.map((e) => e.offset)).toEqual([2]);
  expect(m1).toMatchObject({
    scannedThroughOffset: 2,
    atHead: false,
    atStart: false,
    stoppedBy: "size",
  });
  const m2 = loaded.read(0, 10, {
    types: ["events.iterate.com/itx/woken"],
    before: m1.scannedThroughOffset,
  });
  expect(
    await person.readEvents(0, 10, {
      types: ["events.iterate.com/itx/woken"],
      before: m1.scannedThroughOffset,
    }),
  ).toEqual(m2);
  expect(m2).toMatchObject({ events: [], scannedThroughOffset: 1, atHead: false, atStart: true });
  expect(m2.stoppedBy).toBeUndefined();
});

test("filtered and descending reads honour versions, ephemerals, and malformed rows", () => {
  const { db, stream } = freshStream();
  stream.append(
    { type: "events.iterate.com/thread/replied", payload: { v: 1 } },
    { type: "events.iterate.com/itx/woken", payload: {} },
  );
  const { created } = stream.startNewVersion({ reason: "reset" }, undefined);
  const v2 = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });
  v2.append(
    { type: "events.iterate.com/thread/replied", payload: { v: 2 } },
    { type: "events.iterate.com/agent-ui/typing", payload: {}, ephemeral: true },
    { type: "events.iterate.com/thread/replied", payload: { v: 2, eph: true }, ephemeral: true },
  );

  // Version boundary honoured in descending filtered read
  const curOnly = v2.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: true,
  });
  expect(curOnly.events.map((e) => e.payload)).toEqual([{ v: 2 }]);
  expect(curOnly.atStart).toBe(true);
  expect(curOnly.scannedThroughOffset).toBe(created.offset);
  expect(curOnly.version).toBe(2);
  expect(curOnly.versionStartedAtOffset).toBe(created.offset);

  // allVersions crosses into version 1
  const allVers = v2.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: true,
    allVersions: true,
  });
  expect(allVers.events.map((e) => e.payload)).toEqual([{ v: 1 }, { v: 2 }]);
  expect(allVers.atStart).toBe(true);

  // includeEphemeral filters ephemerals by types too
  const withEph = v2.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: true,
    includeEphemeral: true,
  });
  expect(withEph.events.map((e) => e.payload)).toEqual([{ v: 2 }, { v: 2, eph: true }]);

  // Malformed JSON row inside the scanned range does not crash filtered read
  const badOffset = v2.highestDurableOffset() + 1;
  db.prepare("INSERT INTO events (offset, body, idempotency_key) VALUES (?, ?, NULL)").run(
    badOffset,
    "{not-json",
  );
  v2.storage.reduceCheckpoints.write(
    CoreContract.slug,
    { reducerVersion: CoreContract.version, reducedThroughOffset: badOffset },
    v2.coreReducedState,
    true,
  );
  const v2WithBad = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/agents/example",
    onCommit: () => {},
  });
  const resilient = v2WithBad.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: true,
  });
  expect(resilient.events.map((e) => e.payload)).toEqual([{ v: 2 }]);
});

test("filtered reads match and skip chunked (>512 KiB) events accurately", () => {
  const { stream } = freshStream();
  const big = "b".repeat(600_000);
  stream.append(
    { type: "events.iterate.com/itx/woken", payload: { big } },
    { type: "events.iterate.com/thread/replied", payload: { big, tag: "kept" } },
    { type: "events.iterate.com/itx/woken", payload: { big } },
  );

  const forward = stream.read(0, 10, { types: ["events.iterate.com/thread/replied"] });
  expect(forward.events.map((e) => [e.offset, (e.payload as { tag: string }).tag])).toEqual([
    [2, "kept"],
  ]);
  expect(forward.atHead).toBe(true);

  const desc = stream.read(0, 10, {
    types: ["events.iterate.com/thread/replied"],
    before: true,
  });
  expect(desc.events.map((e) => [e.offset, (e.payload as { tag: string }).tag])).toEqual([
    [2, "kept"],
  ]);
  expect(desc.atStart).toBe(true);
});

test("invalid readEvents options throw INVALID_INPUT on the strict rule", () => {
  const { stream } = freshStream();
  const wrongInputs: unknown[] = [
    { types: "bad" },
    { types: [] },
    { types: [""] },
    { types: [123] },
    { types: ["x".repeat(201)] },
    { types: Array.from({ length: 201 }, (_, i) => `t/${i}`) },
    { before: -1 },
    { before: 1.5 },
    { before: Number.NaN },
    { before: Number.POSITIVE_INFINITY },
    { before: Number.MAX_SAFE_INTEGER + 1 },
    { before: false },
    { before: "5" },
  ];
  for (const options of wrongInputs) {
    let caught: unknown;
    try {
      stream.read(0, 10, options as never);
    } catch (error) {
      caught = error;
    }
    expect(errorCode(caught), JSON.stringify(options)).toBe("INVALID_INPUT");
  }
  expect(
    stream.read(0, 10, {
      types: Array.from({ length: 200 }, (_, i) => `t/${i}`.padEnd(200, "x")),
      before: 0,
    }).atStart,
  ).toBe(true);
});
