// A CONTEXT'S VERSIONS ON A REAL Stream, over an in-memory SQLite: the part of a Durable Object's
// storage that the stream uses (`sql.exec` and `transactionSync`), behind node:sqlite. One database
// is one context: a second Stream on it is the context's next incarnation.
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import type { StreamEventInput } from "iterate/stream/processor";
import { defineItxHost } from "../host.ts";
import { CoreContract, normalizeControlEvent } from "./core-processor.ts";
import { Stream } from "./stream.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";

test("a new version empties the core state and keeps the log, every offset as it was", () => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  stream.append(...rowsOfAVersion());
  const before = stream.read(0, 500).events;

  const { ended, created } = stream.startNewVersion({ reason: "start over" }, undefined);

  expect(created).toMatchObject({
    offset: ended.offset + 1,
    type: "events.iterate.com/itx/created",
    payload: { path: "/x", version: 2 },
  });
  const { version, versionStartedAtOffset, subscriptions, itxExpressionRewriteRules, schedules } =
    stream.coreReducedState;
  expect({
    version,
    versionStartedAtOffset,
    subscriptions,
    itxExpressionRewriteRules,
    schedules,
  }).toEqual({
    version: 2,
    versionStartedAtOffset: ended.offset + 1,
    subscriptions: {},
    itxExpressionRewriteRules: {},
    schedules: {},
  });
  const all = stream.read(0, 500, { allVersions: true }).events;
  expect(all.slice(0, before.length)).toEqual(before);
  expect(all.slice(before.length).map(({ offset, type }) => ({ offset, type }))).toEqual([
    { offset: ended.offset, type: "events.iterate.com/itx/started-over" },
    { offset: ended.offset + 1, type: "events.iterate.com/itx/created" },
  ]);
});

test("after a new version the same stream refuses every append as UNAVAILABLE, so nothing lands after the `created`", () => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  const { ended } = stream.startNewVersion({}, undefined);

  for (const event of [
    { type: "events.iterate.com/test/said", payload: {} },
    { type: "events.iterate.com/test/said", payload: {}, ephemeral: true as const },
  ])
    expect(() => stream.append(event)).toThrow(
      expect.objectContaining({
        code: "UNAVAILABLE",
        data: expect.objectContaining({ kind: "deploy-reset" }),
      }) as Error,
    );
  expect({
    head: stream.highestAssignedOffset(),
    atVersionStart: open(db).atVersionStart(),
  }).toEqual({ head: ended.offset + 1, atVersionStart: true });
});

test("a read from the start begins at the version; a read from a positive offset is taken as given", () => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  const [said] = stream.append({ type: "events.iterate.com/test/said", payload: { n: 1 } });
  const { ended } = stream.startNewVersion({}, undefined);
  const next = woken(db);

  expect({
    fromTheStart: next.read(0, 500).events.map(({ offset }) => offset),
    pointRead: next.read(said!.offset - 1, 1).events,
    readOn: next.read(said!.offset, 500).events.map(({ type }) => type),
  }).toEqual({
    fromTheStart: [ended.offset + 1, ended.offset + 2],
    pointRead: [said],
    readOn: [
      "events.iterate.com/itx/started-over",
      "events.iterate.com/itx/created",
      "events.iterate.com/itx/woken",
    ],
  });
});

test("an unpaired surrogate cannot take another key's receipt", () => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  const valid = { type: "events.iterate.com/test/said", idempotencyKey: "\ufffd" };
  const invalid = { ...valid, idempotencyKey: "\ud800" };
  const before = stream.highestAssignedOffset();
  const refused = expect.objectContaining({ code: "INVALID_INPUT" }) as Error;
  expect(() => stream.append(valid, invalid)).toThrow(refused);
  expect(() => stream.append({ type: invalid.idempotencyKey })).toThrow(refused);
  expect(stream.highestAssignedOffset()).toBe(before);
  const first = stream.append(valid);
  const next = open(db);
  expect(() => next.append(invalid)).toThrow(refused);
  expect(next.append(valid)).toEqual(first);

  // A legacy row preserved its key in JSON but already lost its surrogate in the index.
  db.prepare("UPDATE events SET body = ? WHERE offset = ?").run(JSON.stringify(invalid), first[0].offset);
  expect(() => open(db).append(valid)).toThrow(
    expect.objectContaining({ code: "IDEMPOTENCY_CONFLICT" }) as Error,
  );
});

test("an idempotency key counts within its version", () => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  const keyed = { type: "events.iterate.com/test/said", idempotencyKey: "k", payload: {} };
  const [first] = stream.append(keyed);
  stream.startNewVersion({}, undefined);
  const next = woken(db);
  const [second] = next.append(keyed);
  const [third] = next.append(keyed);

  expect({ second: second!.offset > first!.offset, third: third!.offset }).toEqual({
    second: true,
    third: second!.offset,
  });
});

