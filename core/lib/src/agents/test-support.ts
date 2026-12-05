// test-support.ts — a long log on `/agents`, for the catalog's replay tests here and in workerd
// (core/mind-worker/src/context/catalog-replay.test.ts).
import type { StreamEvent } from "../stream/processor.ts";

/** A log on `/agents` of `events` events over `agents` agents, one in five outside `/agents`:
 *  each one's announcement (those under `/agents`), a death now and then, and copies of what the
 *  agents said (a status, an activity, a title, a person's words, another kind). Each event has
 *  the key and the cause that a real copy has, so a read parses as much as it does there. */
export function longLog(events: number, agents: number): StreamEvent[] {
  const log: StreamEvent[] = [];
  let seed = 7;
  const random = (below: number) => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) % below;
  const pathOf = (n: number) =>
    n % 5 === 0 ? `/elsewhere/${String(n)}` : `/agents/kind/${String(n % 7 === 1 ? n - 1 : n)}${n % 7 === 1 ? "/sub" : ""}`;
  const push = (type: string, payload: Record<string, unknown>, source: Record<string, unknown>) =>
    log.push({
      offset: log.length + 1,
      type,
      payload,
      idempotencyKey: `catalog-row:${String(source.origin)}@${String(log.length)}:append:/agents:aaaaabbbbbcccccd`,
      source: {
        ...source,
        cause: {
          chain: "2026-11-27T09:02:10.968Z with a call ~aaaaa",
          depth: 1,
          at: 1_800_000_000_000 + log.length,
          parent: `${String(source.origin)}@${String(log.length)}`,
        },
      },
      path: "/agents",
      createdAt: new Date(1_800_000_000_000 + log.length).toISOString(),
    } as StreamEvent);
  let born = 0;
  while (log.length < events) {
    if (born < agents && random(events) < agents * 2) {
      const path = pathOf(born++);
      if (path.startsWith("/agents/"))
        push("events.iterate.com/itx/child-created", { childPath: path }, { origin: path });
      continue;
    }
    if (born === 0) continue;
    const n = random(born);
    const path = pathOf(n);
    if (random(2_000) === 0) {
      push("events.iterate.com/agent/deleted", { path }, { origin: path });
      continue;
    }
    const pick = random(4);
    const payload =
      pick === 0
        ? { status: random(2) ? "working" : "idle" }
        : pick === 1
          ? { activity: `doing step ${String(random(100))}` }
          : pick === 2
            ? { title: `Agent ${String(n)}`, ...(random(3) === 0 && { kind: "claude" }) }
            : { title: "Please fix the build", fromWords: true, activity: "" };
    const offset = log.length * 3 + 1;
    push("events.iterate.com/agent/listing-updated", payload, {
      origin: path,
      copiedFrom: {
        path,
        offset,
        createdAt: new Date(1_800_000_000_000 + offset).toISOString(),
        type: "test/any",
        subscription: "row",
      },
    });
  }
  return log;
}
