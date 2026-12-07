import { z } from "zod";
import { jsonEqual } from "iterate/lib";
import { LiveState, type LiveStateSink, type StreamEvent } from "iterate/stream/processor";
import {
  CONTEXT_ACTIVITY_POPPED_TYPE,
  CONTEXT_ACTIVITY_PUSHED_TYPE,
  CONTEXT_ACTIVITY_STACK_LIMIT,
  ContextActivity,
  ContextActivityPoppedPayload,
  ContextActivityPushedEntry,
  ContextActivityPushedPayload,
} from "../stream/core-events.ts";

export {
  CONTEXT_ACTIVITY_POPPED_TYPE,
  CONTEXT_ACTIVITY_PUSHED_TYPE,
  CONTEXT_ACTIVITY_STACK_LIMIT,
  ContextActivity,
  ContextActivityPoppedPayload,
  ContextActivityPushedEntry,
};

export const CONTEXT_ACTIVITIES_FACET = "activities";

const RUN_SETTLED_TYPE = "events.iterate.com/itx/run-settled";
const RunSettledActivityPayload = z.object({ requestOffset: z.number().int().positive() });

type StoredContextActivity = {
  item: ContextActivity;
  runOffset?: number;
};

function isContextActivityLive(item: ContextActivity, nowMs: number): boolean {
  if (!item.expiresAt) return true;
  const expiresAtMs = Date.parse(item.expiresAt);
  return !Number.isFinite(expiresAtMs) || expiresAtMs > nowMs;
}

export function activeContextActivities(
  items: readonly ContextActivity[] | undefined,
  nowMs = Date.now(),
): ContextActivity[] {
  if (!items || items.length === 0) return [];
  return items.filter((item) => isContextActivityLive(item, nowMs));
}

function toWireActivity(entry: ContextActivityPushedEntry, createdAt: string): ContextActivity {
  const baseMs = Date.parse(createdAt);
  const computedExpiresAt =
    entry.expiresAt ||
    (entry.ttlMs !== undefined && Number.isFinite(baseMs)
      ? new Date(baseMs + entry.ttlMs).toISOString()
      : undefined);
  return {
    key: entry.key,
    text: entry.text,
    icon: entry.icon,
    url: entry.url,
    tags: entry.tags?.length ? entry.tags : undefined,
    pushedAt: createdAt,
    expiresAt: computedExpiresAt,
  };
}

function runOffsetOfSource(
  source: StreamEvent["source"] | undefined,
  ownPath: string,
): number | undefined {
  const run = source?.onBehalfOf?.run;
  if (!run) return undefined;
  const prefix = `${ownPath}@`;
  if (!run.startsWith(prefix)) return undefined;
  const parsed = Number.parseInt(run.slice(prefix.length), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export class ContextActivityTracker {
  readonly #liveState: LiveState<ContextActivity[]>;
  readonly #onChanged: (() => void) | undefined;
  #stack: StoredContextActivity[] = [];

  constructor(deps: { sink: LiveStateSink; onChanged?: () => void }) {
    this.#liveState = new LiveState<ContextActivity[]>(deps.sink, CONTEXT_ACTIVITIES_FACET, []);
    this.#onChanged = deps.onChanged;
  }

  clear(): void {
    if (this.#stack.length === 0 && this.#liveState.get().length === 0) return;
    this.#stack = [];
    this.#liveState.set([]);
    this.#onChanged?.();
  }

  committed(events: readonly StreamEvent[], ownPath: string, nowMs = Date.now()): void {
    let touched = false;
    for (const event of events) {
      if (event.type === CONTEXT_ACTIVITY_PUSHED_TYPE) {
        const parsed = ContextActivityPushedPayload.safeParse(event.payload);
        if (!parsed.success) continue;
        const entries = "items" in parsed.data ? parsed.data.items : [parsed.data];
        const runOffset = runOffsetOfSource(event.source, ownPath);
        for (const entry of entries) {
          const item = toWireActivity(entry, event.createdAt);
          const stored: StoredContextActivity =
            runOffset !== undefined ? { item, runOffset } : { item };
          this.#stack = [
            stored,
            ...this.#stack.filter((existing) => existing.item.key !== item.key),
          ];
        }
        if (this.#stack.length > CONTEXT_ACTIVITY_STACK_LIMIT)
          this.#stack = this.#stack.slice(0, CONTEXT_ACTIVITY_STACK_LIMIT);
        touched = true;
        continue;
      }
      if (event.type === CONTEXT_ACTIVITY_POPPED_TYPE) {
        const parsed = ContextActivityPoppedPayload.safeParse(event.payload);
        if (!parsed.success) continue;
        const popData = parsed.data;
        if ("key" in popData) {
          this.#stack = this.#stack.filter((entry) => entry.item.key !== popData.key);
        } else if ("keys" in popData) {
          const keys = new Set(popData.keys);
          this.#stack = this.#stack.filter((entry) => !keys.has(entry.item.key));
        } else {
          this.#stack = this.#stack.filter((entry) => !entry.item.tags?.includes(popData.tag));
        }
        touched = true;
        continue;
      }
      if (event.type === RUN_SETTLED_TYPE) {
        const parsed = RunSettledActivityPayload.safeParse(event.payload);
        if (!parsed.success) continue;
        const before = this.#stack.length;
        this.#stack = this.#stack.filter((entry) => entry.runOffset !== parsed.data.requestOffset);
        if (this.#stack.length !== before) touched = true;
      }
    }
    if (!touched) return;
    this.#stack = this.#stack.filter((entry) => isContextActivityLive(entry.item, nowMs));
    this.#sync(nowMs);
  }

  active(nowMs = Date.now()): ContextActivity[] {
    if (this.#stack.some((entry) => !isContextActivityLive(entry.item, nowMs))) {
      this.#stack = this.#stack.filter((entry) => isContextActivityLive(entry.item, nowMs));
      this.#sync(nowMs);
    }
    return this.#liveState.get();
  }

  liveSnapshot(nowMs = Date.now()): { rev: number; state: ContextActivity[] } {
    this.active(nowMs);
    return this.#liveState.snapshot();
  }

  #sync(nowMs: number): void {
    const wire = this.#stack
      .filter((entry) => isContextActivityLive(entry.item, nowMs))
      .map((entry) => entry.item);
    const previous = this.#liveState.get();
    if (jsonEqual(previous, wire)) return;
    this.#liveState.set(wire);
    this.#onChanged?.();
  }
}
