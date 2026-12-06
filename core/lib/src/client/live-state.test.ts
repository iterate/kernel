// client/live-state.test.ts — the client half's transport pins (the store's own reduce is exercised through it).

import { expect, test } from "vitest";
import { codedError } from "../lib.ts";
import {
  connectLiveState,
  heldLiveState,
  liveStatesHeld,
  type LiveStateDelta,
  type LiveStateSeed,
} from "./live-state.ts";

// ── live state client ── `connectLiveState` (client/live-state.ts) over a fake
// itx session and a `readSeed` whose reads the test resolves BY HAND, so the heal window is a thing the
// test controls rather than a race it hopes for. This is the transport: the first paint's seed read, gap heals SINGLE-FLIGHT, and a delta that
// lands WHILE a heal is in flight (the seed being read may predate it).

type Seed = LiveStateSeed<{ n: number }>;

test("a delta delivered WHILE a gap heal is in flight re-reads the seed once the heal lands — the store converges on the producer, never sits behind it", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  expect(h.seedReads).toHaveLength(1); // the first paint's seed read
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  expect(connection.store.rev()).toBe(5);

  // A gap (from 7, not 5): the store cannot apply onto a diverged base, so it heals — ONE seed read.
  h.deliverDelta({ key: "k", from: 7, to: 8, patch: [{ op: "replace", path: "/n", value: 8 }] });
  await settle();
  expect(h.seedReads).toHaveLength(2);

  // The producer moves on WHILE that read is in flight. Heals are single-flight: no second read yet…
  h.deliverDelta({ key: "k", from: 8, to: 9, patch: [{ op: "replace", path: "/n", value: 9 }] });
  await settle();
  expect(h.seedReads).toHaveLength(2);

  // …but the heal answers with what the producer held when the read was SERVED — revision 8 — so
  // the client knows it is still behind and re-reads the seed exactly once more.
  h.seedReads[1]({ rev: 8, state: { n: 8 } });
  await settle();
  expect(h.seedReads).toHaveLength(3);
  h.seedReads[2]({ rev: 9, state: { n: 9 } });
  await settle();
  expect(h.seedReads).toHaveLength(3); // a clean heal re-triggers nothing
  expect(connection.store.rev()).toBe(9);
  expect(connection.store.get()).toEqual({ n: 9 });
  await connection.dispose();
});

test("a delta delivered while the FIRST seed is read is applied after it, not healed by a second read", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.deliverDelta({ key: "k", from: 5, to: 6, patch: [{ op: "replace", path: "/n", value: 6 }] });
  h.deliverDelta({ key: "k", from: 6, to: 7, patch: [{ op: "replace", path: "/n", value: 7 }] });
  await settle();
  expect(h.seedReads).toHaveLength(1);
  h.seedReads[0]({ rev: 6, state: { n: 6 } });
  const connection = await connecting;
  await settle();
  expect(h.seedReads).toHaveLength(1);
  expect(connection.store.rev()).toBe(7);
  expect(connection.store.get()).toEqual({ n: 7 });
  await connection.dispose();
});

test("a delta delivered while the FIRST seed is read that does not fit the seed costs one more read", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.deliverDelta({ key: "k", from: 6, to: 7, patch: [{ op: "replace", path: "/n", value: 7 }] });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  await settle();
  expect(h.seedReads).toHaveLength(2);
  h.seedReads[1]({ rev: 7, state: { n: 7 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 7 });
  await connection.dispose();
});

test("the first seed read FAILING disposes the row it just configured — no callback is left lent to a connection nobody holds", async () => {
  let disposals = 0;
  const itx = {
    async subscribe() {
      return {
        [Symbol.dispose]() {
          disposals += 1;
        },
      };
    },
  };
  await expect(
    connectLiveState(itx, {
      key: "k",
      readSeed: () => Promise.reject(new Error("seed read down")),
    }),
  ).rejects.toThrow("seed read down");
  expect(disposals).toBe(1);
});

