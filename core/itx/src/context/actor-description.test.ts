import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { actorQuery, describeActor } from "./actor-description.ts";
import { ItxExpressionResolver, normalizeRewriteRuleConfigured } from "./itx-expression-rewriting.ts";

defineItxHost({ firstPartyFacets: {}, roots: {} });
const typescript = "interface Actor { ping(): Promise<string> }";
const actor = { match: "itx.box.peer", target: "itx.builtins.facets.get('test')", description: "Test peer", context: "/" };
const provider = { match: "itx.describe", target: "itx.builtins.kv.get", context: "/", byConfig: true as const };
const service = { ...actor, match: "itx.box", target: "itx.builtins.box", typescript };
const rows = [actor, service, provider, { ...actor, match: "itx.hidden", target: null }];

test("actor discovery uses the caller's script rows and never invokes the peer", async () => {
  const resolver = new ItxExpressionResolver({
    path: "/",
    caller: () => ({ principal: null }),
    rewriteRules: () => [normalizeRewriteRuleConfigured(service), { ...normalizeRewriteRuleConfigured(provider), byConfig: true }],
    builtIns: {
      box: { child: { describe: () => ({ description: "Child", typescript }) } },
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
  expect(root).toMatchObject({ description: expect.stringContaining(actor.match), typescript: expect.stringContaining('"box"') });
  expect(JSON.stringify(root)).not.toContain("hidden");
  await expect(resolver.invoke("itx.box.peer.describe()")).resolves.toEqual({ description: actor.description, typescript });
  await expect(resolver.invoke("itx.box.child.describe()")).resolves.toEqual({ description: "Child", typescript });
  await expect(resolver.invoke("itx.hidden.describe()")).rejects.toThrow("No visible actor");
});

test("preserve calls with arguments, handles and context prefixes", () => {
  expect(actorQuery(["itx", ["cd", "/"], "builtins", "kv", ["describe"]])).toBeUndefined();
  expect(actorQuery(["itx", "secrets", ["describe", "/secrets/demo"]])).toBeUndefined();
  expect(actorQuery(["itx", "repos", ["get", "x"], ["describe"]])).toBeUndefined();
  expect(actorQuery(["itx", ["cd", "/"], "repos", ["describe"]])).toEqual({ name: "itx.repos", base: ["itx", ["cd", "/"]] });
});

test("explicit contract wins and missing interfaces cannot masquerade as success", async () => {
  const normalized = normalizeRewriteRuleConfigured({ ...actor, typescript });
  expect(normalized.typescript).toBe(typescript);
  expect(() => normalizeRewriteRuleConfigured({ ...actor, typescript: " " })).toThrow("interface Actor");
  expect(await describeActor(actor.match, [{ ...actor, typescript }, provider], async () => "")).toEqual({ description: actor.description, typescript });
  await expect(describeActor(actor.match, rows, async () => "")).rejects.toThrow("TypeScript interface");
});

test("a builtin alias and an app get the target contract, with no raw target in the result", async () => {
  const alias = { ...actor, target: "itx.builtins.kv" };
  const lookup = async (q: { name: string; workerKey?: string }) => {
    expect(q).not.toHaveProperty("target");
    expect(q.workerKey ?? q.name).toBe("itx.kv");
    return typescript;
  };
  await describeActor(actor.match, [alias, provider], lookup);
  const app = { ...actor, target: "itx.cd('/').workers.get({cacheKey:'itx.kv'})", byConfig: true as const };
  await describeActor(actor.match, [app, provider], lookup);
});
