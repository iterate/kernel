import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { normalizeControlEvent } from "./core-processor.ts";
import { Stream } from "./stream.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";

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

test("pruneSettledRuns deletes old settled run-requested and run-settled rows (including chunks) while preserving other events, active runs, and tail", () => {
  const db = new DatabaseSync(":memory:");
  const stream = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/",
    onCommit: () => {},
  });

  // Append a mix of normal events, a large chunked run (>64KB), and its settlement
  const bigCode = "x".repeat(70_000);
  const r1 = stream.append(
    { type: "app/keep", payload: { n: 1 } },
    { type: "events.iterate.com/itx/run-requested", payload: { code: bigCode } },
  );
  const req1Offset = r1[1]!.offset;
  stream.append(
    {
      type: "events.iterate.com/itx/run-settled",
      payload: { requestOffset: req1Offset, result: { ok: true, data: "y".repeat(70_000) } },
    },
    { type: "app/keep", payload: { n: 2 } },
  );

  // Append an in-flight (unsettled) run and 110 trailing events
  const activeRun = stream.append({
    type: "events.iterate.com/itx/run-requested",
    payload: { code: "still-running" },
  });
  const activeOffset = activeRun[0]!.offset;
  for (let i = 0; i < 110; i++) {
    stream.append({ type: "app/tail", payload: { i } });
  }
  const headBefore = stream.highestDurableOffset();

  // Prune in small batches of 50
  let afterOffset = 0;
  let totalDeleted = 0;
  for (let guard = 0; guard < 10; guard++) {
    const page = stream.pruneSettledRuns({ afterOffset, limit: 50 });
    totalDeleted += page.deleted;
    afterOffset = page.scannedThroughOffset;
    if (page.atEnd) break;
  }

  expect(totalDeleted).toBe(2);
  expect(stream.highestDurableOffset()).toBe(headBefore);

  // Verify kept events and the active run are still readable while settled runs are gone
  const { rows } = stream.storage.readEventPage(0, 50, 1_000_000);
  const events = rows.map((r) => ({ offset: r.offset, ...(JSON.parse(r.body) as { type: string }) }));
  const types = events.map((e) => e.type);
  expect(types).toContain("app/keep");
  expect(events.some((e) => e.offset === req1Offset)).toBe(false);
  expect(events.some((e) => e.offset === activeOffset)).toBe(true);

  // Verify no orphan chunks remain for the deleted run offsets
  const chunksLeft = db.prepare("SELECT COUNT(*) AS cnt FROM event_chunks").get() as {
    cnt: number;
  };
  expect(Number(chunksLeft.cnt)).toBe(0);
});

function freshStream() {
  const db = new DatabaseSync(":memory:");
  const stream = new Stream({
    storage: storageOf(db) as never,
    deployId: "test",
    path: "/",
    onCommit: () => {},
  });
  const typesLeft = () =>
    stream.storage
      .readEventPage(0, 500, 10_000_000)
      .rows.map((row) => (JSON.parse(row.body) as { type: string }).type);
  return { stream, typesLeft };
}

function settledRun(stream: Stream): number {
  const [requested] = stream.append({
    type: "events.iterate.com/itx/run-requested",
    payload: { code: "1" },
  });
  stream.append({
    type: "events.iterate.com/itx/run-settled",
    payload: { requestOffset: requested!.offset, result: { ok: true } },
  });
  return requested!.offset;
}

test("pruneSettledRuns keeps an event of another type that carries a run event in its payload", () => {
  const { stream, typesLeft } = freshStream();
  const carried = {
    type: "events.iterate.com/itx/run-requested",
    payload: { code: "carried" },
  };
  stream.append(
    { type: "app/audit", payload: { event: carried } },
    // chunked, with the carried event in its first chunk
    { type: "app/audit-big", payload: { event: carried, filler: "x".repeat(600_000) } },
  );
  settledRun(stream);
  for (let i = 0; i < 110; i++) stream.append({ type: "app/tail", payload: { i } });

  expect(stream.pruneSettledRuns({ limit: 1_000 }).deleted).toBe(2);
  const types = typesLeft();
  expect(types).toContain("app/audit");
  expect(types).toContain("app/audit-big");
  expect(types.filter((type) => type.startsWith("events.iterate.com/itx/run-"))).toEqual([]);
});

test("pruneSettledRuns deletes nothing a reader has still to read, and names the reader", () => {
  const { stream, typesLeft } = freshStream();
  const first = settledRun(stream);
  const second = settledRun(stream);
  for (let i = 0; i < 110; i++) stream.append({ type: "app/tail", payload: { i } });

  // the reader has read the first run's two rows, and nothing after
  const readers = [
    { name: "ahead", readThroughOffset: stream.highestDurableOffset() },
    { name: "behind", readThroughOffset: first + 1 },
  ];
  const held = stream.pruneSettledRuns({ limit: 1_000 }, readers);
  expect(held).toMatchObject({ deleted: 2, heldBy: "behind", safeBeforeOffset: second });
  expect(typesLeft().filter((type) => type.startsWith("events.iterate.com/itx/run-"))).toEqual([
    "events.iterate.com/itx/run-requested",
    "events.iterate.com/itx/run-settled",
  ]);

  const free = stream.pruneSettledRuns({ limit: 1_000 }, [readers[0]!]);
  expect(free.deleted).toBe(2);
  expect(free.heldBy).toBeUndefined();
});

test("readersOf lists the rows that take a run event with what each has read: a cursor row by its cursor, a facet as unknown, and neither a lent callback nor a row that consumes other types", () => {
  const { stream } = freshStream();
  const configured = stream.append(
    ...[
      { name: "config", target: "itx.builtins.cd('/').config.deliverEvent" },
      { name: "agent", target: "itx.builtins.facets.get('agent').processEventBatch" },
      { name: "dash", target: "itx.builtins.rpcStubs.get('subscription:dash')" },
      {
        name: "narrow",
        target: "itx.builtins.cd('/').config.deliverEvent",
        consumes: ["events.iterate.com/test/said"],
      },
    ].map((payload) =>
      normalizeControlEvent(
        { type: "events.iterate.com/itx/subscription-configured", payload },
        "/",
      ),
    ),
  );
  settledRun(stream);
  const delivery = new SubscriptionDelivery({
    stream,
    evaluateItxExpression: async () => ({ value: {}, validUntil: Infinity, routedTo: "" }),
    refuseHeldVerb: async () => {},
    pushEventBatchToFacet: async () => {},
    catchUpFacetFromLog: async () => {},
    reconcileAlarm: () => {},
    runAsDelivery: (_events, call) => call(),
    appendCopy: async () => {},
    abortIncarnation: () => {},
    metrics: () => {},
  });

  expect(
    delivery.readersOf([
      "events.iterate.com/itx/run-requested",
      "events.iterate.com/itx/run-settled",
    ]),
  ).toEqual({
    readers: [{ name: "config", readThroughOffset: configured[0]!.offset }],
    unknown: ["agent"],
  });
});
