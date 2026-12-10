import { expect, test } from "vitest";
import { nodeSqliteDurableObjectStorage } from "iterate/stream/test-support";
import type { AwakeContextState } from "./awake.ts";
import { ContextCatalog } from "./context-catalog.ts";

// Contexts whose activity order is no path order: the newest is not the last path.
function catalogOf(count: number): ContextCatalog {
  const catalog = new ContextCatalog(nodeSqliteDurableObjectStorage().sql as SqlStorage);
  for (let i = 0; i < count; i++) {
    const minute = (i * 37) % count;
    catalog.store(
      `/c/${String(i).padStart(2, "0")}`,
      JSON.stringify({
        throughOffset: 1,
        eventCount: 1,
        lastActivityAt: new Date(Date.UTC(2026, 11, 10, 0, minute)).toISOString(),
        eventTypes: {},
        recentTypes: [],
        processors: [],
        storageBytes: 0,
      }),
    );
  }
  return catalog;
}

const asleep = new Map<string, AwakeContextState>();

test("paging from after: '' reads every context once, in path order", () => {
  const catalog = catalogOf(50);
  const seen: string[] = [];
  let after = "";
  for (;;) {
    const page = catalog.list({ after, limit: 7 }, asleep).map((row) => row.path);
    seen.push(...page);
    if (page.length < 7) break;
    after = page.at(-1)!;
  }
  expect(seen).toEqual(Array.from({ length: 50 }, (_, i) => `/c/${String(i).padStart(2, "0")}`));
});

