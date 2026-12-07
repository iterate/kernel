import type { StreamEventInput } from "iterate/stream/processor";

export const CONTEXT_FACET_REPLACE_KEY_PREFIX = "itx/context-facet-replace:";

export function eventsOwedAtWake(
  events: readonly StreamEventInput[],
  hasKey: (idempotencyKey: string) => boolean,
  subscriptions: readonly string[],
  paused = false,
): StreamEventInput[] {
  if (paused) return [];
  return events.filter((event) => {
    if (!event.idempotencyKey)
      throw new Error(
        `a wake event needs an idempotencyKey, or every wake appends it: ${event.type}`,
      );
    if (hasKey(event.idempotencyKey)) return false;
    if (event.idempotencyKey.startsWith(CONTEXT_FACET_REPLACE_KEY_PREFIX)) return true;
    const name = Object(event.payload).name;
    return !(
      event.type === "events.iterate.com/itx/subscription-configured" &&
      subscriptions.includes(name)
    );
  });
}
