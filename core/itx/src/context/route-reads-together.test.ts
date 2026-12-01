// route-reads-together.test.ts — a call's route begins together the reads that it made one after
// the other the last time, and the gate's read with them (./itx-expression-rewriting.ts
// `tablesCrossed`, `#dispatch`).
import type { ItxExpression } from "iterate/expression";
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import {
  type ItxExpressionRewriteRule,
  ItxExpressionResolver,
} from "./itx-expression-rewriting.ts";

const READ_MS = 30;
let log: string[] = [];

async function read<T>(name: string, answer: T): Promise<T> {
  log.push(`sent ${name}`);
  await new Promise((resolve) => setTimeout(resolve, READ_MS));
  log.push(`answered ${name}`);
  return answer;
}

defineItxHost({
  firstPartyFacets: {},
  acts: {
    verbRules: () => read("the gate", []),
    ask: async () => {
      throw new Error("no verb is held here");
    },
  },
});

// `/caller` sends `itx.far` to the root, and the root sends it to `/far`.
const far: ItxExpression = ["itx", ["cd", "/far"], "facets", ["get", "one"]];
const tables: Record<string, ItxExpressionRewriteRule[]> = {
  "/caller": [{ match: ["itx", "far"], target: ["itx", ["cd", "/"], "far"] }],
  "/": [{ match: ["itx", "far"], target: far }],
  "/far": [],
};

/** A resolver with no object behind it, as a script's or an agent's is: it reads every table. */
function resolverAt(path: string, rows = tables) {
  return new ItxExpressionResolver({
    path,
    caller: () => ({ principal: null }),
    builtIns: {},
    reach: {
      recordLoopLimit: () => undefined,
      snapshotOf: (there) =>
        read(there, { rules: rows[there]!, readAt: Date.now(), expiresAt: Date.now() + 60_000 }),
      located: async () => "called",
      workersOf: () => ({}),
    },
  });
}

test("a route reads its tables one after the other the first time, and together the next time", async () => {
  log = [];
  const handle = { $itxHandleExpression: ["itx", "facets", ["get", "one"]] };
  expect(await resolverAt("/caller").invoke(["itx", "far"])).toEqual(handle);
  // the gate's read began with the first table's, and each table's after the one before it
  expect(log).toEqual([
    "sent the gate",
    "sent /caller",
    "answered the gate",
    "answered /caller",
    "sent /",
    "answered /",
    "sent /far",
    "answered /far",
  ]);

  log = [];
  expect(await resolverAt("/caller").invoke(["itx", "far"])).toEqual(handle);
  expect(log.slice(0, 4).sort()).toEqual(["sent /", "sent /caller", "sent /far", "sent the gate"]);
});

test("a route that is refused begins no reads the next time", async () => {
  expect(await resolverAt("/caller").invoke(["itx", "far"])).toBeDefined();
  // the root's row is gone: the name resolves to nothing there
  const rows = { ...tables, "/": [] };
  await expect(resolverAt("/caller", rows).invoke(["itx", "far"])).rejects.toThrow();

  log = [];
  await expect(resolverAt("/caller", rows).invoke(["itx", "far"])).rejects.toThrow();
  expect(log.filter((line) => line.startsWith("sent /"))).toEqual(["sent /caller", "sent /"]);
});