test("an abort while the FIRST seed is still pending (a component unmounting) recalls the row just configured and rejects the connect — a seed read that never answers leaves nothing lent", async () => {
  let disposals = 0;
  const itx = {
    async subscribe() {
      return {
        [Symbol.dispose]() {
          disposals += 1;
        },
      };
    },
  };
  const unmounted = new AbortController();
  const connecting = connectLiveState(itx, {
    key: "k",
    readSeed: () => new Promise<Seed>(() => {}), // never answers
    signal: unmounted.signal,
  });
  await settle();
  expect(disposals).toBe(0); // configured, waiting on the seed
  unmounted.abort();
  await expect(connecting).rejects.toThrow(/aborted/); // the signal's own reason (a DOMException)
  expect(disposals).toBe(1);
});

test("a malformed delta (a non-numeric rev) heals from a fresh seed instead of poisoning the held rev", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  expect(connection.store.rev()).toBe(5);

  // A frame whose `to` is a numeric STRING would, if applied, become the held rev — then every later
  // valid frame reads as "behind" (dropped) and the client wedges forever. It must be rejected at the
  // boundary and healed from a fresh seed, exactly like a revision gap.
  h.deliverRaw({
    key: "k",
    from: 5,
    to: "9999999999999999999",
    patch: [{ op: "replace", path: "/n", value: 9 }],
  });
  await settle();
  expect(connection.store.rev()).toBe(5); // NOT poisoned by the bogus rev
  expect(h.seedReads).toHaveLength(2); // healed from a fresh seed

  // After the heal, a well-formed frame still applies normally — the client is not wedged.
  h.seedReads[1]({ rev: 5, state: { n: 5 } });
  await settle();
  h.deliverDelta({ key: "k", from: 5, to: 6, patch: [{ op: "replace", path: "/n", value: 6 }] });
  await settle();
  expect(connection.store.rev()).toBe(6);
  expect(connection.store.get()).toEqual({ n: 6 });
  await connection.dispose();
});

test("an event with an OMITTED payload heals and does not skip a later valid delta in the batch", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  expect(connection.store.rev()).toBe(5);

  // A batch whose FIRST event has no payload — `JSON.parse(JSON.stringify(undefined))` throws before
  // validation; an unguarded callback would throw out and drop the valid second delta. The decode is
  // guarded, so the malformed one heals (a seed read) and the valid one still applies.
  h.deliverEvents([
    {}, // no payload key
    { payload: { key: "k", from: 5, to: 6, patch: [{ op: "replace", path: "/n", value: 6 }] } },
  ]);
  await settle();
  expect(connection.store.rev()).toBe(6); // the valid delta was NOT skipped
  expect(connection.store.get()).toEqual({ n: 6 });

  // The malformed event also kicked off a heal; answer it stale — monotonic seed must not move back.
  h.seedReads[1]?.({ rev: 5, state: { n: 5 } });
  await settle();
  expect(connection.store.rev()).toBe(6);
  await connection.dispose();
});

test("a patch applyPatch REJECTS heals from a fresh seed instead of escaping the callback", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  expect(connection.store.rev()).toBe(5);

  // A schema-valid delta whose patch applyPatch REFUSES (a `/__proto__` path a legitimate state with an
  // own `__proto__` key would produce). store.apply throws; without a guard it escapes and skips later
  // frames. It must heal from a fresh seed and keep going.
  const before = h.seedReads.length;
  h.deliverDelta({
    key: "k",
    from: 5,
    to: 6,
    patch: [{ op: "add", path: "/__proto__", value: {} }],
  });
  await settle();
  expect(h.seedReads.length).toBe(before + 1); // healed from a fresh seed
  h.seedReads[h.seedReads.length - 1]({ rev: 6, state: { n: 6 } });
  await settle();

  // A later valid delta still applies — the callback was not wedged.
  h.deliverDelta({ key: "k", from: 6, to: 7, patch: [{ op: "replace", path: "/n", value: 7 }] });
  await settle();
  expect(connection.store.rev()).toBe(7);
  expect(connection.store.get()).toEqual({ n: 7 });
  await connection.dispose();
});

// ── a new version of the context (`itx.newVersion`) ──

/** The kernel's last batch to every row when the context starts version 2. */
const versionTwo = [
  { type: "events.iterate.com/itx/started-over", offset: 40, payload: { version: 1 } },
  { type: "events.iterate.com/itx/created", offset: 41, payload: { path: "/", version: 2 } },
];

