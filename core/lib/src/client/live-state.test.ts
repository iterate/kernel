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

test("the connection's name is the row's name as the context answered it, and the new row's after a new subscribe", async () => {
  const minted = harness({ mint: true });
  const connecting = connectLiveState(minted.itx, {
    key: "k",
    name: "call-1",
    readSeed: minted.readSeed,
  });
  await settle();
  minted.seedReads[0]({ rev: 1, state: { n: 1 } });
  const connection = await connecting;
  expect(connection.name).toBe("sub-1");
  minted.rows[0].end("dropped");
  await settle();
  expect(connection.name).toBe("sub-2");
  await connection.dispose();

  const kept = harness();
  const keeping = connectLiveState(kept.itx, {
    key: "k",
    name: "call-1",
    readSeed: kept.readSeed,
  });
  await settle();
  kept.seedReads[0]({ rev: 1, state: { n: 1 } });
  expect((await keeping).name).toBe("call-1");
});

const hosted = { type: "events.iterate.com/itx/facet-hosted", payload: { name: "k" } };

function harness(opts: { mint?: true } = {}) {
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
        // a person's view ignores the asked name and mints its own; over RPC a property answers
        // as a promise
        ...(opts.mint && { name: Promise.resolve(`sub-${rows.length}`) }),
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

