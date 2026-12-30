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
