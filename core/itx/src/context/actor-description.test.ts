import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { actorQuery, describeActor } from "./actor-description.ts";
import { ItxExpressionResolver, normalizeRewriteRuleConfigured } from "./itx-expression-rewriting.ts";

defineItxHost({ firstPartyFacets: {}, roots: {} });
const typescript = "interface Actor { ping(): Promise<string> }";
const actor = { match: "itx.box.peer", target: "itx.builtins.kv", description: "Test peer", context: "/" };
const provider = { match: "itx.describe", target: "itx.builtins.kv.get", context: "/", byConfig: true as const };
const rows = [actor, provider, { ...actor, match: "itx.hidden", target: null }];

test("actor discovery uses the caller's script rows and never invokes the peer", async () => {
  const resolver = new ItxExpressionResolver({
    path: "/",
    caller: () => ({ principal: null }),
    rewriteRules: () => [{ ...normalizeRewriteRuleConfigured(provider), byConfig: true }],
    builtIns: {
      rewriteRules: { forScripts: () => rows },
      kv: { get: (input: { name: string }) => input.name === actor.match ? typescript : "" },
    },
    reach: {
      recordLoopLimit() {},
      snapshotOf: async () => { throw Error("unexpected snapshot"); },
      located: async () => { throw Error("unexpected call"); },
      workersOf: () => { throw Error("unexpected worker"); },
    },
  });
  const root = await resolver.invoke("itx.describe()");
  expect(root).toMatchObject({ description: actor.match, typescript: expect.stringContaining('"peer"') });
  expect(JSON.stringify(root)).not.toContain("hidden");
  await expect(resolver.invoke("itx.box.peer.describe()")).resolves.toEqual({ description: actor.description, typescript });
  await expect(resolver.invoke("itx.hidden.describe()")).rejects.toThrow("No visible actor");
});

test("preserve calls with arguments, handles and context prefixes", () => {
  expect(actorQuery(["itx", "secrets", ["describe", "/secrets/demo"]])).toBeUndefined();
  expect(actorQuery(["itx", "repos", ["get", "x"], ["describe"]])).toBeUndefined();
  expect(actorQuery(["itx", ["cd", "/"], "repos", ["describe"]])).toEqual({ name: "itx.repos", base: ["itx", ["cd", "/"]] });
});

test("explicit contract wins and missing interfaces cannot masquerade as success", async () => {
  const normalized = normalizeRewriteRuleConfigured({ ...actor, typescript });
  expect(normalized.typescript).toBe(typescript);
  expect(() => normalizeRewriteRuleConfigured({ ...actor, typescript: " " })).toThrow("interface Actor");
  expect(describeActor(actor.match, [{ ...actor, typescript }, provider], async () => "")).toEqual({ description: actor.description, typescript });
  await expect(describeActor(actor.match, rows, async () => "")).rejects.toThrow("TypeScript interface");
});
