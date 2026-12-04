import { expect, test } from "vitest";
import { keyScopeFor, namedWorkerLoad } from "./worker-loader.ts";

test("a module of the published config is found by its name in the tree and by its name from the entry repo's root", () => {
  const byRootName = namedWorkerLoad(
    { spec: pointer(), vouched: true },
    "apps/agents/backend.ts",
    "test",
    "AgentsDurableObject",
  );
  const byTreeName = namedWorkerLoad(
    { spec: pointer(), vouched: true },
    "config/apps/agents/backend.ts",
    "test",
  );

  expect(byRootName).toMatchObject({ moduleIdentity: "identity of the backend", generation: 7 });
  expect(byTreeName).toMatchObject({ moduleIdentity: "identity of the backend", generation: 7 });
  // a name that two repos have: with no folder it is the entry repo's, with a folder that repo's
  expect(namedWorkerLoad({ spec: pointer(), vouched: true }, "agents.ts", "test")).toMatchObject({
    moduleIdentity: "identity of config's agents",
  });
  expect(
    namedWorkerLoad({ spec: pointer(), vouched: true }, "stdlib/agents.ts", "test"),
  ).toMatchObject({ moduleIdentity: "identity of stdlib's agents" });
  expect(() => namedWorkerLoad({ spec: pointer(), vouched: true }, "apps/none.ts", "test")).toThrow(
    'test: the worker its source names publishes no module "apps/none.ts"',
  );
  expect(() =>
    namedWorkerLoad({ spec: pointer(), vouched: true }, "apps/agents/backend.ts", "test", "Other"),
  ).toThrow('publishes no Durable Object class "Other" in "apps/agents/backend.ts"');
});

test("a class asked of a module that threw at load when it was published is refused with what the module threw", () => {
  expect(() =>
    namedWorkerLoad({ spec: pointer(), vouched: true }, "broken.ts", "test", "MeldDurableObject"),
  ).toThrow(
    'test: the worker its source names publishes no Durable Object class "MeldDurableObject" in "broken.ts": that module threw at load when it was published: ReferenceError: process is not defined',
  );
  // the module itself is published: only a class of it is not there
  expect(namedWorkerLoad({ spec: pointer(), vouched: true }, "broken.ts", "test")).toMatchObject({
    moduleIdentity: "identity of the broken module",
  });
});

/** The config pointer of a mind whose entry repo is `config`, as a publication writes it. */
function pointer() {
  return {
    source: ["itx", "config", ["modules", {}]],
    cacheKey: "tree",
    mainModule: "config/worker.ts",
    manifest: {
      generation: 7,
      modules: {
        "config/worker.ts": { identity: "identity of the entry", classes: [] },
        "config/agents.ts": { identity: "identity of config's agents", classes: [] },
        "stdlib/agents.ts": { identity: "identity of stdlib's agents", classes: [] },
        "config/broken.ts": {
          identity: "identity of the broken module",
          classes: [],
          loadError: "ReferenceError: process is not defined",
        },
        "config/apps/agents/backend.ts": {
          identity: "identity of the backend",
          classes: ["AgentsDurableObject"],
        },
      },
    },
  };
}

test("only a source expression under the caller's own cacheKey asks what its key is scoped by", async () => {
  const asked: unknown[] = [];
  const keyScopeOf = async (source: unknown) => {
    asked.push(source);
    return "scope";
  };
  expect(await keyScopeFor({ source: "itx.config.appTree", cacheKey: "k" }, keyScopeOf)).toBe(
    "scope",
  );
  // a worker's name, and files, whose identity is their content
  expect(await keyScopeFor({ source: "itx.config.appTree" }, keyScopeOf)).toBeUndefined();
  expect(
    await keyScopeFor({ source: { "worker.js": "export default {}" }, cacheKey: "k" }, keyScopeOf),
  ).toBeUndefined();
  expect(asked).toEqual(["itx.config.appTree"]);
});
