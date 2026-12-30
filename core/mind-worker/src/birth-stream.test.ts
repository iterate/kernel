import { expect, test, vi } from "vitest";
import { birthStatusResponse, BIRTH_EVENT_TYPES, type BirthSource } from "./birth-stream.ts";

function watch(status: "requested" | "created" | "failed", overrides: Partial<BirthSource> = {}) {
  return birthStatusResponse(new Request("https://iterate.example/birth"), {
    start: async () => {},
    creation: async () => ({ status, offset: 1 }),
    next: async () => ({ type: BIRTH_EVENT_TYPES[0]!, offset: 2 }),
    uiReady: async () => true,
    ...overrides,
  }, { pollMs: 1, lastsMs: 500 }).text();
}

test.each(["requested", "created"] as const)("waits for UI after %s before reporting success", async status => {
  const uiReady = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const events = await watch(status, { uiReady });
  expect(uiReady).toHaveBeenCalledTimes(2);
  expect(events.match(/"created"/g)).toHaveLength(1);
  expect(events.indexOf("waiting")).toBeLessThan(events.indexOf("created"));
});

test.each(["requested", "failed"] as const)("terminates on creation failure from %s", async status => {
  const uiReady = vi.fn();
  const events = await watch(status, { uiReady, next: async () => ({ type: BIRTH_EVENT_TYPES[1]!, offset: 2 }) });
  expect(events).toContain('"failed"');
  expect(events).not.toContain('"created"');
  expect(uiReady).not.toHaveBeenCalled();
});
