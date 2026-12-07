// client/live-state.ts — THE CLIENT HALF of live state (`iterate/client`), framework-free, for
// browsers and node test clients. Two concepts:
//   live state store  — `createLiveStateStore`: the pure reduce — seed from the producer, apply each delta, heal on a gap
//   live state client — `connectLiveState`: wire an itx session's `subscribe` + a seed read to the store

// a namespace import, so a bundle for a browser leaves out what it does not use: `{ z }` keeps all of
// zod, its locales too (/.iterate/client.js: 95 kB, not 490)
import * as z from "zod";
import { applyPatch, errorCode, type PatchOp } from "../lib.ts";
import { retryWhileUnavailable, STARTED_OVER_TYPES, versionStartedBy } from "./new-version.ts";

// ── live state store ── THE CLIENT HALF of live state, for browsers and node test clients.
// A deliberately small store for the platform's live-state wire:
//
//   • SEED from the producer — `{rev, state}` read via an RPC method (a processor's
//     `liveSnapshot()`, a mini-app's `state()`).
//   • CATCH UP after a gap, or after a socket that was away, from what the producer says changed
//     since the held rev (`readChanges`: a processor's `liveChangesSince(rev)`): the patches it
//     missed, or the seed when the producer's kept chain does not reach back to that rev.
//   • APPLY each `{key, from, to, patch}` delta the subscription delivers: a patch lands only when
//     its `from` matches the held rev; a mismatch means a missed delta (or a reborn producer's fresh
//     epoch) — resync by re-reading the seed.
//
// The patch format is lib.ts (an RFC-6902 subset), so this store shares ONE applyPatch with
// the producer — no second diff implementation. No capnweb import: a caller wires the transport and
// hands deltas in, so the same store backs a node test client and UI hooks.

/** One live-state delta off the wire — the payload of an `events.iterate.com/itx/live-state-changed`
 *  ephemeral event, delivered raw to the subscriber. `patch: null` = the change was too large to
 *  send — the rev moved, re-read the seed. */
export type LiveStateDelta = { key: string; from: number; to: number; patch: PatchOp[] | null };

const LiveStatePatch = z.array(
  z.union([
    z.object({ op: z.literal("add"), path: z.string(), value: z.unknown() }),
    z.object({ op: z.literal("replace"), path: z.string(), value: z.unknown() }),
    z.object({ op: z.literal("remove"), path: z.string() }),
  ]),
);
/** The delta as it arrives over the wire — PARSED, never cast: `from`/`to` MUST be real numbers (a
 *  non-numeric rev would poison the held revision and silently wedge every later frame), and each
 *  patch op is a known RFC-6902-subset shape. A frame that fails this heals by re-reading the seed
 *  rather than being applied — the same recovery the store already runs on a revision gap. */
const LiveStateDeltaMessage: z.ZodType<LiveStateDelta> = z.object({
  key: z.string(),
  from: z.number(),
  to: z.number(),
  patch: LiveStatePatch.nullable(),
});

/** What the producer's seed read returns: the current revision paired with the current value. */
export type LiveStateSeed<S> = { rev: number; state: S };

/** What the producer answers to "what changed since rev `from`" (a processor's
 *  `liveChangesSince(rev)`): the patch from `from` to its revision `rev`, or the seed. */
export type LiveStateChanges<S> =
  | { rev: number; from: number; patch: PatchOp[] }
  | LiveStateSeed<S>;

/** The patch form of `LiveStateChanges` as it arrives over the wire: parsed, as a delta is. */
const LiveStateChangesPatch = z.object({
  rev: z.number(),
  from: z.number(),
  patch: LiveStatePatch,
});