test("no caller's key begins with the mark of a later version's keys, and a log that holds one takes no new version", () => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  const marked = `${String.fromCharCode(0x1f)}v2${String.fromCharCode(0x1f)}k`;
  expect(() =>
    stream.append({ type: "events.iterate.com/test/said", idempotencyKey: marked, payload: {} }),
  ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }) as Error);

  // a stored key under the mark, which no append of this stream wrote: an append with it is
  // the echo of that event, and the first new version refuses the log
  db.prepare("UPDATE events SET idempotency_key = ? WHERE offset = 1").run(marked);
  const held = open(db);
  const first = held.read(0, 1).events[0]!;
  expect(held.append({ type: first.type, idempotencyKey: marked, payload: first.payload })).toEqual(
    [first],
  );
  expect(() => open(db).startNewVersion({}, undefined)).toThrow(
    expect.objectContaining({ code: "INVALID_CONTEXT" }) as Error,
  );
});

test.for([
  {
    name: "a jail keeps its masks and loses every rule with a target: under the bare null each is a grant, at an own verb too",
    set: [
      { match: "itx", target: null },
      { match: "itx.cd", target: null },
    ],
    stay: ["itx", "itx.cd"],
  },
  {
    name: "with a mask and no jail: the mask and a rule at an own verb stay, the parent link and a grant go",
    set: [
      { match: "itx", target: "itx.cd('/')" },
      { match: "itx.cd", target: null },
    ],
    stay: ["itx.cd", "itx.run"],
  },
  {
    name: "with no mask: a rule at an own verb stays, the parent link and a grant go",
    set: [{ match: "itx", target: "itx.cd('/')" }],
    stay: ["itx.run"],
  },
])("$name", ({ set, stay }) => {
  const db = new DatabaseSync(":memory:");
  const stream = born(db);
  stream.append(
    ...[
      ...set,
      { match: "itx.run", target: "itx.cd('/jail').run" },
      { match: "itx.greet", target: "itx.builtins.whoami" },
    ].map((payload) =>
      normalizeControlEvent(
        { type: "events.iterate.com/itx/rewrite-rule-configured", payload },
        "/x",
      ),
    ),
  );
  const before = stream.coreReducedState.itxExpressionRewriteRules;

  stream.startNewVersion({}, undefined);

  // exactly these, with the rows they had: a subset match would let a grant through
  const { itxExpressionRewriteRules } = stream.coreReducedState;
  expect(itxExpressionRewriteRules).toEqual(
    Object.fromEntries(stay.map((match) => [match, before[match]])),
  );
});

test.each(["events.iterate.com/itx/started-over", "events.iterate.com/itx/version-ended"])(
  "nobody appends %s by hand: the border, under its name and its earlier name",
  (type) => {
    expect(() => normalizeControlEvent({ type, payload: { version: 1 } }, "/x")).toThrow(
      "is the platform's own record",
    );
  },
);

test("a log with a mask, another rule and two new versions re-reduces from offset 0 to the state the incremental reduce held", () => {
  const db = new DatabaseSync(":memory:");
  const first = born(db);
  first.append(...jailRules(), ...rowsOfAVersion());
  first.startNewVersion({}, undefined);
  const second = woken(db);
  second.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match: "itx.greet", target: "itx.builtins.whoami" },
      },
      "/x",
    ),
  );
  second.startNewVersion({ reason: "again" }, undefined);
  const third = woken(db);
  db.prepare("UPDATE reduce_checkpoints SET reducer_version = ? WHERE slug = ?").run(
    "18.0.0",
    CoreContract.slug,
  );

  const reReduced = open(db).coreReducedState;
  expect(reReduced).toEqual(third.coreReducedState);
});

function jailRules() {
  return [
    { match: "itx", target: null },
    { match: "itx.cd", target: null },
    { match: "itx.run", target: "itx.cd('/jail').run" },
    { match: "itx.greet", target: "itx.builtins.whoami" },
  ].map((payload) =>
    normalizeControlEvent(
      { type: "events.iterate.com/itx/rewrite-rule-configured", payload },
      "/x",
    ),
  );
}

/** A subscription, a rule and a schedule, as the platform normalizes them. */
function rowsOfAVersion() {
  return [
    {
      type: "events.iterate.com/itx/subscription-configured",
      payload: { name: "platform", target: "itx.builtins.platformHook.deliverEvents" },
    },
    {
      type: "events.iterate.com/itx/rewrite-rule-configured",
      payload: { match: "itx.greet", target: "itx.builtins.whoami" },
    },
    {
      type: "events.iterate.com/itx/schedule-set",
      payload: {
        key: "tick",
        when: { everyMs: 60_000 },
        events: [{ type: "events.iterate.com/test/tick" }],
      },
    },
  ].map((event) => normalizeControlEvent(event, "/x"));
}