test("after a border the store holds nothing, the connection subscribes again and takes the new producer's seed whatever its revision, and nothing of the earlier version lands after", async () => {
  const h = harness();
  const resyncs: ("healed" | Error)[] = [];
  const connecting = connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    onResync: (result) => resyncs.push(result),
  });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  // a heal of the earlier version is in flight when the border arrives
  h.deliverDelta({ key: "k", from: 7, to: 8, patch: [{ op: "replace", path: "/n", value: 8 }] });
  await settle();
  expect(h.seedReads).toHaveLength(2);

  h.deliverEvents(versionTwo);
  await settle();
  expect(connection.store.get()).toBeUndefined();
  expect(connection.store.rev()).toBeNull();
  expect(h.rows.map((row) => row.disposed)).toEqual([true, false]);
  expect(h.rows[1]).toMatchObject({
    consumes: [
      "events.iterate.com/itx/live-state-changed",
      "events.iterate.com/itx/created",
      "events.iterate.com/itx/facet-hosted",
    ],
  });

  // the earlier version's heal answers late: it is not taken, and the new version's seed is read
  h.seedReads[1]({ rev: 9, state: { n: 9 } });
  await settle();
  expect(connection.store.rev()).toBeNull();
  expect(h.seedReads).toHaveLength(3);
  h.seedReads[2]({ rev: 1, state: { n: 1 } });
  await settle();
  expect(connection.store.rev()).toBe(1);
  expect(connection.store.get()).toEqual({ n: 1 });
  expect(resyncs).toEqual(["healed"]);

  // a delta that the earlier row delivers after the border is not applied
  h.deliverOn(0, [
    { payload: { key: "k", from: 1, to: 2, patch: [{ op: "replace", path: "/n", value: 2 }] } },
  ]);
  await settle();
  expect(connection.store.rev()).toBe(1);
  // the new row's deltas are
  h.deliverDelta({ key: "k", from: 1, to: 2, patch: [{ op: "replace", path: "/n", value: 2 }] });
  await settle();
  expect(connection.store.get()).toEqual({ n: 2 });
  await connection.dispose();
  expect(h.rows.map((row) => row.disposed)).toEqual([true, true]);
});

test("a seed read that fails with NO_FACET clears the store; any other failure keeps the value", async () => {
  const h = harness();
  const resyncs: ("healed" | Error)[] = [];
  const connecting = connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    onResync: (result) => resyncs.push(result),
  });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;

  h.deliverDelta({ key: "k", from: 7, to: 8, patch: null });
  await settle();
  h.seedFailures[1]!(new Error("seed read down"));
  await settle();
  expect(connection.store.get()).toEqual({ n: 5 });
  expect(connection.store.rev()).toBe(5);

  h.deliverDelta({ key: "k", from: 8, to: 9, patch: null });
  await settle();
  h.seedFailures[2]!(codedError("NO_FACET", "no facet k"));
  await settle();
  expect(connection.store.get()).toBeUndefined();
  expect(connection.store.rev()).toBeNull();
  expect(resyncs.map((result) => (result instanceof Error ? result.message : result))).toEqual([
    "seed read down",
    "no facet k",
  ]);

  // a producer hosted again: its first delta heals from its seed
  h.deliverDelta({ key: "k", from: 1, to: 2, patch: null });
  await settle();
  h.seedReads[3]({ rev: 2, state: { n: 2 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 2 });
  await connection.dispose();
});

const hosted = { type: "events.iterate.com/itx/facet-hosted", payload: { name: "k" } };