export type LiveStateStore<S> = {
  /** The current value, or undefined until the first seed lands. */
  get(): S | undefined;
  /** The held revision, or null before the first seed. */
  rev(): number | null;
  /** Subscribe to changes (for React's useSyncExternalStore, or a test's await-loop). */
  subscribe(listener: () => void): () => void;
  /** Seed (or re-seed) from a seed read — the first paint, and the heal after a gap. */
  seed(seed: LiveStateSeed<S>): void;
  /** Hold nothing again (`rev` null, value undefined): the producer whose state it held is gone
   *  (a new version of its context, or its facet no longer hosted). Any seed is taken next. */
  clear(): void;
  /** Take what the producer says changed since a revision. A seed is taken as `seed` takes it. A
   *  patch lands when its `from` is the held rev. False when it does not reach the store's value:
   *  its `from` is not the held rev and its `rev` is past it, so read again. */
  catchUp(changes: LiveStateChanges<S>): boolean;
  /** Reduce one delta in; on a revision gap call `resync` and hold the value until a fresh seed. */
  apply(delta: LiveStateDelta, resync: () => void): void;
};

export function createLiveStateStore<S>(): LiveStateStore<S> {
  // `rev: null` until the first seed lands.
  let held: { rev: number | null; state: S | undefined } = { rev: null, state: undefined };
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  const seed = (seed: LiveStateSeed<S>) => {
    // MONOTONIC: a late-resolving OLDER seed read must never move the store backwards past state
    // deltas have already advanced (a delta-triggered resync can race the initial seed). Revisions
    // are time-seeded epochs plus increments, so "newer" is numeric.
    if (held.rev !== null && seed.rev < held.rev) return;
    held = { rev: seed.rev, state: seed.state };
    notify();
  };
  return {
    get: () => held.state,
    rev: () => held.rev,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    seed,
    catchUp: (changes) => {
      if ("state" in changes) {
        seed(changes);
        return true;
      }
      if (held.rev !== null && changes.rev <= held.rev) return true; // deltas brought it there
      if (changes.from !== held.rev) return false;
      held = { rev: changes.rev, state: applyPatch(held.state as S, changes.patch) };
      notify();
      return true;
    },
    clear: () => {
      held = { rev: null, state: undefined };
      notify();
    },
    apply: (delta, resync) => {
      // A delta at-or-behind the held rev is a duplicate/out-of-order frame — drop it silently.
      // (Epochs are minted from the clock, so a reborn producer's fresh chain sits numerically above
      // every rev an old chain handed out; a frame wholly behind us is genuinely old. The one
      // exception is a clock that regressed across a producer rebirth — accepted: the next applied
      // or gapped frame resyncs from a fresh seed anyway.)
      if (held.rev !== null && delta.to <= held.rev) return;
      // A gap (its `from` is not the held rev — including "no seed yet") means a missed delta or a
      // reborn epoch, and a `null` patch means the change was too large to send — either way re-read
      // the seed instead of applying onto a diverged base.
      if (delta.from !== held.rev || !delta.patch) {
        resync();
        return;
      }
      held = { rev: delta.to, state: applyPatch(held.state as S, delta.patch) };
      notify();
    },
  };
}

// ── live state client ── wire an itx session's `subscribe` + a seed read to a LiveStateStore.
// This is the whole cleanroom client: a subscription that consumes the live-state event type
// (`itx.subscribe({ target, consumes: ["events.iterate.com/itx/live-state-changed", …] })`) delivers
// every key's deltas in batches, and the `itx/created` of the context's next version; this filters the watched `key` and reduces each delta into the store; a
// `readSeed` thunk reads `{rev, state}` for the first paint and every gap heal. Transport lives here so
// the store above and the React hook stay pure.

/** The slice of an itx session this needs — a capnweb `IterateContextRpcTarget` proxy satisfies it structurally:
 *  `subscribe` hands back a DISPOSABLE handle (disposing it removes the subscription server-side). */
export type LiveStateItx = {
  subscribe(input: {
    name?: string;
    consumes?: string[];
    target: (events: unknown[], range: unknown) => void;
    // `name`: the subscription row's name. Over RPC the handle is a stub, which answers a property
    // as a promise. `lendEnded`: why the row ended while the session lives (`subscribe`, ../api.ts).
  }): Promise<{
    [Symbol.dispose](): void;
    name?: string | PromiseLike<string>;
    lendEnded?(): PromiseLike<string>;
  }>;
};