/** The context's next incarnation, woken. */
function woken(db: DatabaseSync) {
  const stream = open(db);
  stream.appendWakeRecord({ cause: "call" });
  return stream;
}

/** A context at `/x`, born and woken. */
function born(
  db: DatabaseSync,
  wakeEvents: StreamEventInput[] = [],
  birthEvents: StreamEventInput[] = [],
) {
  const stream = open(db, wakeEvents, birthEvents);
  stream.appendWakeRecord({ cause: "call" });
  return stream;
}

function open(
  db: DatabaseSync,
  wakeEvents: StreamEventInput[] = [],
  birthEvents: StreamEventInput[] = [],
) {
  return new Stream({
    // The cast: the stream's own storage type is not exported, and this has its two members.
    storage: storageOf(db) as never,
    path: "/x",
    birthEvents,
    wakeEvents: () => wakeEvents,
    onCommit: () => {},
  });
}

/** A context's storage over `db`: a read answers its rows, a write answers none. */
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

// the kernel's reducer reads the host's roots when it resolves a row's target
defineItxHost({ firstPartyFacets: {} });

test("a wake interrupts only runs without a queued marker, and a version end interrupts both", () => {
  const db = new DatabaseSync(":memory:");
  const run = { type: "events.iterate.com/itx/run-requested", payload: { code: "return 1" } };
  const [pending, claimed] = born(db).append(run, run);
  const next = new Stream({
    storage: storageOf(db) as never,
    path: "/x",
    onCommit: () => {},
    queuedForAlarm: (offset) => offset === pending!.offset,
  });
  next.appendWakeRecord({ cause: "alarm", due: ["run"] });
  const settled = () => next.read(0, 50, { allVersions: true }).events
    .filter((e) => e.type === "events.iterate.com/itx/run-settled")
    .map((e) => e.payload);
  expect(settled()).toEqual([expect.objectContaining({ requestOffset: claimed!.offset })]);
  expect(Object.keys(next.coreReducedState.scriptRuns)).toEqual([String(pending!.offset)]);
  next.startNewVersion({}, undefined);
  expect(settled()).toEqual([claimed, pending].map((e) =>
    expect.objectContaining({
      requestOffset: e!.offset,
      settlement: expect.objectContaining({ status: "failed", failureKind: "interrupted" }),
    }),
  ));
});

test("a wake replacement waits for an outstanding delivery and skips already settled work", async () => {
  const db = new DatabaseSync(":memory:");
  const type = "events.iterate.com/itx/subscription-configured";
  const name = "config";
  const old = born(db, [], [{
    type, payload: { name, ordered: false, consumes: ["test/input"], target: ["itx", "old", "receive"] },
  }]);
  const [pending, done] = old.append({ type: "test/input" }, { type: "test/input" });
  old.storage.writeSubscriptionCursor(name, { confirmedOffset: done!.offset, attempt: 0 });
  old.storage.writeSubscriptionDelivery(name, {
    offset: pending!.offset, attempt: 1, nextAttemptAtMs: 0, leased: false, error: null,
  });
  const wake = [{
    type, idempotencyKey: "itx/context-facet-replace:config",
    payload: { name, target: ["itx", "ordered", "receive"], consumes: ["test/input"] },
  }];
  const release = Promise.withResolvers<void>();
  const seen: number[] = [];
  let delivery: SubscriptionDelivery;
  const next = new Stream({
    storage: storageOf(db) as never, path: "/x", wakeEvents: () => wake,
    deferUntilDrained: (key, retry) => delivery.deferUntilDrained(key, retry),
    onCommit: (...args) => delivery.onCommit(...args),
  });
  delivery = new SubscriptionDelivery({
    stream: next,
    evaluateItxExpression: async () => ({
      value: { receive: ({ offset }: { offset: number }) => { seen.push(offset); return release.promise; } },
      validUntil: 0, routedTo: "",
    }),
    pushEventBatchToFacet: async () => {}, catchUpFacetFromLog: async () => {},
    runAsDelivery: (_, work) => work(), reconcileAlarm() {}, metrics() {},
    appendCopy: async () => {}, abortIncarnation() {},
  });
  next.appendWakeRecord({ cause: "call" });
  expect(next.coreReducedState.subscriptions[name]?.ordered).toBe(false);
  release.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(seen).toEqual([pending!.offset]);
  const replaced = next.coreReducedState.subscriptions[name]!;
  expect(replaced.target).toEqual(wake[0]!.payload.target);
  expect(born(db, wake).coreReducedState.subscriptions[name]).toEqual(replaced);
});
