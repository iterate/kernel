import { expect, test, vi } from "vitest";
import { birthStatus } from "../http.ts";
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

test.each(["build-finished", "build-dequeued"])("a late UI %s is ready before KV reads catch up", async (kind) => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0);
  let status = "requested";
  const calls: string[] = [];
  const result = await birthStatus(true, (path) => ({
    read: async (after, limit, options) => {
      expect([after, limit, options]).toEqual([0, 1, { before: true }]);
      return { events: [{ offset: 12 }] } as never;
    },
    invoke: async (call) => {
      const [method, filter] = (call as unknown[][]).at(-1)!;
      if (method === "birthStatus") {
        expect(path).toBe("/");
        expect(call).toEqual(["itx", "builtins", "facets", ["get", "mind"], ["birthStatus"]]);
        return status;
      }
      calls.push(path);
      expect(call).toEqual(["itx", "builtins", ["waitForEvent", filter]]);
      if (path === "/") {
        expect(filter).toEqual({
          type: ["events.iterate.com/mind/created", "events.iterate.com/mind/create-failed"],
          afterOffset: 12,
          timeoutMs: 110_000,
        });
        now.mockReturnValue(10_000);
        status = "building";
      } else {
        expect(filter).toEqual({
          type: ["events.iterate.com/esm/build-finished", "events.iterate.com/esm/build-dequeued"],
          payload: { name: "ui", newest: true },
          afterOffset: 0,
          timeoutMs: 100_000,
        });
        now.mockReturnValue(105_000);
        return { type: "events.iterate.com/esm/" + kind, payload: { name: "ui", newest: true } };
      }
    },
  }));
  expect(result).toBe("created");
  expect(calls).toEqual(["/", "/apps/esm"]);
});

test("a timeout rechecks the current status without returning event details", async () => {
  let waiting = true;
  const result = await birthStatus(true, () => ({
    read: async () => ({ events: [], atHead: true, scannedThroughOffset: 0 }),
    invoke: async (call) => {
      if ((call as unknown[][]).at(-1)![0] === "birthStatus") return waiting ? "unborn" : "failed";
      waiting = false;
      throw Object.assign(new Error("private"), { code: "WAIT_TIMEOUT" });
    },
  }));
  expect(result).toBe("failed");
});
