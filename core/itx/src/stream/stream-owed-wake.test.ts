// A WAKE RECORD THAT IS OWED (stream.ts `oweWakeRecord`), on a real Stream over an in-memory
// SQLite, as ./stream-wake-events.test.ts has it. The first call after a wake must not wait for a
// write: its entry takes the record's words and writes nothing, and the record is written before
// the first event that anything appends, or when the context settles it after the answer. One
// database is one context: a second Stream on it is the context's next incarnation.
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import type { StreamEventInput } from "iterate/stream/processor";
import { defineItxHost } from "../host.ts";
import { Stream } from "./stream.ts";

const WOKEN = "events.iterate.com/itx/woken";
const CALL = { cause: "call", caller: "context", call: "facets.get.act" } as const;

test("a wake that writes its record alone is owed at the call's entry: nothing is written until it is settled", () => {
  const { db, commits } = born();
  const stream = open(db, { commits });
  expect(stream.oweWakeRecord(CALL)).toBe(true);
  expect({
    woken: stream.woken(),
    recorded: stream.wakeRecorded(),
    commits: commits.length,
  }).toEqual({ woken: true, recorded: false, commits: 0 });
  expect(typesAfterBirth(stream)).toEqual([]);

  stream.settleOwedWakeRecord();
  expect(stream.wakeRecorded()).toBe(true);
  expect(stream.read(0, 500).events.at(-1)).toMatchObject({
    type: WOKEN,
    payload: { incarnation: stream.storage.incarnation, ...CALL },
  });
  // once: a second settle, and a later entry, write nothing more
  stream.settleOwedWakeRecord();
  stream.appendWakeRecord({ cause: "call", call: "fetch" });
  expect(typesAfterBirth(stream)).toEqual([WOKEN]);
});

test("the owed record is written before the first event that anything appends: it stays the first of its incarnation on the log", () => {
  const { db } = born();
  const stream = open(db);
  stream.oweWakeRecord(CALL);
  const [noted] = stream.append({ type: "demo/noted", payload: {} });
  expect(typesAfterBirth(stream)).toEqual([WOKEN, "demo/noted"]);
  expect(stream.wakeRecorded()).toBe(true);
  const woken = stream.read(0, 500).events.find((event) => event.offset === noted!.offset - 1);
  expect(woken).toMatchObject({ type: WOKEN, payload: CALL });
});

test("the first entry names the wake: a second call owes nothing new, and an entry that records writes the first one's words", () => {
  const { db } = born();
  const stream = open(db);
  stream.oweWakeRecord(CALL);
  expect(stream.oweWakeRecord({ cause: "call", call: "second" })).toBe(true);
  stream.appendWakeRecord({ cause: "alarm", due: ["retry"] });
  expect(wakesOf(stream)).toEqual([CALL]);
});

test("a wake that reset a facet is owed too, and its record names the facet when it is written", () => {
  const { db, commits } = born();
  const stream = open(db, { commits, detail: { facetsReset: ["chat"] } });
  expect(stream.oweWakeRecord(CALL)).toBe(true);
  expect(commits).toHaveLength(0);
  stream.settleOwedWakeRecord();
  expect(wakesOf(stream)).toEqual([{ ...CALL, facetsReset: ["chat"] }]);
});

test.for([
  ["a birth", (db: DatabaseSync) => open(db)],
  [
    "a run that the last incarnation left open",
    (db: DatabaseSync) => {
      const before = bornOn(db);
      before.append({
        type: "events.iterate.com/itx/run-requested",
        payload: { code: "async () => 1" },
      });
      return open(db);
    },
  ],
  [
    "a host's wake event that the context has not had",
    (db: DatabaseSync) => {
      bornOn(db);
      return open(db, {
        wakeEvents: [
          {
            type: "events.iterate.com/itx/subscription-configured",
            idempotencyKey: "itx/platform-subscription",
            payload: {
              name: "platform",
              target: "itx.builtins.platformHook.deliverEvents",
              afterOffset: 0,
            },
          },
        ],
      });
    },
  ],
  [
    "a host whose list of wake events throws",
    (db: DatabaseSync) => {
      bornOn(db);
      return open(db, {
        wakeEvents: () => {
          throw new Error("the host's list threw");
        },
      });
    },
  ],
] as const)("%s writes more than the record, so it is not owed: the entry records it as before", ([, incarnation]) => {
  const stream = incarnation(new DatabaseSync(":memory:"));
  expect(stream.oweWakeRecord(CALL)).toBe(false);
  expect(stream.woken()).toBe(false);
  stream.appendWakeRecord(CALL);
  expect(stream.wakeRecorded()).toBe(true);
});

test("a wake that only reads is said with no event and stores no record; a durable append writes it first", () => {
  const { db } = born();
  let said = 0;
  const stream = open(db, { wakeSaid: () => said++ });
  const head = stream.highestDurableOffset();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    stream.oweWakeRecord(CALL);
    stream.announceOwedWake();
    stream.announceOwedWake();
    expect(said).toBe(1);
    expect(stream.highestDurableOffset()).toBe(head);
    // the birth's record alone, ephemerals included
    expect(
      stream.read(0, 500, { includeEphemeral: true }).events.filter(({ type }) => type === WOKEN),
    ).toHaveLength(1);
    expect(stream.woken()).toBe(true);
    expect(stream.wakeRecorded()).toBe(false);

    stream.append({ type: "demo/ping", ephemeral: true, payload: {} });
    expect(typesAfterBirth(stream)).toEqual([]);
    stream.append({ type: "demo/noted", payload: {} });
    expect(typesAfterBirth(stream)).toEqual([WOKEN, "demo/noted"]);
    expect(log.mock.calls.filter(([line]) => line?.event === "context.woken")).toHaveLength(1);
  } finally {
    log.mockRestore();
  }
});