/** A connected live-state subscription: the store rendering it, and the dispose that removes the
 *  server-side subscription (the handle's disposer; the session's end does the same). */
export type LiveStateConnection<S> = {
  store: LiveStateStore<S>;
  /** The subscription row's name as the context answered it, which can differ from the `name`
   *  asked for: a person's view mints its own. A new subscribe (a new version, a row that ended)
   *  answers a new one. */
  readonly name: string | undefined;
  /** Unsubscribe on the server and stop reducing deltas. Safe to call more than once. */
  dispose(): Promise<void>;
};

/** Subscribe to a producer's live state and reduce it into a store. `readSeed` reads the seed
 *  (`itx.invoke("itx.facets.get('slug').liveSnapshot()")` for a processor, or a mini-app's
 *  own `state()` method). Subscribe happens BEFORE the first seed, so a delta racing the seed is
 *  never lost: it is applied once the seed lands, and costs one more read only when it does not
 *  fit that seed. Gap heals are SINGLE-FLIGHT (a burst of gapped
 *  frames triggers one seed read, not one per frame); a failed heal is reported through `onResync`
 *  and retried by the next delivered delta (its `from` still mismatches, so it re-triggers).
 *
 *  The store never holds an earlier version's state (`itx.newVersion`, core/lib/README.md "A new
 *  version of a context"). When the context starts a later version, its `itx/created` reaches the
 *  row (the kernel's last batch to every row, whatever it consumes): the store is cleared, the
 *  connection subscribes again — the row went with the earlier version — and reads the new
 *  producer's seed. A seed read that fails with code `NO_FACET` clears the store too: the facet
 *  whose state it held is not hosted now.
 *
 *  WHAT A HEAL READS. With `readChanges`, a store that holds a revision asks the producer what
 *  changed since it, and applies the patch that answers: the rows that changed, not the whole
 *  value. The seed is read when the store holds nothing, when `readChanges` fails (a producer
 *  that does not offer it), and when its answer does not fit what the store holds. `held` is
 *  what an earlier connection to the SAME producer held (its store's `rev()` and `get()`, or a
 *  seed a loader read): the store starts from it, and the first read is then of the changes
 *  since. Never pass what another producer's connection held: two producers' revisions are not
 *  told apart.
 *
 *  A facet that is not hosted YET is waited for (a new agent's facet is there about a second
 *  after the agent is asked for). A first seed read that fails with `NO_FACET` keeps the row and
 *  resolves with a store that holds nothing. The context says when a facet is hosted
 *  (`events.iterate.com/itx/facet-hosted`, which the row consumes): the seed is read again then,
 *  and at the next delta of the key, as it is after any later `NO_FACET`. No clock reads it, so
 *  a facet that is never hosted is waited for with no end and no report. `readSeed` does not
 *  say which facet it reads: without `facet`, the seed is read at each hosting of the context,
 *  whatever its name (about ten reads that answer `NO_FACET` at an agent's birth); with it, at
 *  the hosting of that name alone. Any other failure of the first seed rejects.
 *
 *  A ROW THAT ENDS ON THE CONTEXT'S SIDE while the session lives (its pager could not be dialed
 *  again, the row was un-set by name, the context woke without it) is said by the row's handle
 *  (`lendEnded()`): the connection subscribes again and reads what it missed. A client asks
 *  nothing on a clock to learn whether its subscription lives. */