test("a facet that is not hosted at the first seed read is waited for: the row stays, the context's facet-hosted reads the seed again, and no clock does", async () => {
  const h = harness();
  const resyncs: ("healed" | Error)[] = [];
  const connecting = connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    onResync: (result) => resyncs.push(result),
  });
  await settle();
  expect(h.rows[0]!.consumes).toContain("events.iterate.com/itx/facet-hosted");
  h.seedFailures[0]!(codedError("NO_FACET", "no facet k"));
  const connection = await connecting; // the connect does not reject
  expect(connection.store.rev()).toBeNull();
  expect(connection.store.get()).toBeUndefined();
  expect(h.rows.map((row) => row.disposed)).toEqual([false]);

  // no read by the clock
  await new Promise((r) => setTimeout(r, 40));
  expect(h.seedReads).toHaveLength(1);

  // another facet is hosted: the read finds no facet still, and that is no failure
  h.deliverEvents([hosted]);
  await settle();
  expect(h.seedReads).toHaveLength(2);
  h.seedFailures[1]!(codedError("NO_FACET", "no facet k"));
  await settle();
  expect(resyncs).toEqual([]);

  h.deliverEvents([hosted]);
  await settle();
  h.seedReads[2]!({ rev: 3, state: { n: 3 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 3 });
  expect(resyncs).toEqual(["healed"]);

  // the facet is there: a later hosting reads nothing, and its deltas apply
  h.deliverEvents([hosted]);
  await settle();
  expect(h.seedReads).toHaveLength(3);
  h.deliverDelta({ key: "k", from: 3, to: 4, patch: [{ op: "replace", path: "/n", value: 4 }] });
  await settle();
  expect(connection.store.get()).toEqual({ n: 4 });
  await connection.dispose();
  expect(h.rows.map((row) => row.disposed)).toEqual([true]);
});

test("a connection that names its facet reads the seed at that name's hosting, and at no other facet's", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", facet: "k", readSeed: h.readSeed });
  await settle();
  h.seedFailures[0]!(codedError("NO_FACET", "no facet k"));
  const connection = await connecting;

  h.deliverEvents([{ ...hosted, payload: { name: "another" } }]);
  await settle();
  expect(h.seedReads).toHaveLength(1);

  h.deliverEvents([hosted]);
  await settle();
  expect(h.seedReads).toHaveLength(2);
  h.seedReads[1]!({ rev: 1, state: { n: 1 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 1 });
  await connection.dispose();
});

test("a facet hosted while the first seed read is out: its NO_FACET is followed by one more read", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.deliverEvents([hosted]);
  await settle();
  expect(h.seedReads).toHaveLength(1);
  h.seedFailures[0]!(codedError("NO_FACET", "no facet k"));
  const connection = await connecting;
  await settle();
  expect(h.seedReads).toHaveLength(2);
  h.seedReads[1]!({ rev: 1, state: { n: 1 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 1 });
  await connection.dispose();
});

test("a facet hosted while a heal's read is out is read once more after it", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.seedFailures[0]!(codedError("NO_FACET", "no facet k"));
  const connection = await connecting;
  h.deliverEvents([hosted]);
  await settle();
  h.deliverEvents([hosted]); // the one that hosts k, while the read is out
  await settle();
  expect(h.seedReads).toHaveLength(2);
  h.seedFailures[1]!(codedError("NO_FACET", "no facet k"));
  await settle();
  expect(h.seedReads).toHaveLength(3);
  h.seedReads[2]!({ rev: 2, state: { n: 2 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 2 });
  await connection.dispose();
});

test("a row that the context ended is subscribed again, and what was missed is read: no clock asks whether it lives", async () => {
  const h = harness();
  const resyncs: ("healed" | Error)[] = [];
  const connecting = connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    onResync: (result) => resyncs.push(result),
  });
  await settle();
  h.seedReads[0]!({ rev: 1, state: { n: 1 } });
  const connection = await connecting;

  h.rows[0]!.end("ended at the context (no row of it names this subscription now)");
  await settle();
  expect(h.rows.map((row) => row.disposed)).toEqual([true, false]);
  expect(h.seedReads).toHaveLength(2);
  h.seedReads[1]!({ rev: 4, state: { n: 4 } });
  await settle();
  expect(connection.store.get()).toEqual({ n: 4 });
  expect(resyncs).toEqual(["healed"]);
  // the new row delivers
  h.deliverDelta({ key: "k", from: 4, to: 5, patch: [{ op: "replace", path: "/n", value: 5 }] });
  expect(connection.store.get()).toEqual({ n: 5 });

  // the connection's own dispose ends the row too, and that subscribes nothing
  await connection.dispose();
  h.rows[1]!.end("was recalled by its lender");
  await settle();
  expect(h.rows).toHaveLength(2);
});