test("a wake after an abort is written at the entry: its record moves the abort's offset", () => {
  const { db } = born();
  const before = open(db);
  before.appendWakeRecord(CALL);
  const [aborted] = before.append({ type: "events.iterate.com/itx/aborted", payload: {} });
  const stream = open(db);
  expect(stream.coreReducedState.contextAbortedOffset).toBe(aborted!.offset);
  expect(stream.oweWakeRecord(CALL)).toBe(false);
  stream.appendWakeRecord(CALL);
  expect(stream.coreReducedState).toMatchObject({
    contextAbortedOffset: undefined,
    wokenAfterContextAbortedOffset: aborted!.offset,
  });
});

test("a call past the loop limit wakes nothing, owed or not", () => {
  const { db } = born();
  const stream = open(db);
  const cause = { chain: "a loop", depth: 1000, at: Date.now() };
  expect(() => stream.oweWakeRecord(CALL, cause)).toThrow();
  expect(stream.woken()).toBe(false);
  stream.settleOwedWakeRecord();
  expect(typesAfterBirth(stream)).toEqual([]);
});

test("a record that is still owed when the context starts a new version is not written after it", () => {
  const { db } = born();
  const stream = open(db);
  stream.oweWakeRecord(CALL);
  stream.startNewVersion({ reason: "start over" }, undefined);
  // the version's append wrote the record first; a settle after it writes nothing
  expect(() => stream.settleOwedWakeRecord()).not.toThrow();
  const head = birthHead.get(db)!;
  const types = stream
    .read(0, 500, { allVersions: true })
    .events.filter((event) => event.offset > head)
    .map((event) => event.type);
  expect(types).toEqual([
    WOKEN,
    "events.iterate.com/itx/started-over",
    "events.iterate.com/itx/created",
  ]);
});

/** A context that was born, and its storage: the next `open` on it is a wake. */
function born() {
  const db = new DatabaseSync(":memory:");
  bornOn(db);
  return { db, commits: [] as number[] };
}

function bornOn(db: DatabaseSync) {
  const stream = open(db);
  stream.appendWakeRecord({ cause: "call" });
  birthHead.set(db, stream.highestDurableOffset());
  return stream;
}

test("the wake's log line says how long the wake took; the record on the log does not", () => {
  const { db } = born();
  const stream = open(db, { logDetail: { wakeMs: 41, facetsMs: 30 } });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    stream.oweWakeRecord(CALL);
    stream.settleOwedWakeRecord();
    expect(log.mock.calls.map(([line]) => line)).toContainEqual(
      expect.objectContaining({ event: "context.woken", ...CALL, wakeMs: 41, facetsMs: 30 }),
    );
  } finally {
    log.mockRestore();
  }
  expect(wakesOf(stream)).toEqual([CALL]);
});

const birthHead = new WeakMap<DatabaseSync, number>();

/** A new incarnation of the context whose storage is `db`. */
function open(
  db: DatabaseSync,
  options: {
    wakeEvents?: StreamEventInput[] | (() => StreamEventInput[]);
    detail?: Record<string, unknown>;
    logDetail?: Record<string, unknown>;
    wakeSaid?: () => void;
    commits?: number[];
  } = {},
) {
  const { wakeEvents = [], detail = {}, logDetail, wakeSaid, commits } = options;
  const stream = new Stream({
    // The cast: the stream's own storage type is not exported, and this has its two members.
    storage: storageOf(db) as never,
    path: "/x",
    wakeEvents: typeof wakeEvents === "function" ? wakeEvents : () => wakeEvents,
    wakeRecordDetail: () => detail,
    wakeLogDetail: logDetail && (() => logDetail),
    wakeSaid,
    onCommit: (_events, _after, through) => commits?.push(through),
  });
  birthStream.set(stream, db);
  return stream;
}

const birthStream = new WeakMap<Stream, DatabaseSync>();

/** The types on the log after the context's birth. */
function typesAfterBirth(stream: Stream) {
  const head = birthHead.get(birthStream.get(stream)!) ?? 0;
  return stream
    .read(0, 500)
    .events.filter((event) => event.offset > head)
    .map((event) => event.type);
}

/** The wake records after the birth's own: what each says of its wake. */
function wakesOf(stream: Stream) {
  const head = birthHead.get(birthStream.get(stream)!) ?? 0;
  return stream
    .read(0, 500)
    .events.filter((event) => event.type === WOKEN && event.offset > head)
    .map(({ payload }) => {
      const { incarnation: _incarnation, ...wake } = payload as Record<string, unknown>;
      return wake;
    });
}

/** A context's storage over `db`: a read answers its rows, a write answers none. */
function storageOf(db: DatabaseSync) {
  return {
    sql: {
      exec(query: string, ...params: unknown[]) {
        const statement = db.prepare(query);
        // a read answers its rows; a write answers none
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

// the kernel's reducer reads the host's roots when it resolves a row's target
defineItxHost({ firstPartyFacets: {} });