export async function connectLiveState<S>(
  itx: LiveStateItx,
  opts: {
    key: string;
    name?: string;
    /** The name of the facet that `readSeed` reads (`itx.facets.get(<name>)`): a store that waits
     *  for its facet then reads the seed when that name is hosted, and at no other hosting. */
    facet?: string;
    readSeed: () => Promise<LiveStateSeed<S>>;
    /** What changed since `rev`, as the producer answers it (a processor's
     *  `liveChangesSince(rev)`). Read in place of the seed while the store holds a revision. */
    readChanges?: (rev: number) => Promise<LiveStateChanges<S>>;
    /** What an earlier connection to the same producer held: the store starts from it. */
    held?: LiveStateSeed<S>;
    /** Called after each gap heal attempt: "healed" on a fresh seed, the error when the seed read
     *  failed (the store keeps its last value, or holds nothing after `NO_FACET`; the next delta
     *  retries), or when the subscribe of a new version failed. A `NO_FACET` of a store that
     *  holds nothing is not reported: the facet is waited for, and no error comes after a time
     *  for a facet that is never hosted. */
    onResync?: (result: "healed" | Error) => void;
    /** Abort while the FIRST seed is still pending (a component unmounting): the row just configured
     *  is recalled and the connect rejects — a seed read that never answers leaves nothing lent. */
    signal?: AbortSignal;
  },
): Promise<LiveStateConnection<S>> {
  const store = createLiveStateStore<S>();
  let healing = false;
  let healWantedAgain = false; // a gap seen WHILE a heal was in flight: the seed may predate it
  let disposed = false;
  let subscription: { [Symbol.dispose](): void } | undefined;
  let rowName: string | undefined;
  /** How many later versions of the context the connection has followed: a row's delivery and a
   *  seed read begun in an earlier version answer into nothing. */
  let versions = 0;
  /** The first seed read is out, and whether a facet was hosted meanwhile: that read may have
   *  been answered before the hosting, so its `NO_FACET` is followed by one more read. */
  let firstSeedPending = false;
  let hostedMeanwhile = false;
  /** The deltas of the key delivered while the first seed is read: applied once it lands, so a
   *  seed that already holds them costs no second read. */
  const heldBack: LiveStateDelta[] = [];
  /** A seed read answered `NO_FACET`: hold nothing, until the context says that a facet is
   *  hosted (`take`). The failure is reported when the store held a state. */
  const waitForFacet = (error: unknown) => {
    if (store.rev() === null) return;
    store.clear();
    opts.onResync?.(error instanceof Error ? error : new Error(String(error)));
  };
  /** One read of what the store lacks: the changes since the revision it holds, when the producer
   *  says them and they fit; else the seed. Resolves once the store has taken it. */
  const readIntoStore = async (of: number) => {
    const rev = store.rev();
    if (opts.readChanges && rev !== null) {
      try {
        const answer: unknown = await opts.readChanges(rev);
        const patch = LiveStateChangesPatch.safeParse(answer);
        const changes = patch.success ? patch.data : LiveStateSeedMessage.parse(answer);
        if (disposed || versions !== of) return;
        if (store.catchUp(changes as LiveStateChanges<S>)) return;
      } catch {
        // a producer that does not offer it, an answer that is neither form, a patch that does
        // not apply: the seed, below
        if (disposed || versions !== of) return;
      }
    }
    const seed = await opts.readSeed();
    if (!disposed && versions === of) store.seed(seed);
  };
  const reseed = () => {
    if (disposed) return;
    if (healing) {
      healWantedAgain = true;
      return;
    }
    healing = true;
    const of = versions;
    const settled = () => {
      healing = false;
      if (disposed || !healWantedAgain) return;
      healWantedAgain = false;
      reseed();
    };
    void readIntoStore(of).then(
      () => {
        if (!disposed && versions === of) opts.onResync?.("healed");
        settled();
      },
      (e: unknown) => {
        if (!disposed && versions === of) {
          if (errorCode(e) === "NO_FACET") waitForFacet(e);
          else opts.onResync?.(e instanceof Error ? e : new Error(String(e)));
        }
        settled();
      },
    );
  };
  /** A batch the row of version `of` delivers: live-state deltas (every key's; the watched key's
   *  are kept), and the kernel's events of a new version. */
  const take = (of: number, events: unknown[]) => {
    if (disposed || versions !== of) return;
    for (const e of events) {
      // capnweb hands each event as a live proxy value — deep-copy to a plain object, then PARSE
      // the frame (never cast network data). An event that does not decode (`undefined` makes
      // `JSON.parse(JSON.stringify(undefined))` throw) fails the parse below like a malformed
      // one: any throw here would skip every later delta in the batch. A malformed OR undecodable
      // frame heals from a fresh seed instead of poisoning the held rev or escaping this callback.
      let event: unknown;
      try {
        event = JSON.parse(JSON.stringify(e));
      } catch {
        event = undefined;
      }
      const started = versionStartedBy(event);
      if (started !== undefined && started > 1) {
        startOver();
        return;
      }
      // `itx/started-over`, which comes first in the kernel's last batch, and a first version's
      // `itx/created`: no delta, and no gap
      if (KernelVersionEvent.safeParse(event).success) continue;
      // a facet is hosted from now: a store that waits for its facet reads the seed. It names
      // no key, and a store that holds a state has its facet.
      const hosted = FacetHostedEvent.safeParse(event);
      if (hosted.success) {
        if (opts.facet !== undefined && hosted.data.payload.name !== opts.facet) continue;
        if (firstSeedPending) hostedMeanwhile = true;
        else if (store.rev() === null) reseed();
        continue;
      }
      const parsed = LiveStateDeltaEvent.safeParse(event);
      if (!parsed.success) {
        reseed();
        continue;
      }
      if (parsed.data.payload.key !== opts.key) continue;
      if (firstSeedPending && versions === 0) {
        heldBack.push(parsed.data.payload);
        continue;
      }
      apply(parsed.data.payload);
    }
  };
  const apply = (delta: LiveStateDelta) => {
    // `store.apply` runs `applyPatch`, which THROWS on a patch it refuses (a `/__proto__` path a
    // legitimate state with an own `__proto__` key produces, say). Contain it per frame: heal from
    // a fresh seed — which re-seeds the state DIRECTLY, no patch to reject — instead of escaping this
    // callback and skipping every later frame.
    try {
      store.apply(delta, reseed);
    } catch {
      reseed();
    }
  };
  /** Subscribe the row for the version held. False when it is of no use (disposed, or a later
   *  version started while it was made). */
  const subscribeRow = async () => {
    const of = versions;
    const handle = await retryWhileUnavailable(
      () =>
        itx.subscribe({
          name: opts.name,
          consumes: [
            "events.iterate.com/itx/live-state-changed",
            "events.iterate.com/itx/created",
            "events.iterate.com/itx/facet-hosted",
          ],
          target: (events: unknown[]) => take(of, events),
        }),
      () => disposed || versions !== of,
    );
    if (!handle) return false;
    const name = (await handle.name) ?? opts.name;
    if (disposed || versions !== of) {
      disposeRow(handle);
      return false;
    }
    rowName = name;
    subscription = handle;
    // The row can end on the context's side while the session lives (the handle says so): the
    // connection subscribes again and reads what it missed. A handle that does not say, or a
    // session that broke, leaves it there; the end that this connection made itself is not one.
    void Promise.resolve()
      .then(() => handle.lendEnded?.())
      .then((why) => {
        if (why === undefined || disposed || subscription !== handle) return;
        subscription = undefined;
        disposeRow(handle);
        return subscribeRow().then((subscribed) => subscribed && reseed());
      })
      .catch(
        (e: unknown) =>
          !disposed &&
          subscription === undefined &&
          opts.onResync?.(e instanceof Error ? e : new Error(String(e))),
      );
    return true;
  };
  /** The context started a later version: its producer and this connection's row are gone. */
  const startOver = () => {
    versions += 1;
    const earlier = subscription;
    subscription = undefined;
    disposeRow(earlier);
    store.clear();
    void subscribeRow().then(
      (subscribed) => subscribed && reseed(),
      (e: unknown) => !disposed && opts.onResync?.(e instanceof Error ? e : new Error(String(e))),
    );
  };
  if (opts.held) store.seed(opts.held);
  await subscribeRow();
  try {
    // a new version that started while the first seed was read reads its own seed
    firstSeedPending = true;
    const seed = readIntoStore(0).then(
      () => {
        firstSeedPending = false;
        if (versions === 0) for (const delta of heldBack.splice(0)) apply(delta);
      },
      (error: unknown) => {
        firstSeedPending = false;
        throw error;
      },
    );
    const { signal } = opts;
    const aborted =
      signal &&
      new Promise<never>((_, reject) => {
        const abort = () =>
          reject(
            signal.reason ??
              new Error("connectLiveState: aborted while the first seed was pending"),
          );
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    if (aborted) seed.catch(() => undefined); // the seed read may still settle after the abort — quietly
    await (aborted ? Promise.race([seed, aborted]) : seed);
  } catch (error) {
    if (errorCode(error) === "NO_FACET" && !opts.signal?.aborted) {
      // The facet is not hosted yet: the row stays, and the seed is read again. A new version
      // that started meanwhile reads its own seed.
      if (versions === 0) {
        waitForFacet(error);
        if (hostedMeanwhile || heldBack.length > 0) reseed();
      }
    } else {
      // The seed failed after the row was configured: recall it, or the server keeps delivering to a
      // callback no one holds (and the session's other rows wait behind it).
      disposed = true;
      disposeRow(subscription);
      throw error;
    }
  }
  return {
    store,
    get name() {
      return rowName;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      disposeRow(subscription); // the server removes the row and recalls the lent callback
    },
  };
}

/** The context's word that a facet is hosted from now (core-itx `FacetHost`). */
const FacetHostedEvent = z.object({
  type: z.literal("events.iterate.com/itx/facet-hosted"),
  payload: z.object({ name: z.string() }),
});

/** A seed as it answers a read of the changes: a revision and a value. */
const LiveStateSeedMessage = z.object({ rev: z.number(), state: z.unknown() });

/** The delta event as the subscription delivers it. */
const LiveStateDeltaEvent = z.object({ payload: LiveStateDeltaMessage });

/** The kernel's events of a version's border, which reach every row whatever it consumes. */
const KernelVersionEvent = z.object({
  type: z.enum([...STARTED_OVER_TYPES, "events.iterate.com/itx/created"]),
});

function disposeRow(row: { [Symbol.dispose](): void } | undefined) {
  try {
    row?.[Symbol.dispose]();
  } catch {
    // a dead session has already removed it — the socket close disposed every handle — and a
    // row of an earlier version went with that version
  }
}

/** WHAT THE LIVE STATES OF ONE PRODUCER HELD when their subscriptions ended, each by its name,
 *  for a caller that holds many of one context (`useIterateContext`). `resume` is the producer,
 *  by its path: a new session's subscription to the same one starts from its seed here
 *  (`connectLiveState`'s `held`), and reads what changed since, not the whole state. */
export type HeldLiveStates = {
  resume: string;
  seeds: Record<string, LiveStateSeed<unknown>>;
};

/** What is held of `resume` once the subscriptions of `stores` end. A store that holds nothing
 *  (its producer was reborn) holds no seed. A name that these subscriptions did not open keeps
 *  the seed it had: the set of names is short for a moment while a new session reads its table.
 *  What was held of another producer goes. */
export function liveStatesHeld(
  kept: HeldLiveStates | undefined,
  resume: string,
  stores: Record<string, Pick<LiveStateStore<unknown>, "get" | "rev">>,
): HeldLiveStates {
  const seeds = { ...(kept?.resume === resume && kept.seeds) };
  for (const [name, store] of Object.entries(stores)) {
    const rev = store.rev();
    if (rev === null) delete seeds[name];
    else seeds[name] = { rev, state: store.get() };
  }
  return { resume, seeds };
}

/** The seed that the live state `name` of `resume` starts from: what was held of that same
 *  producer, never of another one. */
export function heldLiveState(
  kept: HeldLiveStates | undefined,
  resume: string | undefined,
  name: string,
): LiveStateSeed<unknown> | undefined {
  if (resume === undefined || kept?.resume !== resume) return undefined;
  return Object.hasOwn(kept.seeds, name) ? kept.seeds[name] : undefined;
}
