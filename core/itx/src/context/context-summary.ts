import * as v from "valibot";
import type { StreamEvent } from "iterate/stream/processor";
import { CoreEventCatalog } from "../stream/core-events.ts";

export const CONTEXT_DESCRIBED_TYPE = "events.iterate.com/itx/described";
const ContextDescribed = CoreEventCatalog.events[CONTEXT_DESCRIBED_TYPE].payloadSchema;

const EVENT_TYPES_MAX = 200;
export const EVENT_TYPES_OMITTED = "…";
const METADATA_MAX_CHARS = 4_000;

export const ContextSummary = v.object({
  throughOffset: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  eventCount: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  createdAt: v.optional(v.string()),
  lastEventAt: v.optional(v.string()),
  lastActivityAt: v.optional(v.string()),
  eventTypes: v.record(v.string(), v.pipe(v.number(), v.finite())),
  recentTypes: v.array(v.string()),
  description: v.optional(v.string()),
  metadata: v.optional(v.record(v.string(), v.unknown())),
});
export type ContextSummary = v.InferOutput<typeof ContextSummary>;

export const EMPTY_CONTEXT_SUMMARY: ContextSummary = {
  throughOffset: 0,
  eventCount: 0,
  eventTypes: {},
  recentTypes: [],
};

export function foldContextSummary(
  summary: ContextSummary,
  events: readonly Pick<StreamEvent, "offset" | "type" | "createdAt" | "payload">[],
): ContextSummary {
  if (events.length === 0) return summary;
  const next: ContextSummary = {
    ...summary,
    eventTypes: { ...summary.eventTypes },
    recentTypes: [...summary.recentTypes],
  };
  for (const event of events) {
    next.throughOffset = event.offset;
    next.eventCount += 1;
    next.createdAt ||= event.createdAt;
    next.lastEventAt = event.createdAt;
    const counted =
      Object.hasOwn(next.eventTypes, event.type) || Object.keys(next.eventTypes).length < EVENT_TYPES_MAX
        ? event.type
        : EVENT_TYPES_OMITTED;
    next.eventTypes[counted] = (next.eventTypes[counted] || 0) + 1;
    if (event.type === CONTEXT_DESCRIBED_TYPE) {
      const described = v.safeParse(ContextDescribed, event.payload);
      if (!described.success) continue;
      const { description, metadata } = described.output;
      // oxlint-disable-next-line iterate/simple-truthiness-check -- the event's protocol: an absent field keeps what stood, null clears it
      if (description !== undefined) next.description = description || undefined;
      if (metadata === null) next.metadata = undefined;
      else if (metadata) next.metadata = foldMetadata(next.metadata, metadata);
      continue;
    }
    if (event.type.startsWith("events.iterate.com/itx/")) continue;
    next.lastActivityAt = event.createdAt;
    next.recentTypes = [...next.recentTypes, event.type].slice(-5);
  }
  return next;
}

function foldMetadata(
  metadata: ContextSummary["metadata"],
  change: Record<string, unknown>,
): ContextSummary["metadata"] {
  const keys = new Map(Object.entries(metadata ?? {}));
  for (const [key, value] of Object.entries(change))
    if (value === null) keys.delete(key);
    else keys.set(key, value);
  if (keys.size === 0) return undefined;
  const next = Object.fromEntries(keys);
  return JSON.stringify(next).length > METADATA_MAX_CHARS ? metadata : next;
}

export const CATCH_UP_MAX_EVENTS = 5_000;
const STORAGE_KEY = "context-summary";

type ContextSummaryTrackerDeps = {
  kv: Pick<SyncKvStorage, "get" | "put">;
  read: (
    afterOffset: number,
    limit: number,
  ) => { events: StreamEvent[]; scannedThroughOffset: number; atHead: boolean };
};

export class ContextSummaryTracker {
  readonly #deps: ContextSummaryTrackerDeps;
  #summary: ContextSummary | undefined;
  #storedThroughOffset = -1;
  #atHead = false;

  constructor(deps: ContextSummaryTrackerDeps) {
    this.#deps = deps;
  }

  #loaded(): ContextSummary {
    if (this.#summary) return this.#summary;
    const stored = v.safeParse(ContextSummary, this.#deps.kv.get(STORAGE_KEY));
    this.#summary = stored.success ? stored.output : EMPTY_CONTEXT_SUMMARY;
    if (stored.success) this.#storedThroughOffset = stored.output.throughOffset;
    return this.#summary;
  }

  committed(events: readonly StreamEvent[]): void {
    if (!this.#atHead) return;
    this.#summary = foldContextSummary(
      this.#loaded(),
      events.filter((event) => !event.ephemeral),
    );
  }

  startOver(): void {
    this.#summary = EMPTY_CONTEXT_SUMMARY;
    this.#storedThroughOffset = -1;
    this.#atHead = false;
  }

  current(): ContextSummary {
    let summary = this.#loaded();
    for (let read = 0; !this.#atHead && read < CATCH_UP_MAX_EVENTS;) {
      const page = this.#deps.read(summary.throughOffset, 1_000);
      summary = {
        ...foldContextSummary(summary, page.events),
        throughOffset: page.scannedThroughOffset,
      };
      this.#atHead = page.atHead;
      read += Math.max(1, page.events.length);
    }
    this.#summary = summary;
    if (summary.throughOffset !== this.#storedThroughOffset) {
      this.#deps.kv.put(STORAGE_KEY, summary);
      this.#storedThroughOffset = summary.throughOffset;
    }
    return summary;
  }
}