test("a connection disposed while it waits for a facet reads no further seed", async () => {
  const h = harness();
  const connecting = connectLiveState(h.itx, { key: "k", readSeed: h.readSeed });
  await settle();
  h.seedFailures[0]!(codedError("NO_FACET", "no facet k"));
  const connection = await connecting;
  await connection.dispose();
  h.deliverEvents([hosted]);
  await settle();
  expect(h.seedReads).toHaveLength(1);
  expect(h.rows.map((row) => row.disposed)).toEqual([true]);
});

/** A fake itx session (its `subscribe` hands the delivery callback to the test; a delivery goes to
 *  the newest row) and a `readSeed` whose every read parks until the test answers or fails it. */
function harness() {
  const rows: {
    consumes: string[] | undefined;
    deliver: (events: unknown[], range: unknown) => void;
    disposed: boolean;
    /** The context ended the row: what the handle's `lendEnded()` answers. */
    end: (why: string) => void;
  }[] = [];
  const itx = {
    async subscribe(input: {
      name?: string;
      consumes?: string[];
      target: (events: unknown[], range: unknown) => void;
    }) {
      let end!: (why: string) => void;
      const ended = new Promise<string>((resolve) => (end = resolve));
      const row = { consumes: input.consumes, deliver: input.target, disposed: false, end };
      rows.push(row);
      return {
        [Symbol.dispose]() {
          row.disposed = true;
        },
        lendEnded: () => ended,
      };
    },
  };
  const deliver = (events: unknown[]) => rows.at(-1)!.deliver(events, {});
  const seedReads: ((seed: Seed) => void)[] = [];
  const seedFailures: ((error: Error) => void)[] = [];
  return {
    itx,
    rows,
    readSeed: () =>
      new Promise<Seed>((resolve, reject) => {
        seedReads.push(resolve);
        seedFailures.push(reject);
      }),
    seedReads,
    seedFailures,
    deliverDelta: (delta: LiveStateDelta) => deliver([{ payload: delta }]),
    deliverRaw: (payload: unknown) => deliver([{ payload }]),
    deliverEvents: (rawEvents: unknown[]) => deliver(rawEvents),
    deliverOn: (index: number, rawEvents: unknown[]) => rows[index]!.deliver(rawEvents, {}),
  };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

// ── what a heal reads ── `readChanges`: the patches since the held revision, in place of the seed.

test("a gap heals from what changed since the held revision: the patch lands, and no seed is read", async () => {
  const h = harness();
  const asked: number[] = [];
  const connecting = connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    readChanges: async (rev) => {
      asked.push(rev);
      return { rev: 9, from: rev, patch: [{ op: "replace", path: "/n", value: 9 }] };
    },
  });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } }); // a store that holds nothing reads the seed
  const connection = await connecting;
  expect(asked).toEqual([]);

  h.deliverDelta({ key: "k", from: 8, to: 9, patch: [{ op: "replace", path: "/n", value: 9 }] });
  await settle();
  expect(asked).toEqual([5]);
  expect(h.seedReads).toHaveLength(1);
  expect(connection.store.rev()).toBe(9);
  expect(connection.store.get()).toEqual({ n: 9 });
  await connection.dispose();
});

test("a producer that does not say what changed, or says what does not fit, costs one seed read", async () => {
  const h = harness();
  const answers: (() => Promise<unknown>)[] = [
    () =>
      Promise.reject(codedError("FORBIDDEN", "liveChangesSince is not one of its public methods")),
    async () => ({ rev: 12, from: 3, patch: [] }), // from a revision the store does not hold
    async () => ({ rev: 14, from: 12, patch: [{ op: "replace", path: "/missing/n", value: 1 }] }),
    async () => ({ rev: 20, state: { n: 20 } }), // the chain did not reach back: the seed itself
  ];
  const connecting = connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    readChanges: () => answers.shift()!() as Promise<Seed>,
  });
  await settle();
  h.seedReads[0]({ rev: 5, state: { n: 5 } });
  const connection = await connecting;
  for (const [i, rev] of [8, 12, 14].entries()) {
    h.deliverDelta({ key: "k", from: rev - 1, to: rev, patch: [] });
    await settle();
    expect(h.seedReads).toHaveLength(i + 2);
    h.seedReads[i + 1]({ rev, state: { n: rev } });
    await settle();
    expect(connection.store.get()).toEqual({ n: rev });
  }
  h.deliverDelta({ key: "k", from: 19, to: 20, patch: [] });
  await settle();
  expect(h.seedReads).toHaveLength(4);
  expect(connection.store.get()).toEqual({ n: 20 });
  expect(connection.store.rev()).toBe(20);
  await connection.dispose();
});

