import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { Stream } from "./stream.ts";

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

test("filtered replay uses the same JSON semantics as ordinary reads", () => {
  const { db, stream } = freshStream();
  stream.append({ type: "voice" });
  const update = db.prepare("UPDATE events SET body = ? WHERE offset = 1");
  update.run('{"type":"voice","payload":' + "[".repeat(1100) + "0" + "]".repeat(1100) + "}");
  expect(stream.read(0, 1, { types: ["voice"] }).events.map((e) => e.offset)).toEqual([1]);
  expect(stream.read(0, 1, { types: ["other"] }).events).toEqual([]);
  update.run("{");
  expect(() => stream.read(0, 1, { types: ["voice"] })).toThrow(/not JSON/);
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
