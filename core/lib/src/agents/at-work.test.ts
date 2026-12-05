// at-work.test.ts — whether a catalog row's agent is at work.
import { expect, test } from "vitest";
import { agentAtWork, agentAtWorkUntil } from "./at-work.ts";

const NOW = Date.parse("2026-11-16T10:42:00Z");

test("at work: working or waiting within a day, or idle with a line from the last ten minutes (a script runs then, though the row says idle)", () => {
  const atWork = (row: {
    status: "working" | "idle" | "waiting" | "ended";
    activity?: string;
    minutesAgo: number;
  }) =>
    agentAtWork(
      {
        status: row.status,
        activity: row.activity || null,
        lastActivityAt: new Date(NOW - row.minutesAgo * 60_000).toISOString(),
      },
      NOW,
    );
  expect(atWork({ status: "working", minutesAgo: 600 })).toBe(true);
  expect(atWork({ status: "waiting", minutesAgo: 25 * 60 })).toBe(false);
  expect(atWork({ status: "idle", activity: "Fetching it", minutesAgo: 3 })).toBe(true);
  expect(atWork({ status: "idle", activity: "Fetching it", minutesAgo: 11 })).toBe(false);
  expect(atWork({ status: "idle", minutesAgo: 1 })).toBe(false);
  expect(atWork({ status: "ended", activity: "Done", minutesAgo: 1 })).toBe(false);
});

test("at work until: a day after the last activity of a working row, ten minutes after an idle row's line, never for the rest", () => {
  const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
  expect(agentAtWorkUntil({ status: "waiting", activity: null, lastActivityAt: at(60) })).toBe(
    NOW - 60 * 60_000 + 24 * 3_600_000,
  );
  expect(agentAtWorkUntil({ status: "idle", activity: "Fetching it", lastActivityAt: at(3) })).toBe(
    NOW + 7 * 60_000,
  );
  expect(agentAtWorkUntil({ status: "idle", activity: null, lastActivityAt: at(1) })).toBe(-Infinity);
  expect(agentAtWorkUntil({ status: "ended", activity: "Done", lastActivityAt: at(1) })).toBe(-Infinity);
});
