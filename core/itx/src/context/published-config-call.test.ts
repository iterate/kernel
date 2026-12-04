// published-config-call.test.ts — what a producer under its caller's own `cacheKey` is scoped by
// (`ItxExpressionResolver.publishedConfigCall`): a call of the published config has one name in
// every context whose table routes it there, and no other producer has one.
import type { ItxExpression } from "iterate/expression";
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import {
  type ItxExpressionRewriteRule,
  ItxExpressionResolver,
  normalizeRewriteRuleConfigured,
} from "./itx-expression-rewriting.ts";

defineItxHost({ firstPartyFacets: {} });

const rule = (match: string, target: unknown) =>
  normalizeRewriteRuleConfigured({ match, target } as never) as ItxExpressionRewriteRule;
const pointer = (cacheKey: string) =>
  rule("itx.config", [
    "itx",
    "builtins",
    "workers",
    ["get", { source: "itx.config.modules", cacheKey }],
  ]);
// a context's own worker, under a name of its own
const OWN = rule("itx.tree", [
  "itx",
  "builtins",
  "workers",
  ["get", { source: { "worker.js": "export default {}" }, cacheKey: "own" }],
]);
const TO_ROOT = rule("itx", ["itx", ["cd", "/"]]);

function resolverAt(path: string, tables: Record<string, ItxExpressionRewriteRule[]>) {
  return new ItxExpressionResolver({
    path,
    caller: () => ({ principal: null }),
    builtIns: {},
    rewriteRules: () => tables[path] || [],
    reach: {
      recordLoopLimit: () => undefined,
      snapshotOf: async (at) => ({
        version: "one",
        rules: tables[at] || [],
        readAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
      heldSnapshotOf: () => undefined,
      located: async () => undefined,
      workersOf: () => ({}),
    },
  } as ConstructorParameters<typeof ItxExpressionResolver>[0]);
}

const APP_TREE: ItxExpression = ["itx", "config", ["appTree", { app: "/repos/docs" }]];

test("a producer that is a call of the published config has one scope in every context that routes it there, whatever the config's commit", async () => {
  const tables = { "/": [pointer("c1")], "/docs/a": [TO_ROOT], "/docs/b": [TO_ROOT] };
  const a = await resolverAt("/docs/a", tables).publishedConfigCall(APP_TREE);
  const b = await resolverAt("/docs/b", tables).publishedConfigCall(APP_TREE);
  const root = await resolverAt("/", tables).publishedConfigCall(APP_TREE);
  expect(a.scope).toMatch(/^[0-9a-f]{64}$/);
  expect([b.scope, root.scope]).toEqual([a.scope, a.scope]);
  // the pointer's spec is no part of the scope: the caller's cacheKey says when the code changes
  const later = { ...tables, "/": [pointer("c2")] };
  expect((await resolverAt("/docs/a", later).publishedConfigCall(APP_TREE)).scope).toBe(a.scope);
  // another call of the config is other files
  const other = await resolverAt("/docs/a", tables).publishedConfigCall([
    "itx",
    "config",
    ["appTree", { app: "/repos/other" }],
  ]);
  expect(other.scope).toMatch(/^[0-9a-f]{64}$/);
  expect(other.scope).not.toBe(a.scope);
});

test("a producer that is not a call of the published config has no scope: its key stays its context's own", async () => {
  const tables = {
    "/": [pointer("c1")],
    "/jail": [OWN, TO_ROOT],
    // the config's name sent to a worker of the context's own, by a rule that is not the pointer
    "/alias": [rule("itx.mine", ["itx", "tree"]), OWN],
  };
  const scopeOf = async (path: string, call: ItxExpression) =>
    (await resolverAt(path, tables).publishedConfigCall(call)).scope;
  // a worker that the context's own rule names
  expect(await scopeOf("/jail", ["itx", "tree", ["files"]])).toBeUndefined();
  expect(await scopeOf("/alias", ["itx", "mine", ["files"]])).toBeUndefined();
  // a call that is no worker's
  expect(await scopeOf("/", ["itx", "kv", ["get", "tree"]])).toBeUndefined();
  // a call that no rule matches
  expect(await scopeOf("/alias", ["itx", "config", ["appTree", {}]])).toBeUndefined();
  // the same context still reaches the config by the pointer
  expect(await scopeOf("/jail", APP_TREE)).toMatch(/^[0-9a-f]{64}$/);
});
