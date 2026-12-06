// THE IDLE CLOCK IS A LEASE, NOT A TICK: one schedule on the sandbox's context, set for the moment
// at which the idle period of the last known use ends. When it fires, the processor asks the
// container when it was last used (`#run`): it parks the sandbox, or sets the schedule for the end
// of the period of that later use. So a sandbox that nobody uses is asked once, at its deadline, and
// one in use once per idle period.
// A link that fails must not stop the clock: a check that throws sets the schedule a whole period
// on, a firing that failed (`itx/schedule-failed`) and an incarnation that set none set it again,
// and Cloudflare's own inactivity stop is behind all of it (container.ts INACTIVITY_BACKSTOP_MS).
import type { ProcessEventArgs, ProcessorContract, ReduceArgs } from "iterate/stream/processor";
import type { ItxEntrypointScope } from "core-itx";
import { EntityLifecycleProcessor } from "../mind/entity-lifecycle.ts";
import {
  SANDBOX_CHECKPOINT_AFTER_MS,
  SANDBOX_IDLE_CHECK,
  SANDBOX_MAX_BUSY_MS,
  SandboxConfigured,
  SandboxPortExposed,
  SandboxPortUnexposed,
  SandboxSnapshot,
  SandboxStarted,
  type SandboxState,
  SandboxUseHeld,
  SandboxUseReleased,
} from "./contract.ts";

export type SandboxCheckDeps = {
  usedAt(): Promise<number | null>;
  /** False when the sandbox turned out to be busy. */
  park(): Promise<boolean>;
  checkpoint(): Promise<void>;
};

export class SandboxProcessor extends EntityLifecycleProcessor<SandboxState> {
  readonly #getItx: () => ItxEntrypointScope & Disposable;
  readonly #check: SandboxCheckDeps;
  /** Whether this incarnation set the schedule, or is about to. An incarnation that did not
   *  runs the check at the head of the log, which sets it. */
  #armed = false;
  #ticking = false;
  /** A check asked for while catching up: a batch's caught-up call names only its last event. */
  #due = false;

  constructor(
    contract: ProcessorContract<SandboxState>,
    getItx: () => ItxEntrypointScope & Disposable,
    path: () => string,
    effects: ConstructorParameters<typeof EntityLifecycleProcessor>[3],
    check: SandboxCheckDeps,
  ) {
    // The `idle` schedule is the context's and outlives this processor, which `deleted` turns off:
    // the delete cancels it, whatever this incarnation holds in memory. After the erase, so that a
    // set still in flight lands first.
    super(contract, getItx, path, {
      ...effects,
      teardown: async (sandboxPath) => {
        await effects?.teardown?.(sandboxPath);
        using itx = getItx();
        await itx.schedules.cancel("idle");
      },
    });
    this.#getItx = getItx;
    this.#check = check;
  }

  override reduce(args: ReduceArgs<SandboxState>): SandboxState | undefined {
    const { state, event } = args;
    switch (event.type) {
      case "events.iterate.com/sandbox/started": {
        const started = SandboxStarted.parse(event.payload);
        const { discardedSnapshotId, instance, fromSandbox, snapshotId, snapshotSize } = started;
        const discarded = !!discardedSnapshotId && state.snapshot?.id === discardedSnapshotId;
        // another sandbox's snapshot, restored here, is this one's disk from now on
        const adopted =
          fromSandbox && snapshotId ? { id: snapshotId, size: snapshotSize || 0 } : null;
        return {
          ...state,
          running: true,
          started,
          savedAt: Date.parse(event.createdAt),
          snapshot: adopted || (discarded ? null : state.snapshot),
          instance: instance || state.instance,
        };
      }
      case "events.iterate.com/sandbox/snapshotted":
        return {
          ...state,
          snapshot: SandboxSnapshot.parse(event.payload),
          savedAt: Date.parse(event.createdAt),
        };
      case "events.iterate.com/sandbox/stopped":
        return {
          ...state,
          running: false,
          started: null,
          savedAt: null,
          holds: {},
          releasedAt: null,
        };
      case "events.iterate.com/sandbox/use-held": {
        if (!state.running) return state;
        const { key, maxMs = SANDBOX_MAX_BUSY_MS } = SandboxUseHeld.parse(event.payload);
        const until = Date.parse(event.createdAt) + maxMs;
        return { ...state, holds: { ...state.holds, [key]: until } };
      }
      case "events.iterate.com/sandbox/use-released": {
        const { key } = SandboxUseReleased.parse(event.payload);
        if (!(key in state.holds)) return state;
        const { [key]: _released, ...holds } = state.holds;
        return { ...state, holds, releasedAt: Date.parse(event.createdAt) };
      }
      case "events.iterate.com/sandbox/configured": {
        const { idleAfterMs = state.idleAfterMs } = SandboxConfigured.parse(event.payload);
        return { ...state, idleAfterMs };
      }
      case "events.iterate.com/sandbox/port-exposed": {
        const { port, ...exposed } = SandboxPortExposed.parse(event.payload);
        return { ...state, ports: { ...state.ports, [port]: exposed } };
      }
      case "events.iterate.com/sandbox/port-unexposed": {
        const { port } = SandboxPortUnexposed.parse(event.payload);
        const { [String(port)]: _unexposed, ...ports } = state.ports;
        return { ...state, ports };
      }
      default:
        return super.reduce(args);
    }
  }

