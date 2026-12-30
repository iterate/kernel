import { expect, test } from "vitest";
import { MindFacet } from "./durable-object.ts";

test.each([
  ["requested", false, null, "requested"],
  ["failed", false, null, "failed"],
  ["created", false, null, "created"],
  ["created", true, null, "building"],
  ["created", true, "a".repeat(40), "created"],
] as const)("birth %s, ui=%s, build=%s", async (status, ui, commit, expected) => {
  const repos = ui ? { "/repos/ui": {} } : {};
  const facet = {
    catchUpFromLog: async () => {},
    snapshot: async () => ({ state: { creation: { status }, repos } }),
    getItx: () => ({
      [Symbol.dispose]() {},
      invoke: async ([, , , [method, key]]: [string, string, string, string[]]) =>
        method === "list" ? { keys: commit ? [key] : [] } : commit,
    }),
  };
  expect(await MindFacet.prototype.birthStatus.call(facet as unknown as MindFacet)).toBe(expected);
});

test("one wait spans creation and UI publication, using each log's own cursor", async () => {
  let created = false;
  let published = false;
  let remaining = 0;
  const facet = {
    catchUpFromLog: async () => {},
    snapshot: async () => ({
      offset: 12,
      state: { creation: { status: created ? "created" : "requested" }, repos: { "/repos/ui": {} } },
    }),
    getItx: () => ({
      [Symbol.dispose]() {},
      invoke: async (call: unknown[]) => {
        const [method, input] = call.at(-1) as [string, unknown];
        if (method === "list") return { keys: published ? [input] : [] };
        if (method === "get") return "a".repeat(40);
        if (method === "readEvents") {
          expect(call.slice(2)).toEqual([["cd", "/apps/esm"], "builtins", ["readEvents", 0, 1, { before: true }]]);
          return { events: [{ offset: 7 }] };
        }
        expect(method).toBe("waitForEvent");
        const arg = input as { afterOffset: number; type: string[]; timeoutMs: number };
        if (!created) {
          expect(call[2]).toEqual(["cd", "/"]);
          expect(arg.afterOffset).toBe(12);
          expect(arg.type).toEqual(["events.iterate.com/mind/created", "events.iterate.com/mind/create-failed"]);
          remaining = arg.timeoutMs;
          expect(remaining).toBeLessThanOrEqual(90_000);
          created = true;
        } else {
          expect(call[2]).toEqual(["cd", "/apps/esm"]);
          expect(arg).toMatchObject({
            afterOffset: 7,
            type: ["events.iterate.com/esm/build-finished", "events.iterate.com/esm/build-dequeued"],
            payload: { name: "ui", newest: true },
          });
          expect(arg.timeoutMs).toBeLessThanOrEqual(remaining);
          published = true;
        }
      },
    }),
  };
  expect(await MindFacet.prototype.birthStatus.call(facet as unknown as MindFacet, true)).toBe("created");
});

test("a timeout rechecks the current status without returning event details", async () => {
  let waiting = true;
  const facet = {
    catchUpFromLog: async () => {},
    snapshot: async () => ({
      offset: 1,
      state: { creation: waiting ? undefined : { status: "failed", error: "private" } },
    }),
    getItx: () => ({
      [Symbol.dispose]() {},
      invoke: async () => {
        waiting = false;
        throw Object.assign(new Error("private"), { code: "WAIT_TIMEOUT" });
      },
    }),
  };
  expect(await MindFacet.prototype.birthStatus.call(facet as unknown as MindFacet, true)).toBe("failed");
});
