// Namespace import lets browser bundles tree-shake zod.
import * as z from "zod";
import { applyPatch, errorCode, type PatchOp } from "../lib.ts";
import { retryWhileUnavailable, STARTED_OVER_TYPES, versionStartedBy } from "./new-version.ts";

export type LiveStateDelta = { key: string; from: number; to: number; patch: PatchOp[] | null };

const LiveStatePatch = z.array(
  z.union([
    z.object({ op: z.literal("add"), path: z.string(), value: z.unknown() }),
    z.object({ op: z.literal("replace"), path: z.string(), value: z.unknown() }),
    z.object({ op: z.literal("remove"), path: z.string() }),
  ]),
);
const LiveStateDeltaMessage: z.ZodType<LiveStateDelta> = z.object({
  key: z.string(),
  from: z.number(),
  to: z.number(),
  patch: LiveStatePatch.nullable(),
});

export type LiveStateSeed<S> = { rev: number; state: S };

export type LiveStateChanges<S> =
  | { rev: number; from: number; patch: PatchOp[] }
  | LiveStateSeed<S>;

const LiveStateChangesPatch = z.object({
  rev: z.number(),
  from: z.number(),
  patch: LiveStatePatch,
});

export type LiveStateStore<S> = {
  get(): S | undefined;
  rev(): number | null;
  subscribe(listener: () => void): () => void;
  seed(seed: LiveStateSeed<S>): void;
  clear(): void;
  catchUp(changes: LiveStateChanges<S>): boolean;
  apply(delta: LiveStateDelta, resync: () => void): void;
};

export function createLiveStateStore<S>(): LiveStateStore<S> {
  let held: { rev: number | null; state: S | undefined } = { rev: null, state: undefined };
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());
  const seed = (seed: LiveStateSeed<S>) => {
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
      if (held.rev !== null && changes.rev <= held.rev) return true;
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
      if (held.rev !== null && delta.to <= held.rev) return;
      if (delta.from !== held.rev || !delta.patch) {
        resync();
        return;
      }
      held = { rev: delta.to, state: applyPatch(held.state as S, delta.patch) };
      notify();
    },
  };
}

export type LiveStateItx = {
  subscribe(input: {
    name?: string;
    consumes?: string[];
    target: (events: unknown[], range: unknown) => void;
  }): Promise<{
    [Symbol.dispose](): void;
    name?: string | PromiseLike<string>;
    lendEnded?(): PromiseLike<string>;
  }>;
};

export type LiveStateConnection<S> = {
  store: LiveStateStore<S>;
  readonly name: string | undefined;
  dispose(): Promise<void>;
};

export async function connectLiveState<S>(
  itx: LiveStateItx,
  opts: {
    key: string;
    name?: string;
    facet?: string;
    readSeed: () => Promise<LiveStateSeed<S>>;
    readChanges?: (rev: number) => Promise<LiveStateChanges<S>>;
    held?: LiveStateSeed<S>;
    onResync?: (result: "healed" | Error) => void;
    signal?: AbortSignal;
  },
): Promise<LiveStateConnection<S>> {
  const store = createLiveStateStore<S>();
  let healing = false;
  let healWantedAgain = false;
  let disposed = false;
  let subscription: { [Symbol.dispose](): void } | undefined;
  let rowName: string | undefined;
  let versions = 0;
  let firstSeedPending = false;
  let hostedMeanwhile = false;
  const heldBack: LiveStateDelta[] = [];
  const waitForFacet = (error: unknown) => {
    if (store.rev() === null) return;
    store.clear();
    opts.onResync?.(error instanceof Error ? error : new Error(String(error)));
  };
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
  const take = (of: number, events: unknown[]) => {
    if (disposed || versions !== of) return;
    for (const e of events) {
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
      if (KernelVersionEvent.safeParse(event).success) continue;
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
    try {
      store.apply(delta, reseed);
    } catch {
      reseed();
    }
  };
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
    if (aborted) seed.catch(() => undefined);
    await (aborted ? Promise.race([seed, aborted]) : seed);
  } catch (error) {
    if (errorCode(error) === "NO_FACET" && !opts.signal?.aborted) {
      if (versions === 0) {
        waitForFacet(error);
        if (hostedMeanwhile || heldBack.length > 0) reseed();
      }
    } else {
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
      disposeRow(subscription);
    },
  };
}

const FacetHostedEvent = z.object({
  type: z.literal("events.iterate.com/itx/facet-hosted"),
  payload: z.object({ name: z.string() }),
});

const LiveStateSeedMessage = z.object({ rev: z.number(), state: z.unknown() });

const LiveStateDeltaEvent = z.object({ payload: LiveStateDeltaMessage });

const KernelVersionEvent = z.object({
  type: z.enum([...STARTED_OVER_TYPES, "events.iterate.com/itx/created"]),
});

function disposeRow(row: { [Symbol.dispose](): void } | undefined) {
  try {
    row?.[Symbol.dispose]();
  } catch {
  }
}

export type HeldLiveStates = {
  resume: string;
  seeds: Record<string, LiveStateSeed<unknown>>;
};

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

export function heldLiveState(
  kept: HeldLiveStates | undefined,
  resume: string | undefined,
  name: string,
): LiveStateSeed<unknown> | undefined {
  if (resume === undefined || kept?.resume !== resume) return undefined;
  return Object.hasOwn(kept.seeds, name) ? kept.seeds[name] : undefined;
}
