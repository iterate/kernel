// A busy log with many followers: each commit pumps every fan-out row in one turn. The rows that
// take nothing share one read of the log and one write of their cursors, since every statement a
// Durable Object runs is a span that the platform stores and bills (Workers traces).
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { normalizeControlEvent } from "./core-processor.ts";
import { Stream } from "./stream.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";

defineItxHost({ firstPartyFacets: {} });

const FOLLOWERS = 20;
const PAGE_READ = "FROM events WHERE offset > ? ORDER BY offset LIMIT ?";

test("a commit that no follower takes reads the log once and writes the followers' cursors in one statement", async () => {
  const { db, queries, stream, copies } = followedLog();
  const head = () => stream.highestDurableOffset();

  queries.length = 0;
  stream.append({ type: "test/changed", payload: { file: "nobody's" } });
  await flushDeliveries();
  expect(copies).toEqual([]);
  expect(queries.filter((query) => query.includes(PAGE_READ))).toHaveLength(1);
  expect(queries.filter((query) => query.includes("subscription_cursors"))).toHaveLength(1);
  expect(storedCursorOffsets(db)).toEqual(Array(FOLLOWERS).fill(head()));

  // a follower that takes the event is written before its call, by itself
  queries.length = 0;
  stream.append({ type: "test/changed", payload: { file: "f3" } });
  await flushDeliveries();
  expect(copies).toEqual(["/agents/a3"]);
  expect(queries.filter((query) => query.includes(PAGE_READ))).toHaveLength(1);
  expect(storedCursorOffsets(db)).toEqual(Array(FOLLOWERS).fill(head()));
});

test("a cursor written at once after one held for the turn is the one that stays", async () => {
  const { db, stream } = followedLog();
  stream.append({ type: "test/changed", payload: { file: "nobody's" } });
  // in the same turn, before the held write: a row removed and its cursor deleted
  stream.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name: "follow-0", target: null },
      },
      "/task-files/board",
    ),
  );
  await flushDeliveries();
  const names = (
    db.prepare("SELECT name FROM subscription_cursors").all() as { name: string }[]
  ).map((row) => row.name);
  expect(names).not.toContain("follow-0");
  expect(names).toHaveLength(FOLLOWERS - 1);
});

test("the page is kept for the turn alone", async () => {
  const { queries, stream } = followedLog();
  await flushDeliveries();
  queries.length = 0;
  stream.read(0, 100);
  stream.read(0, 100);
  expect(queries.filter((query) => query.includes(PAGE_READ))).toHaveLength(1);
  await flushDeliveries();
  stream.read(0, 100);
  expect(queries.filter((query) => query.includes(PAGE_READ))).toHaveLength(2);
});

test("a read at the head asks SQLite nothing", async () => {
  const { queries, stream } = followedLog();
  queries.length = 0;
  expect(stream.read(stream.highestDurableOffset(), 100)).toMatchObject({
    events: [],
    atHead: true,
  });
  expect(queries).toEqual([]);
});

function followedLog() {
  const db = new DatabaseSync(":memory:");
  const queries: string[] = [];
  const copies: string[] = [];
  let delivery: SubscriptionDelivery | undefined;
  const stream = new Stream({
    storage: recordingStorageOf(db, queries) as never,
    path: "/task-files/board",
    onCommit: (freshEvents, afterOffset, throughOffset) =>
      delivery?.onCommit(freshEvents, afterOffset, throughOffset),
  });
  stream.appendWakeRecord({ cause: "call" });
  delivery = new SubscriptionDelivery({
    stream,
    evaluateItxExpression: async (expression) => ({
      value: {},
      validUntil: Infinity,
      routedTo: JSON.stringify(expression),
    }),
    refuseHeldVerb: async () => {},
    pushEventBatchToFacet: async () => {},
    catchUpFacetFromLog: async () => {},
    reconcileAlarm: () => {},
    runAsDelivery: (_events, call) => call(),
    appendCopy: async (path) => void copies.push(path),
    abortIncarnation: () => {},
    metrics: () => {},
  });
  for (let index = 0; index < FOLLOWERS; index++)
    stream.append(
      normalizeControlEvent(
        {
          type: "events.iterate.com/itx/subscription-configured",
          payload: {
            name: `follow-${index}`,
            target: { path: `/agents/a${index}`, type: "test/message" },
            consumes: ["test/changed"],
            filter: `payload.file = "f${index}"`,
          },
        },
        "/task-files/board",
      ),
    );
  // every row's first cursor, written by itself
  stream.append({ type: "test/changed", payload: { file: "nobody's" } });
  return { db, queries, stream, copies };
}

function storedCursorOffsets(db: DatabaseSync): number[] {
  return (db.prepare("SELECT cursor FROM subscription_cursors").all() as { cursor: string }[]).map(
    (row) => (JSON.parse(row.cursor) as { confirmedOffset: number }).confirmedOffset,
  );
}

async function flushDeliveries() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function recordingStorageOf(db: DatabaseSync, queries: string[]) {
  return {
    sql: {
      exec(query: string, ...params: unknown[]) {
        queries.push(query);
        const statement = db.prepare(query);
        const isRead = /^\s*(select|with|pragma)/i.test(query);
        const rows = isRead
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