  override processEvent(args: ProcessEventArgs<SandboxState>): undefined {
    super.processEvent(args);
    const { state, event, delivery, runInBackground } = args;
    const failed =
      event?.type === "events.iterate.com/itx/schedule-failed" && event.payload?.key === "idle";
    // A new idle period counts from now: the old deadline may be past the new period.
    const configured = event?.type === "events.iterate.com/sandbox/configured";
    if (event?.type === SANDBOX_IDLE_CHECK || failed || configured) this.#due = true;
    if (!delivery.caughtUp) return;
    const due = this.#due;
    this.#due = false;
    if (!state.running || state.deletion) {
      // an idle check also cancels one an earlier incarnation set; a delete cancels in its teardown
      if (this.#armed || due) {
        this.#armed = false;
        runInBackground(() => this.#cancel());
      }
      return;
    }
    if (this.#armed && !due) return;
    if (this.#ticking) return;
    this.#ticking = true;
    this.#armed = true;
    runInBackground(async () => {
      try {
        await this.#run(state);
      } finally {
        this.#ticking = false;
      }
    });
  }

  /** Parks the sandbox when its idle period ended, else sets the schedule for when it will. */
  async #run(state: SandboxState): Promise<void> {
    const { idleAfterMs } = state;
    // what a check that fails sets: a whole period on, so the clock goes on
    let next: number | null = Date.now() + idleAfterMs;
    try {
      const now = Date.now();
      const usedAt = lastUseOf(await this.#check.usedAt(), state, now);
      if (usedAt === null || now - usedAt >= idleAfterMs) {
        // parked: its `stopped` cancels the schedule. A park that found the sandbox busy is a use
        // that began meanwhile: a whole period from now.
        next = (await this.#check.park()) ? null : Date.now() + idleAfterMs;
        return;
      }
      let savedAt = state.savedAt ?? 0;
      if (usedAt > savedAt && now - savedAt >= SANDBOX_CHECKPOINT_AFTER_MS) {
        await this.#check.checkpoint();
        savedAt = Date.now();
      }
      next = nextCheckAt({ usedAt, savedAt, idleAfterMs, now: Date.now() });
    } finally {
      if (next !== null) await this.#arm(next);
    }
  }

  /** Set again under the same key, it replaces the one before. */
  async #arm(at: number): Promise<void> {
    try {
      using itx = this.#getItx();
      await itx.schedules.set({
        key: "idle",
        when: { at: new Date(at).toISOString() },
        events: [{ type: SANDBOX_IDLE_CHECK, payload: {} }],
      });
    } catch (error) {
      this.#armed = false;
      throw error;
    }
  }

  async #cancel(): Promise<void> {
    using itx = this.#getItx();
    await itx.schedules.cancel("idle");
  }
}

/** A hold that has not lapsed is a use now; one that lapsed, a use at its lapse. */
export function lastUseOf(containerUsedAt: number | null, state: SandboxState, now: number) {
  const holds = Object.values(state.holds).map((until) => Math.min(until, now));
  const uses = [containerUsedAt, state.releasedAt, ...holds];
  const known = uses.filter((at): at is number => at !== null);
  return known.length ? Math.max(...known) : null;
}

/** WHEN THE NEXT CHECK IS DUE: at the end of the idle period of the last use, or when a sandbox in
 *  use is due a checkpoint, whichever is first; a second from now at the least. */
export function nextCheckAt(input: {
  usedAt: number;
  savedAt: number;
  idleAfterMs: number;
  now: number;
}): number {
  const { usedAt, savedAt, idleAfterMs, now } = input;
  const idleAt = usedAt + idleAfterMs;
  // a disk saved since the last use is due no checkpoint
  const checkpointAt = usedAt > savedAt ? savedAt + SANDBOX_CHECKPOINT_AFTER_MS : Infinity;
  return Math.max(now + 1_000, Math.min(idleAt, checkpointAt));
}
