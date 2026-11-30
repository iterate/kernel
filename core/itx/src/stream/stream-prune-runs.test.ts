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