test("a connection that starts from what an earlier one held reads the changes since, not the seed", async () => {
  const h = harness();
  const asked: number[] = [];
  const connection = await connectLiveState(h.itx, {
    key: "k",
    readSeed: h.readSeed,
    held: { rev: 5, state: { n: 5 } },
    readChanges: async (rev) => {
      asked.push(rev);
      return { rev: 7, from: rev, patch: [{ op: "replace", path: "/n", value: 7 }] };
    },
  });
  expect(asked).toEqual([5]);
  expect(h.seedReads).toHaveLength(0);
  expect(connection.store.rev()).toBe(7);
  expect(connection.store.get()).toEqual({ n: 7 });
  // the chain goes on from there
  h.deliverDelta({ key: "k", from: 7, to: 8, patch: [{ op: "replace", path: "/n", value: 8 }] });
  expect(connection.store.get()).toEqual({ n: 8 });
  expect(asked).toEqual([5]);
  await connection.dispose();
});

// ── many live states of one context ── what `useIterateContext` keeps over a new session.
test("the live states of a context start a new session from what the last one held, each by its name", async () => {
  const h = harness();
  const first = await connectLiveState(h.itx, {
    key: "agent",
    readSeed: h.readSeed,
    held: { rev: 5, state: { n: 5 } },
    readChanges: async (rev) => ({
      rev: 6,
      from: rev,
      patch: [{ op: "replace", path: "/n", value: 6 }],
    }),
  });
  const kept = liveStatesHeld(undefined, "/agents/one", { agent: first.store });
  await first.dispose();
  expect(heldLiveState(kept, "/agents/one", "agent")).toEqual({
    rev: 6,
    state: { n: 6 },
  });
  expect(heldLiveState(kept, "/agents/one", "call")).toBeUndefined();
  // another context never starts from this one's state, and a caller that names none reads the seed
  expect(heldLiveState(kept, "/agents/two", "agent")).toBeUndefined();
  expect(heldLiveState(kept, undefined, "agent")).toBeUndefined();

  // the new session asks for what changed since revision 6, and reads no seed
  const asked: number[] = [];
  const next = await connectLiveState(h.itx, {
    key: "agent",
    readSeed: h.readSeed,
    held: heldLiveState(kept, "/agents/one", "agent") as Seed,
    readChanges: async (rev) => {
      asked.push(rev);
      return {
        rev: 8,
        from: rev,
        patch: [{ op: "replace", path: "/n", value: 8 }],
      };
    },
  });
  expect(asked).toEqual([6]);
  expect(h.seedReads).toHaveLength(0);
  expect(next.store.get()).toEqual({ n: 8 });
  await next.dispose();
});

test("what is held of a context stays over subscriptions that did not open a name, and goes with the context", () => {
  const store = (rev: number | null, state: unknown) => ({
    rev: () => rev,
    get: () => state,
  });
  const kept = liveStatesHeld(undefined, "/agents/one", {
    agent: store(6, "a"),
    call: store(2, "c"),
  });
  // a new session opens no facet until its table is read: the seeds wait
  const waiting = liveStatesHeld(kept, "/agents/one", {});
  expect(heldLiveState(waiting, "/agents/one", "agent")).toEqual({
    rev: 6,
    state: "a",
  });
  // a store that was cleared (its producer was reborn) holds no seed; the others keep theirs
  const cleared = liveStatesHeld(waiting, "/agents/one", {
    agent: store(null, undefined),
  });
  expect(heldLiveState(cleared, "/agents/one", "agent")).toBeUndefined();
  expect(heldLiveState(cleared, "/agents/one", "call")).toEqual({
    rev: 2,
    state: "c",
  });
  // another context's subscriptions end: nothing of the first one is kept
  const other = liveStatesHeld(cleared, "/agents/two", {
    agent: store(1, "b"),
  });
  expect(other).toEqual({
    resume: "/agents/two",
    seeds: { agent: { rev: 1, state: "b" } },
  });
});
