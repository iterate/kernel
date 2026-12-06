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
