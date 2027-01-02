import type { FacetSpec } from "iterate/api";
import { expect, test, vi } from "vitest";
import { defineItxHost } from "../host.ts";
import { FacetHost } from "./facet-host.ts";
import { ruleSnapshots, type RulesSnapshotAnswer } from "./rule-snapshots.ts";

defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async ({ invoke }) => {
      let ready = false;
      return {
        loaderId: "new",
        prepareCode: async () => {
          await invoke(["itx", ["produce"]]);
          ready = true;
          return false;
        },
        load: () => ({ getDurableObjectClass: () => (ready ? "prepared" : "ordinary") }) as never,
        retire: () => {},
      };
    },
  },
});

function setup(claimed = false, path = "/agents/test", beforeLock?: (ctx: object) => void) {
  const kv = new Map<string, unknown>([
    ["facet:app", { source: ["itx", ["produce"]], cacheKey: "v1", className: "App" }],
    ["facet:app:loader-id", "old"],
    ["facet-ran:app", true],
  ]);
  if (claimed) kv.set("facet-claim:app", { at: Date.now() });
  const calls: string[] = [];
  const metrics: unknown[] = [];
  const subscriptions: Record<string, unknown> = {};
  const state = { subscriptions, pushes: {}, itxExpressionRewriteRules: {}, paused: null as object | null };
  let failOpen = false;
  let hangOpen = false;
  let failGuard = false;
  const running = new Map<string, string>();
  let failBind = false;
  let locked = false;
  let produce = async () => {};
  const invoke = async () => {
    calls.push(locked ? "blocked" : "produce");
    await produce();
  };
  let publication = 1;
  let scoped = false;
  const namedWorker = vi.fn(async () => {
    const generation = publication;
    return {
      spec: { source: ["itx", ["produce"]], cacheKey: "published-" + generation },
      vouched: true,
      invoke,
      isCurrent: () => generation === publication,
    };
  });
  const host = new FacetHost({
    ctx: {
      facets: {
        get: (name: string, start: () => { class: string }) => {
          const target = running.get(name) ?? start().class;
          if (failBind && name === "app" && target === "prepared") {
            failBind = false;
            throw new Error("failed before binding");
          }
          running.set(name, target);
          return {
            ping: async () => {
              calls.push("ping " + target);
              if (target === "guard" && failGuard) throw new Error("guard unavailable");
            },
            catchUpFromLog: () => {
              calls.push("catch up " + target);
              return target;
            },
            open: async () => {
              calls.push("open " + target);
              if (hangOpen) await new Promise(() => {});
              if (failOpen) throw new Error("open failed");
            },
            read: () => target,
          };
        },
        delete: (name: string) => {
          running.delete(name);
        },
        abort: (name: string) => {
          running.delete(name);
        },
      },
      storage: {
        kv: {
          get: (key: string) => kv.get(key),
          put: (key: string, value: unknown) => kv.set(key, value),
          delete: (key: string) => kv.delete(key),
          list: ({ prefix }: { prefix: string }) =>
            new Map([...kv].filter(([key]) => key.startsWith(prefix))),
        },
      },
      exports: { FacetStorageGuard: () => "guard" },
      async blockConcurrencyWhile(work: () => Promise<unknown>) {
        beforeLock?.(this);
        locked = true;
        try {
          return await work();
        } finally {
          locked = false;
        }
      },
    },
    deployId: "deploy",
    iterateContextName: path,
    path,
    itxEntrypoint: () => ({}),
    keyScopeOf: async () => {
      const generation = publication;
      return scoped ? { scope: "publisher/tree", isCurrent: () => generation === publication } : undefined;
    },
    invoke,
    namedWorker,
    stream: { coreReducedState: state },
    reconcileAlarm: () => {},
    loadedFacetMaterialized: () => {},
    metrics: (...args: unknown[]) => metrics.push(args),
    cause: () => undefined,
    caller: () => ({ path }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);
  return {
    host,
    calls,
    metrics,
    subscriptions,
    state,
    kv,
    namedWorker,
    running,
    failNextBind: () => {
      failBind = true;
    },
    publish: () => publication++,
    scope: (active = true) => {
      scoped = active;
    },
    locked: () => locked,
    hangOpen: (block = true) => {
      hangOpen = block;
    },
    failGuard: () => {
      failGuard = true;
    },
    failOpen: (fail: boolean) => {
      failOpen = fail;
    },
    producer: (work: typeof produce) => {
      produce = work;
    },
    read: () => host.callFacetAsPlatform("app", [["read"]]),
  };
}

test("only pin transitions report a change, independently for each child", () => {
  const { host } = setup();
  expect(host.pin("a", false)).toBe(false);
  expect(host.pin("a", true)).toBe(true);
  expect(host.pin("a", true)).toBe(false);
  expect(host.pin("b", true)).toBe(true);
  expect(host.pin("a", false)).toBe(true);
  expect(host.hasPinnedFacet()).toBe(true);
  expect(host.pin("b", false)).toBe(true);
  expect(host.pin("b", false)).toBe(false);
  expect(host.hasPinnedFacet()).toBe(false);
});

test("a bad list cannot install or remove a pin", () => {
  const { host } = setup();
  expect(() => host.pin("line", true, [""])).toThrow("keepWarm");
  expect(host.hasPinnedFacet()).toBe(false);
  host.pin("line", true, ["app"]);
  expect(() => host.pin("line", false, "app" as never)).toThrow("keepWarm");
  expect(host.hasPinnedFacet()).toBe(true);
  expect(host.runningModuleTag("line")).toBe(-1);
});

test("restart and activation each isolate reads started while waiting for the lock", async () => {
  const earlier = Promise.withResolvers<RulesSnapshotAnswer>();
  const reads: Promise<unknown>[] = [];
  const app = setup(false, "/agents/test", (ctx) => {
    reads.push(ruleSnapshots.get("/", ctx, () => earlier.promise));
  });
  try {
    const detached = ["rule_snapshot.lock_detached", [1, 1, 1]];
    await app.host.startFacetsTheLastIncarnationRan();
    expect(app.metrics).toEqual([detached]);
    expect(await app.read()).toBe("prepared");
    expect(app.metrics.filter((row) => Array.isArray(row) && row[0] === detached[0]))
      .toEqual([detached, detached]);
  } finally {
    earlier.resolve({ version: "first", rules: [], routing: { fetchRoutes: {}, ingressTarget: null } });
    await Promise.all(reads);
  }
});

test("birth guards storage, and a stalled keyed producer holds no input lock", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["ping guard"]);
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
  const gate = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  app.producer(async () => {
    pending.resolve();
    await gate.promise;
  });
  const read = app.read();
  await pending.promise;
  expect(app.locked()).toBe(false);
  gate.resolve();
  expect(await read).toBe("prepared");
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);
  expect(app.kv.get("facet:app:loader-id")).toBe("new");
  await app.host.resetUnclaimedLoadedFacets();
  expect(app.calls.at(-1)).toBe("ping guard");
  expect(await app.read()).toBe("prepared");
});

const published = {
  source: ["itx", ["cd", "/"], "config"],
  mainModule: "app.ts",
  className: "App",
} satisfies FacetSpec;

const installedAgent = {
  target: ["itx", "facets", ["get", "agent"], "processEventBatch"],
  consumes: ["events.iterate.com/agent/context-added"],
  hostedFacet: { ...published, name: "agent", className: "AgentFacet" },
};

test.each(["/scratch/test", "/spaces/nested/room"])(
  "an installed agent at %s also keeps its producers outside the birth and quiet locks",
  async (path) => {
    const app = setup(false, path);
    app.subscriptions.agent = installedAgent;
    app.kv.set("facet:app", published);
    await app.host.startFacetsTheLastIncarnationRan();
    expect(app.calls).toEqual(["ping guard"]);
    expect(app.namedWorker).not.toHaveBeenCalled();
    expect(await app.read()).toBe("prepared");
    expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);
    expect(await app.host.resetUnclaimedLoadedFacets()).toEqual(["app"]);
    expect(app.calls.at(-1)).toBe("ping guard");

    // Removing the agent stops extending the policy to other children.
    delete app.subscriptions.agent;
    expect(await app.read()).toBe("prepared");
    await app.host.resetUnclaimedLoadedFacets();
    expect(app.calls.at(-1)).toBe("open ordinary");
  },
);

test("an installed agent protects its keyed production too, without opening on a list", async () => {
  const app = setup(false, "/projects/sample");
  app.subscriptions.agent = installedAgent;
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["ping guard"]);
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);
});

const legacyAgent = {
  className: "AgentFacet",
  mainModule: "facets.ts",
  cacheKey: "agent:" + "a".repeat(24),
};
const legacySource = [
  "itx", ["cd", "/"], "repos", ["get", "/repos/stdlib"],
  ["modules", { dir: "agent", commitOid: "b".repeat(40) }],
];

test("a checkpoint without a source can use the matching stored agent spec", async () => {
  const app = setup(false, "/scratch/test");
  app.subscriptions.agent = { ...installedAgent, hostedFacet: { name: "agent", ...legacyAgent } };
  app.kv.set("facet:agent", { ...legacyAgent, source: legacySource });
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["ping guard"]);
  expect(await app.read()).toBe("prepared");
  await app.host.resetUnclaimedLoadedFacets();
  expect(app.calls.at(-1)).toBe("ping guard");
});

test.each([
  { cacheKey: "agent:" + "c".repeat(24) },
  { cacheKey: "custom", source: legacySource },
  { source: ["itx", "custom"] },
  { source: [...legacySource.slice(0, 4), ["modules", { dir: "agent" }]] },
  { source: [...legacySource, "custom"] },
  { mainModule: "different.ts" },
])("an unrelated agent source cannot use the stored spec (%#)", async (changes) => {
  const app = setup(false, "/scratch/test");
  app.subscriptions.agent = {
    ...installedAgent,
    hostedFacet: { name: "agent", ...legacyAgent, ...changes },
  };
  app.kv.set("facet:agent", { ...legacyAgent, source: legacySource });
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["open ordinary"]);
});

test.each([
  { target: ["itx", "facets", ["get", "agent"], "deliverEvent"] },
  { target: ["itx", "facets", ["get", "different"], "processEventBatch"] },
  { target: ["itx", "facets", ["get", "agent", { className: "Other" }], "processEventBatch"] },
  { consumes: ["events.iterate.com/itx/woken"] },
  { halted: { attempts: 1 } },
  { hostedFacet: undefined },
  { hostedFacet: { ...installedAgent.hostedFacet, name: "different" } },
  { hostedFacet: { ...installedAgent.hostedFacet, cacheKey: "pinned" } },
  { hostedFacet: { ...installedAgent.hostedFacet, source: ["itx", "custom"] } },
  { hostedFacet: { ...installedAgent.hostedFacet, className: "Custom" } },
])("a different subscription at the same address keeps normal startup (%#)", async (changes) => {
  const app = setup(false, "/scratch/test");
  app.subscriptions.agent = { ...installedAgent, ...changes };
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["open ordinary"]);
});

test.each(["paused", "claimed", "root", "unrelated"])(
  "an agent row does not defer a %s start",
  async (mode) => {
    const app = setup(mode === "claimed", mode === "root" ? "/" : "/projects/sample");
    app.subscriptions.agent = installedAgent;
    if (mode === "paused") app.state.paused = { reason: "paused" };
    if (mode === "unrelated")
      app.kv.set("facet:app", { ...published, source: ["itx", "custom"] });
    await app.host.startFacetsTheLastIncarnationRan();
    expect(app.calls).toEqual(["open ordinary"]);
  },
);

const repoFacetSpec = {
  source: ["itx", ["cd", "/"], "config"],
  mainModule: "stdlib/repo-facet.ts",
  className: "RepoFacet",
} satisfies FacetSpec;

const repoConsumes = [
  "events.iterate.com/repo/create-requested",
  "events.iterate.com/repo/pushed",
  "events.iterate.com/repo/commit-completed",
];

const installedRepo = {
  target: ["itx", "facets", ["get", "repo-v2"], "processEventBatch"],
  consumes: repoConsumes,
  hostedFacet: { name: "repo-v2", ...repoFacetSpec },
};

function setupRepo(claimed = false, path = "/repos/sample", beforeLock?: (ctx: object) => void) {
  const app = setup(false, path, beforeLock);
  app.kv.delete("facet:app");
  app.kv.delete("facet:app:loader-id");
  app.kv.delete("facet-ran:app");
  app.kv.set("facet:repo-v2", repoFacetSpec);
  app.kv.set("facet:repo-v2:loader-id", "old");
  app.kv.set("facet-ran:repo-v2", true);
  if (claimed) app.host.claim("repo-v2", Date.now());
  app.state.itxExpressionRewriteRules = {
    itx: { match: ["itx"], target: ["itx", ["cd", "/repos"]] },
  };
  app.subscriptions["repo-v2"] = installedRepo;
  return {
    ...app,
    readRepo: () => app.host.callFacetAsPlatform("repo-v2", [["read"]]),
  };
}

test("parallel cold repo reads prepare and open the same published worker once", async () => {
  const repo = setupRepo();
  await repo.host.startFacetsTheLastIncarnationRan();
  const reads = await Promise.all(Array.from({ length: 4 }, () => repo.readRepo()));
  expect(reads).toEqual(Array(4).fill("prepared"));
  expect(repo.calls).toEqual(["ping guard", "produce", "open prepared"]);
});

test("newly published repo code can open while the old producer is stalled", async () => {
  const repo = setupRepo();
  await repo.host.startFacetsTheLastIncarnationRan();
  const started = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
  repo.producer(async () => {
    started.resolve();
    await unblock.promise;
  });
  const old = repo.readRepo();
  await started.promise;
  repo.publish();
  repo.producer(async () => {});
  try {
    expect(await repo.readRepo()).toBe("prepared");
  } finally {
    unblock.resolve();
  }
  expect(await old).toBe("prepared");
  expect(repo.calls.filter(call => call.startsWith("open"))).toEqual(["open prepared"]);
});

test.each(["/repos/sample", "/projects/embedded-repo"])(
  "a published RepoFacet at %s guards birth and quiet without predicting a root wake",
  async (path) => {
    const repo = setupRepo(false, path);
    await repo.host.startFacetsTheLastIncarnationRan();
    expect(repo.calls).toEqual(["ping guard"]);
    expect(repo.namedWorker).not.toHaveBeenCalled();
    expect(repo.host.hasGuardedRootWakeProcessor()).toBe(false);
    expect(repo.kv.get("facet:repo-v2:loader-id")).toBe("old");
    expect(repo.metrics).toEqual([["facet.published_guard_ms", [expect.any(Number), 1], "repo-v2"]]);
    expect(await repo.host.resetUnclaimedLoadedFacets()).toEqual([]);
    expect(repo.calls).toEqual(["ping guard"]);

    expect(await repo.readRepo()).toBe("prepared");
    expect(repo.calls).toEqual(["ping guard", "produce", "open prepared"]);
    expect(repo.kv.get("facet:repo-v2:loader-id")).toBe("new");

    expect(await repo.host.resetUnclaimedLoadedFacets()).toEqual(["repo-v2"]);
    expect(repo.calls.at(-1)).toBe("ping guard");
    expect(await repo.readRepo()).toBe("prepared");

    delete repo.subscriptions["repo-v2"];
    expect(await repo.host.resetUnclaimedLoadedFacets()).toEqual(["repo-v2"]);
    expect(repo.calls.at(-1)).toBe("open ordinary");
  },
);

test("a sibling user processor on a repository context keeps eager startup", async () => {
  const repo = setupRepo(false, "/repos/sample");
  repo.kv.set("facet:custom", {
    source: ["itx", ["produce"]],
    cacheKey: "user:v1",
    className: "Custom",
  });
  repo.kv.set("facet-ran:custom", true);
  repo.kv.set("facet:sibling", published);
  repo.kv.set("facet-ran:sibling", true);
  await repo.host.startFacetsTheLastIncarnationRan();
  expect(repo.running.get("repo-v2")).toBe("guard");
  expect(repo.running.get("custom")).toBe("ordinary");
  expect(repo.running.get("sibling")).toBe("ordinary");
  expect(await repo.readRepo()).toBe("prepared");
  expect(repo.running.get("repo-v2")).toBe("prepared");
});

test.each(["published", "custom", "pinned", "observer rerouted", "repository removed"])(
  "a repository can defer both of its shared wake observers only at their published targets (%s)",
  async mode => {
    const repo = setupRepo(false, "/repos/sample");
    const config = {
      source: repoFacetSpec.source, shared: true,
      mainModule: "config/process-event.ts", className: "ProcessEventFacet",
    };
    const interests = {
      source: [...repoFacetSpec.source, ["appTree", { app: "/repos/interests", ...(mode === "pinned" && { commits: {} }) }]],
      shared: true, mainModule: "interests/worker.ts", className: "InterestsDurableObject", cacheKey: "interests:1",
    };
    if (mode === "custom") config.mainModule = interests.mainModule = "custom.ts";
    for (const [name, spec] of Object.entries({ config, interests })) {
      repo.kv.set("facet:" + name, spec);
      repo.kv.set("facet-ran:" + name, true);
      repo.subscriptions[name] = {
        target: ["itx", "builtins", "facets", ["get", name], mode === "observer rerouted" ? "deliver" : "processEventBatch"],
        hostedFacet: { ...spec, name, source: name === "config" ? spec.source : undefined },
      };
    }
    if (mode === "repository removed") delete repo.subscriptions["repo-v2"];
    await repo.host.startFacetsTheLastIncarnationRan();
    const configDeferred = mode === "published" || mode === "pinned";
    expect(repo.running.get("config")).toBe(configDeferred ? "guard" : "ordinary");
    expect(repo.running.get("interests")).toBe(mode === "published" ? "guard" : "ordinary");
    expect(repo.host.hasGuardedRootWakeProcessor()).toBe(configDeferred);
    if (mode === "published") {
      for (const name of ["config", "interests", "repo-v2"]) {
        await repo.host.callFacetAsPlatform(name, [["catchUpFromLog"]]);
        expect(repo.running.get(name)).toBe("prepared");
      }
    }
  },
);

test("a config republication while preparing a guarded RepoFacet re-resolves before opening", async () => {
  let change = false;
  const repo = setupRepo(false, "/repos/config", () => {
    if (change) repo.publish();
    change = false;
  });
  await repo.host.startFacetsTheLastIncarnationRan();
  change = true;
  expect(await repo.readRepo()).toBe("prepared");
  expect(repo.namedWorker).toHaveBeenCalledTimes(2);
  expect(repo.calls).toEqual(["ping guard", "produce", "produce", "open prepared"]);
});

test.each([
  { label: "missing subscription", mutate: (r: ReturnType<typeof setupRepo>) => delete r.subscriptions["repo-v2"] },
  { label: "paused context", mutate: (r: ReturnType<typeof setupRepo>) => (r.state.paused = { reason: "paused" }) },
  { label: "halted row", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, halted: { attempts: 1 } }) },
  { label: "missing hostedFacet", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: undefined }) },
  { label: "non-batch target", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, target: ["itx", "facets", ["get", "repo-v2"], "deliverEvent"] }) },
  { label: "different target facet", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, target: ["itx", "facets", ["get", "other"], "processEventBatch"] }) },
  { label: "masked itx rule", mutate: (r: ReturnType<typeof setupRepo>) => (r.state.itxExpressionRewriteRules = { itx: { match: ["itx"], target: null } }) },
  { label: "rewritten facets rule", mutate: (r: ReturnType<typeof setupRepo>) => (r.state.itxExpressionRewriteRules = { facets: { match: ["itx", "facets"], target: ["itx", ["cd", "/other"], "facets"] } }) },
  { label: "different className", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: { ...installedRepo.hostedFacet, className: "CustomRepo" } }) },
  { label: "mismatched mainModule", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: { ...installedRepo.hostedFacet, mainModule: "other.ts" } }) },
  { label: "missing mainModule", mutate: (r: ReturnType<typeof setupRepo>) => { r.kv.set("facet:repo-v2", { ...repoFacetSpec, mainModule: undefined }); r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: { ...installedRepo.hostedFacet, mainModule: undefined } }; } },
  { label: "pinned cacheKey", mutate: (r: ReturnType<typeof setupRepo>) => { r.kv.set("facet:repo-v2", { ...repoFacetSpec, cacheKey: "pinned" }); r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: { ...installedRepo.hostedFacet, cacheKey: "pinned" } }; } },
  { label: "shared facet", mutate: (r: ReturnType<typeof setupRepo>) => { r.kv.set("facet:repo-v2", { ...repoFacetSpec, shared: true }); r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: { ...installedRepo.hostedFacet, shared: true } }; } },
  { label: "custom source", mutate: (r: ReturnType<typeof setupRepo>) => { r.kv.set("facet:repo-v2", { ...repoFacetSpec, source: ["itx", "custom"] }); r.subscriptions["repo-v2"] = { ...installedRepo, hostedFacet: { ...installedRepo.hostedFacet, source: ["itx", "custom"] } }; } },
  { label: "stored memo diverges from subscription", mutate: (r: ReturnType<typeof setupRepo>) => r.kv.set("facet:repo-v2", { ...repoFacetSpec, className: "Other" }) },
  { label: "missing repo event", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, consumes: ["events.iterate.com/repo/pushed"] }) },
  { label: "consumes woken", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, consumes: [...repoConsumes, "events.iterate.com/itx/woken"] }) },
  { label: "wildcard consumes", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, consumes: ["*"] }) },
  { label: "absent consumes", mutate: (r: ReturnType<typeof setupRepo>) => (r.subscriptions["repo-v2"] = { ...installedRepo, consumes: undefined }) },
])("a lookalike or modified repo context keeps eager startup ($label)", async ({ mutate }) => {
  const repo = setupRepo(false, "/repos/lookalike");
  mutate(repo);
  await repo.host.startFacetsTheLastIncarnationRan();
  expect(repo.calls).toEqual(["open ordinary"]);
});

test("a claimed repo-v2 still opens at birth", async () => {
  const repo = setupRepo(true, "/repos/sample");
  await repo.host.startFacetsTheLastIncarnationRan();
  expect(repo.calls).toEqual(["open ordinary"]);
});

test("a repo-v2 row on the root keeps root startup and quiet rules unchanged", async () => {
  const repo = setupRepo(false, "/");
  repo.kv.set("facet:custom", { source: ["itx", ["produce"]], cacheKey: "v1", className: "App" });
  repo.kv.set("facet-ran:custom", true);
  await repo.host.startFacetsTheLastIncarnationRan();
  expect(repo.calls).toEqual(["open ordinary", "open ordinary"]);
  expect(repo.host.rootBirthGuardCount()).toBe(0);
  await repo.host.resetUnclaimedLoadedFacets();
  expect(repo.calls.slice(-2)).toEqual(["open ordinary", "open ordinary"]);
});

test("a timed-out RepoFacet push open grants one owed catch-up recovery after guard restore", async () => {
  vi.useFakeTimers();
  try {
    const repo = setupRepo(false, "/repos/sample");
    await repo.host.startFacetsTheLastIncarnationRan();
    repo.hangOpen();
    const child = repo.host.handle("repo-v2");
    const first = expect(
      repo.host.callFacetAsPlatform(child, [["processEventBatch"]], undefined, push),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(2_001);
    await first;
    repo.hangOpen(false);
    await vi.advanceTimersByTimeAsync(900);
    await expect(repo.readRepo()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(
      await repo.host.callFacetAsPlatform(
        child,
        [["catchUpFromLog", { reportProgress: true }]],
        undefined,
        retry,
      ),
    ).toBe("prepared");
  } finally {
    vi.useRealTimers();
  }
});

const wakeRow = {
  target: ["itx", "builtins", "facets", ["get", "app"], "processEventBatch"],
  hostedFacet: { name: "app", ...published },
};

const sharedRootTree: FacetSpec = {
  ...published,
  cacheKey: "app:v1",
  shared: true,
  source: [...published.source, ["appTree", { app: "/repos/sample" }]],
};

const keyedTree = {
  ...published,
  cacheKey: "app:v1",
  source: [...published.source, ["appTree", { app: "/repos/sample", only: ["sample/app.ts"] }]],
} satisfies FacetSpec;

test("a failed published tree replacement never retries under the lock or loses a claim", async () => {
  const app = setup(false, "/users/test");
  app.scope();
  app.kv.set("facet:app", keyedTree);
  app.kv.delete("facet-ran:app");
  const due = Date.now() + 60_000;
  app.host.claim("app", due);
  app.producer(async () => {
    throw new Error("missing app");
  });
  await expect(app.read()).rejects.toThrow("missing app");
  expect(app.calls).toEqual(["produce"]);
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
  expect(app.host.deadlines()).toEqual([{ name: "app", at: due }]);
  app.producer(async () => {});
  expect(await Promise.all([app.read(), app.read()])).toEqual(["prepared", "prepared"]);
  expect(app.calls.filter((s) => s.startsWith("open"))).toEqual(["open prepared"]);
  expect(app.kv.get("facet:app:loader-id")).toBe("new");
});

test("a superseded tree cannot evict a live child and a pin still wins at the lock", async () => {
  let invalidate = false;
  let pin = false;
  const app = setup(false, "/users/test", () => {
    if (invalidate) app.publish();
    if (pin) app.host.pin("app", true);
  });
  app.scope();
  app.kv.set("facet:app", keyedTree);
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["open ordinary"]);
  const update = app.host.handle("app", { ...keyedTree, className: "Other" });
  invalidate = true;
  await expect(app.host.callFacetAsPlatform(update, [["read"]])).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(app.calls).toEqual(["open ordinary", "produce", "produce"]);
  invalidate = false;
  pin = true;
  expect(await app.read()).toBe("ordinary");
  pin = false;
  app.host.pin("app", false);
  expect(await app.read()).toBe("prepared");
  expect(app.calls.slice(-3)).toEqual(["produce", "produce", "open prepared"]);
  await app.host.resetUnclaimedLoadedFacets();
  expect(app.calls.at(-1)).toBe("open ordinary");
});

test("losing the publisher while queued cannot turn a prepared swap into a private restart", async () => {
  let revoke = false;
  const app = setup(false, "/users/test", () => {
    if (revoke) {
      app.scope(false);
      app.publish();
    }
  });
  app.scope();
  app.kv.set("facet:app", keyedTree);
  await app.host.startFacetsTheLastIncarnationRan();
  revoke = true;
  const update = app.host.handle("app", { ...keyedTree, className: "Other" });
  await expect(app.host.callFacetAsPlatform(update, [["read"]])).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(app.calls).toEqual(["open ordinary", "produce"]);
  expect(app.running.get("app")).toBe("ordinary");
});

test("a failed keyed swap checks the publisher again when restoring the real child", async () => {
  let stale = false;
  const app = setup(false, "/users/test", () => {
    if (stale) app.publish();
  });
  app.scope();
  app.kv.set("facet:app", keyedTree);
  app.kv.delete("facet-ran:app");
  vi.useFakeTimers();
  try {
    app.failOpen(true);
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.running.get("app")).toBe("guard");
    vi.advanceTimersByTime(10_001);
    app.failOpen(false);
    stale = true;
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.running.get("app")).toBe("guard");
    expect(app.kv.get("facet:app:loader-id")).toBe("old");
    stale = false;
    expect(await app.read()).toBe("prepared");
  } finally {
    vi.useRealTimers();
  }
});

test.each(["/", "/users/test"])("the root and private trees at %s keep ordinary replacement", async (path) => {
  const app = setup(false, path);
  if (path === "/") app.scope();
  app.kv.set("facet:app", keyedTree);
  app.kv.delete("facet-ran:app");
  expect(await app.read()).toBe("ordinary");
  expect(app.calls).toEqual(["open ordinary"]);
});

function rootWith(spec: FacetSpec = published, beforeLock?: (ctx: object) => void) {
  const app = setup(false, "/", beforeLock);
  app.kv.set("facet:app", spec);
  app.subscriptions.events = wakeRow;
  return app;
}

test.each([published, sharedRootTree])(
  "root birth protects storage then opens even without a caller",
  async (spec) => {
    const app = rootWith(spec);
    await app.host.startFacetsTheLastIncarnationRan();
    expect(app.calls).toEqual(["ping guard"]);
    expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
    expect(app.host.rootBirthGuardCount()).toBe(1);
    expect(app.kv.get("facet:app:loader-id")).toBe("old");
    await app.host.resumeRootBirth();
    expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);
    expect(app.kv.get("facet:app:loader-id")).toBe("new");
    expect(app.host.rootBirthGuardCount()).toBe(0);
    expect(app.metrics).toContainEqual([
      "facet.root_open_ms",
      [expect.any(Number), expect.any(Number), expect.any(Number), 1, 1, expect.any(Number), 0],
      "app",
    ]);
    expect(await app.read()).toBe("prepared");
    await app.host.resetUnclaimedLoadedFacets();
    expect(app.calls.at(-1)).toBe("open ordinary");
  },
);

test.each([
  { ...sharedRootTree, shared: false },
  {
    ...sharedRootTree,
    source: [...published.source, ["appTree", { app: "/repos/sample", commits: {} }]],
  },
  { ...sharedRootTree, source: [...published.source, ["other", { app: "/repos/sample" }]] },
  {
    ...sharedRootTree,
    source: [...published.source, ["appTree", { app: "/repos/sample" }], "extra"],
  },
  { ...sharedRootTree, source: [...published.source, ["appTree", {}]] },
  { ...published, mainModule: undefined },
  { ...published, cacheKey: "pinned" },
  { ...published, source: ["itx", "config"] },
])("custom or pinned source leaves the whole root batch eager", async (spec) => {
  const app = rootWith();
  app.kv.set("facet:second", spec);
  app.kv.set("facet-ran:second", true);
  await app.host.startFacetsTheLastIncarnationRan();
  await app.host.resumeRootBirth();
  expect(app.calls).toEqual(["open ordinary", "open ordinary"]);
});

test.each(["claim", "pin"])("a root %s leaves all loaded children eager", async (reason) => {
  const app = rootWith();
  app.kv.set("facet:other", sharedRootTree);
  app.kv.set("facet-ran:other", true);
  if (reason === "claim") app.host.claim("other", Date.now() + 5000);
  else app.host.pin("other", true);
  await app.host.startFacetsTheLastIncarnationRan();
  await app.host.resumeRootBirth();
  expect(app.calls).toEqual(["open ordinary", "open ordinary"]);
});

test.each([published, sharedRootTree])(
  "a publication change during preparation is rechecked under lock",
  async (spec) => {
    const app = rootWith(spec);
    await app.host.startFacetsTheLastIncarnationRan();
    let n = 0;
    app.producer(async () => {
      expect(app.locked()).toBe(false);
      if (++n === 1) {
        app.publish();
        app.state.itxExpressionRewriteRules = {};
        app.host.pin("app", true);
      }
    });
    await app.host.resumeRootBirth();
    expect(app.calls).toEqual(["ping guard", "produce", "produce", "open prepared"]);
    expect(app.host.hasPinnedFacet()).toBe(true);
    expect(await app.read()).toBe("prepared");
    expect(app.calls.filter((c) => c.startsWith("open"))).toHaveLength(1);
  },
);

test("an earlier root resume stops when a real caller has already opened the child", async () => {
  const app = rootWith();
  await app.host.startFacetsTheLastIncarnationRan();
  const first = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let n = 0;
  app.producer(async () => {
    if (++n === 1) {
      first.resolve();
      await gate.promise;
    }
  });
  const resuming = app.host.resumeRootBirth();
  await first.promise;
  app.publish();
  expect(await app.read()).toBe("prepared");
  app.publish();
  gate.resolve();
  await resuming;
  expect(app.calls).toEqual(["ping guard", "produce", "produce", "open prepared"]);
  expect(app.namedWorker).toHaveBeenCalledTimes(2);
});

test("root restart cannot resurrect a deleted facet", async () => {
  const app = rootWith();
  await app.host.startFacetsTheLastIncarnationRan();
  const pending = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  app.producer(async () => {
    pending.resolve();
    await gate.promise;
  });
  const resuming = app.host.resumeRootBirth();
  await pending.promise;
  expect(app.locked()).toBe(false);
  app.host.deleteEveryFacet();
  gate.resolve();
  await resuming;
  expect(app.calls).toEqual(["ping guard", "produce"]);
  expect(app.kv.has("facet:app:loader-id")).toBe(false);
});

test("an unavailable root producer does not prevent the other child from starting", async () => {
  vi.useFakeTimers();
  try {
    const app = rootWith();
    app.kv.set("facet:other", published);
    app.kv.set("facet-ran:other", true);
    await app.host.startFacetsTheLastIncarnationRan();
    const stalled = Promise.withResolvers<void>();
    let n = 0;
    app.producer(async () => {
      if (++n === 1) await stalled.promise;
    });
    const resuming = app.host.resumeRootBirth();
    await vi.advanceTimersByTimeAsync(50);
    expect(app.calls.filter((x) => x === "open prepared")).toHaveLength(1);
    expect(app.locked()).toBe(false);
    stalled.resolve();
    await vi.advanceTimersByTimeAsync(50);
    await resuming;
    expect(app.calls.filter((x) => x === "open prepared")).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

test("a hung root open reseats storage and cools down racing readers", async () => {
  vi.useFakeTimers();
  try {
    const app = rootWith();
    await app.host.startFacetsTheLastIncarnationRan();
    app.hangOpen();
    const resuming = app.host.resumeRootBirth();
    const reads = Promise.allSettled([app.read(), app.read()]);
    await vi.advanceTimersByTimeAsync(2_050);
    for (const result of await reads)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "UNAVAILABLE" } });
    expect(app.locked()).toBe(false);
    expect(app.calls.filter((x) => x === "open prepared")).toHaveLength(1);
    expect(app.calls.at(-1)).toBe("ping guard");
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.kv.get("facet:app:loader-id")).toBe("old");
    await vi.advanceTimersByTimeAsync(25_000);
    await resuming;
    expect(app.calls.filter((x) => x === "open prepared")).toHaveLength(2);
    expect(app.running.get("app")).toBe("guard");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("a transient source failure retries once without demand, a refusal does not", async () => {
  vi.useFakeTimers();
  try {
    for (const refused of [false, true]) {
      const app = rootWith();
      await app.host.startFacetsTheLastIncarnationRan();
      app.namedWorker.mockRejectedValueOnce(
        Object.assign(new Error("failed"), refused ? { code: "FORBIDDEN" } : { retryable: true }),
      );
      const resuming = app.host.resumeRootBirth();
      await vi.advanceTimersByTimeAsync(50);
      expect(app.running.get("app")).toBe("guard");
      await vi.advanceTimersByTimeAsync(12_000);
      await resuming;
      expect(app.namedWorker).toHaveBeenCalledTimes(refused ? 1 : 2);
      expect(app.running.get("app")).toBe(refused ? "guard" : "prepared");
      expect(app.kv.get("facet:app:loader-id")).toBe(refused ? "old" : "new");
    }
  } finally {
    vi.useRealTimers();
  }
});

test("a failed bind reopens storage before any write and preserves a late pin", async () => {
  vi.useFakeTimers();
  try {
    const app = rootWith();
    app.kv.set("facet:other", published);
    app.kv.set("facet-ran:other", true);
    await app.host.startFacetsTheLastIncarnationRan();
    app.failNextBind();
    const observations: string[][] = [];
    const write = app.kv.set.bind(app.kv);
    app.kv.set = (key: string, value: unknown) => {
      observations.push([...app.running.keys()].sort());
      return write(key, value);
    };
    const resuming = app.host.resumeRootBirth();
    app.host.pin("app", true);
    await vi.advanceTimersByTimeAsync(50);
    expect(app.running.get("app")).toBe("guard");
    expect(app.running.get("other")).toBe("prepared");
    expect(app.host.hasPinnedFacet()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_050);
    await resuming;
    expect(app.running.get("app")).toBe("prepared");
    expect(app.host.hasPinnedFacet()).toBe(true);
    expect(app.kv.get("facet:app:loader-id")).toBe("new");
    expect(observations.length).toBeGreaterThan(0);
    for (const open of observations) expect(open).toEqual(["app", "other"]);
  } finally {
    vi.useRealTimers();
  }
});

test("a background retry cannot touch a child deleted during cooldown", async () => {
  vi.useFakeTimers();
  try {
    const app = rootWith();
    await app.host.startFacetsTheLastIncarnationRan();
    app.failOpen(true);
    const resuming = app.host.resumeRootBirth();
    await vi.advanceTimersByTimeAsync(50);
    app.host.deleteEveryFacet();
    app.failOpen(false);
    await vi.advanceTimersByTimeAsync(10_050);
    await resuming;
    expect(app.running.size).toBe(0);
    expect(app.calls.filter((x) => x === "open prepared")).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("only a guarded wake delivery predicts the published root without loading code", async () => {
  const app = setup();
  app.kv.set("facet:app", published);
  app.subscriptions.events = wakeRow;
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(true);
  app.state.paused = { reason: "test" };
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
  app.state.paused = null;
  delete app.subscriptions.events;
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
  app.subscriptions.other = { ...wakeRow, consumes: ["unrelated"] };
  for (const consumes of [["events.iterate.com/itx/woken"], ["*"]]) {
    app.subscriptions.events = { ...wakeRow, consumes };
    expect(app.host.hasGuardedRootWakeProcessor()).toBe(true);
  }
  expect(app.namedWorker).not.toHaveBeenCalled();
  expect(app.calls).toEqual(["ping guard"]);
  await app.read();
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
});

test.each([
  { consumes: [] },
  { consumes: ["events.iterate.com/test/push"] },
  { halted: { afterOffset: 1, attempts: 2 } },
  { hostedFacet: undefined },
  { hostedFacet: { ...wakeRow.hostedFacet, name: "unrelated" } },
  { hostedFacet: { ...wakeRow.hostedFacet, cacheKey: "pinned" } },
  { hostedFacet: { ...wakeRow.hostedFacet, source: ["itx", "other"] } },
  { target: ["itx", "builtins", "facets", ["get", "other"], "processEventBatch"] },
  { target: ["itx", "builtins", "facets", ["get", "app"], "deliverEvent"] },
])("skip a row that does not deliver this wake to this guard (%#)", async (overrides) => {
  const app = setup();
  app.kv.set("facet:app", published);
  app.subscriptions.events = { ...wakeRow, ...overrides };
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
});

test("a pinned startup memo cannot predict even for a published row", async () => {
  const app = setup();
  app.kv.set("facet:app", { ...published, cacheKey: "pinned" });
  app.subscriptions.events = wakeRow;
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["ping guard"]);
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
});

test("an unclaimed published agent resolves the current name on demand after birth and quiet", async () => {
  const app = setup();
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["ping guard"]);
  expect(app.namedWorker).not.toHaveBeenCalled();
  expect(app.metrics).toEqual([["facet.published_guard_ms", [expect.any(Number), 1], "app"]]);
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);

  app.host.pin("app", true);
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual([]);
  app.host.pin("app", false);
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual(["app"]);
  expect(app.metrics.at(-2)).toEqual(["facet.published_guard_ms", [expect.any(Number), 0], "app"]);
  expect(app.metrics.at(-1)).toEqual([
    "facet.quiet_ms", [expect.any(Number), 1, 0, 0, 1, 0, expect.any(Number), 0],
  ]);
  expect(app.namedWorker).toHaveBeenCalledTimes(1);
  app.namedWorker.mockRejectedValueOnce(new Error("revoked"));
  await expect(app.read()).rejects.toThrow("revoked");
  expect(app.calls.at(-1)).toBe("ping guard");
  expect(await app.read()).toBe("prepared");
  expect(app.calls.slice(-3)).toEqual(["ping guard", "produce", "open prepared"]);
});

test("a publication while waiting for the lock discards prepared code before opening", async () => {
  let change = false;
  const app = setup(false, "/agents/test", () => {
    if (change) app.publish();
    change = false;
  });
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  change = true;
  expect(await app.read()).toBe("prepared");
  expect(app.namedWorker).toHaveBeenCalledTimes(2);
  expect(app.calls).toEqual(["ping guard", "produce", "produce", "open prepared"]);
});

test("a revoked name during preparation leaves storage guarded and propagates the refusal", async () => {
  const app = setup();
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  app.producer(async () => {
    app.publish();
    app.namedWorker.mockRejectedValueOnce(new Error("revoked"));
  });
  await expect(app.read()).rejects.toThrow("revoked");
  expect(app.calls).toEqual(["ping guard", "produce"]);
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
  app.producer(async () => {});
  expect(await app.read()).toBe("prepared");
});

test("continuous publication changes cannot start an unbounded resolve loop", async () => {
  const app = setup();
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  app.producer(async () => { app.publish(); });
  await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(app.calls).toEqual(["ping guard", "produce", "produce"]);
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
});

test.each([
  { path: "/", spec: published, claimed: true },
  { path: "/apps/test", spec: published, claimed: false },
  { path: "/agents/test", spec: published, claimed: true },
  { path: "/agents/test", spec: { ...published, mainModule: undefined }, claimed: false },
  { path: "/agents/test", spec: { ...published, source: ["itx", "config"] }, claimed: false },
  { path: "/agents/test", spec: { ...published, source: [...published.source, "other"] }, claimed: false },
])("other named workers start normally at $path, claimed=$claimed, $spec", async ({ path, spec, claimed }) => {
  const app = setup(claimed, path);
  app.kv.set("facet:app", spec);
  app.subscriptions.events = wakeRow;
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.host.hasGuardedRootWakeProcessor()).toBe(false);
  expect(app.namedWorker).toHaveBeenCalledOnce();
  expect(app.calls).toEqual(["open ordinary"]);
});

test("failed production leaves the guard and the previous identity for a retry", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  app.producer(async () => {
    throw new Error("unavailable");
  });
  await expect(app.read()).rejects.toThrow("unavailable");
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
  app.producer(async () => {});
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "produce", "open prepared"]);
});

test("claimed facets still open at birth", async () => {
  const app = setup(true);
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["open ordinary"]);
});

test("concurrent first reads replace the guard only once", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  const reads = await Promise.all([app.read(), app.read()]);
  expect(reads).toEqual(["prepared", "prepared"]);
  expect(app.calls.filter((call) => call.startsWith("open"))).toEqual(["open prepared"]);
});

test("a new spec during preparation prevents installing obsolete code", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  const gate = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  app.producer(async () => {
    pending.resolve();
    await gate.promise;
  });
  const first = app.read();
  await pending.promise;
  app.producer(async () => {});
  const other = app.host.handle("app", {
    source: ["itx", ["other"]],
    cacheKey: "v2",
    className: "Other",
  });
  await app.host.callFacetAsPlatform(other, [["read"]]);
  gate.resolve();
  await expect(first).rejects.toThrow("reconfigured");
  expect(app.calls.filter((call) => call.startsWith("open"))).toEqual(["open prepared"]);
});

test("an open failure re-seats the guard before unlocking and never delivers to it", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  app.failOpen(true);
  await expect(app.read()).rejects.toThrow("failed to activate");
  expect(app.calls.at(-1)).toBe("ping guard");
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
  app.failOpen(false);
  await expect(app.read()).rejects.toMatchObject({
    code: "UNAVAILABLE",
    data: { retryAfterMs: 10_000 },
  });
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared", "ping guard"]);
  vi.useFakeTimers();
  try {
    vi.advanceTimersByTime(10_001);
    expect(await app.read()).toBe("prepared");
  } finally {
    vi.useRealTimers();
  }
});

test("the root keeps its normal startup path", async () => {
  const app = setup(false, "/");
  await app.host.startFacetsTheLastIncarnationRan();
  expect(app.calls).toEqual(["open ordinary"]);
});

test("a hung open is bounded, leaves storage guarded and cools down all callers", async () => {
  const app = setup(false, "/agents/test", () => {
    if (vi.isFakeTimers()) vi.advanceTimersByTime(325);
  });
  await app.host.startFacetsTheLastIncarnationRan();
  app.hangOpen();
  vi.useFakeTimers();
  try {
    const start = Date.now();
    const reads = Promise.allSettled([app.read(), app.read()]);
    await vi.advanceTimersByTimeAsync(2_326);
    for (const result of await reads)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "UNAVAILABLE" } });
    expect(app.locked()).toBe(false);
    expect(app.metrics).toEqual([
      ["facet.activation_ms", [0, 2_325, 0, start, 325, 2_000, 0, 1, 1, 0, 0], "app"],
    ]);
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.calls.filter((entry) => entry.startsWith("open"))).toHaveLength(1);
    expect(app.calls.at(-1)).toBe("ping guard");
    expect(app.kv.get("facet-ran:app")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test.each(["pin", "claim"])("quiet respects a new %s when the input gate opens", async (reason) => {
  let quiet = false;
  const app = setup(false, "/agents/test", () => {
    if (!quiet) return;
    if (reason === "pin") app.host.pin("app", true);
    else app.host.claim("app", Date.now() + 5000);
  });
  await app.host.startFacetsTheLastIncarnationRan();
  await app.read();
  quiet = true;
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual([]);
  expect(app.running.get("app")).toBe("prepared");
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);
  expect(app.host.hasPinnedFacet()).toBe(reason === "pin");
  expect(app.metrics.at(-1)).toEqual([
    "facet.quiet_ms", [expect.any(Number), 1, 0, 1, 0, Number(reason === "pin"), expect.any(Number), 0],
  ]);
});

test("quiet keeps storage-only guards and avoids opening a new input gate", async () => {
  let locks = 0;
  const app = setup(false, "/agents/test", () => locks++);
  await app.host.startFacetsTheLastIncarnationRan();
  const before = locks;
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual([]);
  expect(locks).toBe(before);
  expect(app.metrics.at(-1)).toEqual([
    "facet.quiet_ms", [expect.any(Number), 1, 1, 0, 0, 0, expect.any(Number), 0],
  ]);
  expect(app.calls).toEqual(["ping guard"]);
  expect(await app.read()).toBe("prepared");
});

test("quiet leaves a restored storage guard's refusal and cooldown intact", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  app.failOpen(true);
  await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  app.failOpen(false);
  await app.host.resetUnclaimedLoadedFacets();
  await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(app.calls.filter((entry) => entry === "ping guard")).toHaveLength(2);
});

test("quiet retries a guard that never confirmed storage readiness", async () => {
  const app = setup();
  app.failGuard();
  await app.host.startFacetsTheLastIncarnationRan();
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual(["app"]);
  expect(app.calls).toEqual(["ping guard", "ping guard"]);
});

test("only named live peers of the pinned publication skip a quiet restart", async () => {
  const app = setup();
  for (const [name, spec] of Object.entries({
    line: published,
    app: { ...published, className: "Sibling" },
    unlisted: published,
    idle: published,
    other: { ...published, mainModule: "other.ts" },
    keyed: { ...published, cacheKey: "private" },
  })) {
    app.kv.set("facet:" + name, spec);
    app.kv.set("facet-ran:" + name, true);
  }
  await app.host.startFacetsTheLastIncarnationRan();
  for (const name of ["line", "app", "other", "unlisted", "keyed"])
    await app.host.callFacetAsPlatform(name, [["read"]]);
  const keep = ["app", "other", "idle", "keyed", "missing"];
  app.host.pin("line", true, keep);
  keep.push("unlisted");
  expect(app.host.pin("line", true, ["unlisted"])).toBe(false);
  expect(app.host.runningModuleTag("line")).toBe(-1);
  expect((await app.host.resetUnclaimedLoadedFacets()).sort()).toEqual(["keyed", "other", "unlisted"]);
  expect(app.running.get("idle")).toBe("guard");
  expect(app.running.has("missing")).toBe(false);
  expect(app.running.get("app")).toBe("prepared");
  expect(app.running.get("line")).toBe("prepared");
  app.host.pin("line", false);
  expect((await app.host.resetUnclaimedLoadedFacets()).sort()).toEqual(["app", "line"]);
});

test("an independent peer pin survives release of the holder", async () => {
  const app = setup();
  app.kv.set("facet:app", published);
  app.kv.set("facet:line", published);
  app.kv.set("facet-ran:line", true);
  await app.host.startFacetsTheLastIncarnationRan();
  await app.read();
  await app.host.callFacetAsPlatform("line", [["read"]]);
  app.host.pin("line", true, ["app"]);
  app.host.pin("app", true);
  app.host.pin("line", false);
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual(["line"]);
  expect(app.running.get("app")).toBe("prepared");
});

test("a pin requested during an agent's first open belongs to the real child", async () => {
  const app = setup();
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  app.producer(async () => { app.host.pin("app", true); });
  expect(await app.read()).toBe("prepared");
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual([]);
  expect(app.host.hasPinnedFacet()).toBe(true);
});

test("a pinned live facet is left running on quiet", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  await app.read();
  app.host.pin("app", true);
  expect(await app.host.resetUnclaimedLoadedFacets()).toEqual([]);
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared"]);
});

test("a recorded identity without a ran marker never retries a rejected source under the lock", async () => {
  const app = setup();
  app.kv.delete("facet-ran:app");
  await app.host.startFacetsTheLastIncarnationRan();
  app.producer(async () => {
    throw new Error("missing import");
  });
  await expect(app.read()).rejects.toThrow("missing import");
  expect(app.kv.get("facet:app:loader-id")).toBe("old");
  expect(app.calls).toEqual(["produce"]);
  expect(app.metrics).toEqual([
    ["facet.activation_ms", [expect.any(Number), -1, 0, expect.any(Number), -1, -1, -1, 0, 0, 1, 0], "app"],
  ]);
  app.producer(async () => {});
  expect(await app.read()).toBe("prepared");
  expect(app.kv.get("facet:app:loader-id")).toBe("new");
});

test("a pin racing replacement preserves the session and the next swap revives its subscription", async () => {
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  await app.read();
  app.subscriptions.events = {
    target: ["itx", "builtins", "facets", ["get", "app"], "processEventBatch"],
  };
  const later = Date.now() + 60_000;
  app.host.claim("app", later);
  app.producer(async () => {
    app.host.pin("app", true);
  });
  const next = app.host.handle("app", {
    source: ["itx", ["produce"]],
    cacheKey: "v2",
    className: "Other",
  });
  expect(await app.host.callFacetAsPlatform(next, [["read"]])).toBe("prepared");
  expect(app.host.deadlines()).toEqual([{ name: "app", at: later }]);
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared", "produce"]);
  app.host.pin("app", false);
  app.producer(async () => {});
  expect(await app.read()).toBe("prepared");
  expect(app.host.deadlines()[0]?.at).toBeLessThanOrEqual(Date.now());
  expect(app.calls.slice(-2)).toEqual(["produce", "open prepared"]);
});

test("a failed replacement retains the pending processor wake across the retry", async () => {
  const app = setup();
  app.kv.delete("facet-ran:app");
  await app.host.startFacetsTheLastIncarnationRan();
  app.subscriptions.events = {
    target: ["itx", "builtins", "facets", ["get", "app"], "processEventBatch"],
  };
  vi.useFakeTimers();
  try {
    app.failOpen(true);
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.host.deadlines()).toEqual([{ name: "app", at: Date.now() + 10_000 }]);
    expect(app.kv.get("facet:app:loader-id")).toBe("old");
    expect(app.calls.at(-1)).toBe("ping guard");
    vi.advanceTimersByTime(10_001);
    app.failOpen(false);
    expect(await app.read()).toBe("prepared");
    expect(app.host.deadlines()).toEqual([{ name: "app", at: Date.now() }]);
  } finally {
    vi.useRealTimers();
  }
});

test("a superseded publication never stops the running child while preparing its source", async () => {
  let changed = false;
  const app = setup(false, "/repos", () => {
    if (changed) app.publish();
  });
  await app.host.startFacetsTheLastIncarnationRan();
  const update = app.host.handle("app", { ...published, className: "Other" });
  changed = true;
  await expect(app.host.callFacetAsPlatform(update, [["read"]])).rejects.toMatchObject({
    code: "UNAVAILABLE",
  });
  expect(app.calls).toEqual(["open ordinary", "produce", "produce"]);
  changed = false;
  expect(await app.read()).toBe("prepared");
  expect(app.calls.slice(-2)).toEqual(["produce", "open prepared"]);
});

test("a pin at the lock preserves the current live export until unpin", async () => {
  let pin = false;
  const app = setup(false, "/repos", () => {
    if (pin) app.host.pin("app", true);
  });
  await app.host.startFacetsTheLastIncarnationRan();
  const update = app.host.handle("app", { ...published, className: "Other" });
  pin = true;
  expect(await app.host.callFacetAsPlatform(update, [["read"]])).toBe("ordinary");
  expect(app.calls).toEqual(["open ordinary", "produce"]);
  pin = false;
  app.host.pin("app", false);
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["open ordinary", "produce", "produce", "open prepared"]);
});

test("failed preparation leaves a published call available to its pinned session", async () => {
  const app = setup(false, "/agents/test");
  app.kv.set("facet:app", published);
  await app.host.startFacetsTheLastIncarnationRan();
  expect(await app.read()).toBe("prepared");
  const next = app.host.handle("app", { ...published, className: "Other" });
  app.producer(async () => { throw new Error("missing import"); });
  await expect(app.host.callFacetAsPlatform(next, [["read"]])).rejects.toThrow("missing import");
  app.host.pin("app", true);
  expect(await app.read()).toBe("prepared");
  expect(app.calls).toEqual(["ping guard", "produce", "open prepared", "produce"]);
  app.host.pin("app", false);
  app.producer(async () => {});
  expect(await app.read()).toBe("prepared");
  expect(app.calls.slice(-2)).toEqual(["produce", "open prepared"]);
});

const push = { name: "listener", configuredAtOffset: 3, after: 9 };
const retry = { ...push, stillOwed: () => true };

async function timedOutOpen(failGuard = false, ordinary = false, inRoom = false) {
  const app = inRoom ? setup(false, "/projects/sample") : setup();
  if (inRoom) app.subscriptions.agent = installedAgent;
  await app.host.startFacetsTheLastIncarnationRan();
  app.hangOpen();
  if (failGuard) app.failGuard();
  const child = app.host.handle("app");
  const firstOpen = ordinary
    ? app.read()
    : app.host.callFacetAsPlatform(child, [["processEventBatch"]], undefined, push);
  const initial = expect(firstOpen).rejects.toMatchObject({ code: "UNAVAILABLE" });
  await vi.advanceTimersByTimeAsync(2_001);
  await initial;
  app.hangOpen(false);
  const catchUp = (first = true) =>
    app.host.callFacetAsPlatform(child, [["catchUpFromLog", { reportProgress: true }]], undefined, first ? retry : undefined);
  return { app, child, catchUp };
}

test("only the first owed alarm may reopen after a watchdog and confirmed guard restore", async () => {
  vi.useFakeTimers();
  try {
    const { app, child, catchUp } = await timedOutOpen();
    await vi.advanceTimersByTimeAsync(900);
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(catchUp(false)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      app.host.callFacetAsPlatform(child, [["read"]], undefined, retry),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.calls.at(-1)).toBe("ping guard");
    expect(await catchUp()).toBe("prepared");
    expect(app.calls.slice(-3)).toEqual(["produce", "open prepared", "catch up prepared"]);
    expect(app.kv.get("facet:app:loader-id")).toBe("new");
    expect(await app.read()).toBe("prepared");
    expect(app.metrics).toEqual([
      ["facet.activation_ms", [0, 2_000, 0, expect.any(Number), 0, 2_000, 0, 1, 1, 0, 0], "app"],
      ["facet.activation_ms", [0, 0, 1, expect.any(Number), 0, 0, -1, 0, 0, 0, 1], "app"],
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test.each([false, true])("one alarm owns recovery during preparation, hosted in a room = %s", async (inRoom) => {
  vi.useFakeTimers();
  try {
    const { app, catchUp } = await timedOutOpen(false, false, inRoom);
    const started = Promise.withResolvers<void>();
    const wait = Promise.withResolvers<void>();
    app.producer(async () => {
      started.resolve();
      await wait.promise;
    });
    const first = catchUp();
    await Promise.race([first.then(() => { throw new Error("no preparation"); }), started.promise]);
    expect(app.locked()).toBe(false);
    await expect(catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    wait.resolve();
    expect(await first).toBe("prepared");
    expect(app.calls.filter((x) => x.startsWith("catch up"))).toEqual(["catch up prepared"]);
  } finally {
    vi.useRealTimers();
  }
});

test("an unconfirmed restore or an explicit open failure never waives the cooldown", async () => {
  vi.useFakeTimers();
  try {
    const failed = await timedOutOpen(true);
    await expect(failed.catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const app = setup();
    await app.host.startFacetsTheLastIncarnationRan();
    app.failOpen(true);
    await expect(
      app.host.callFacetAsPlatform(app.host.handle("app"), [["processEventBatch"]], undefined, push),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    app.failOpen(false);
    await expect(
      app.host.callFacetAsPlatform(app.host.handle("app"), [["catchUpFromLog"]], undefined, retry),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    for (const sample of [failed.app, app]) {
      expect(sample.calls).toEqual(["ping guard", "produce", "open prepared", "ping guard"]);
    }
  } finally {
    vi.useRealTimers();
  }
});

test("a second timeout consumes the opportunity and keeps the full new deadline", async () => {
  vi.useFakeTimers();
  try {
    const { app, catchUp } = await timedOutOpen();
    app.hangOpen();
    const next = expect(catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await vi.advanceTimersByTimeAsync(2_001);
    await next;
    app.hangOpen(false);
    await vi.advanceTimersByTimeAsync(9_995);
    await expect(catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.calls.filter((x) => x === "open prepared")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10);
    expect(await catchUp(false)).toBe("prepared");
    expect(app.calls.filter((x) => x.startsWith("catch up"))).toEqual(["catch up prepared"]);
  } finally {
    vi.useRealTimers();
  }
});

test("a read cannot grant a push retry and a different cursor cannot spend it", async () => {
  vi.useFakeTimers();
  try {
    const ordinary = await timedOutOpen(false, true);
    await expect(ordinary.catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const { app, child, catchUp } = await timedOutOpen();
    for (const change of [
      { name: "other" },
      { after: 10 },
      { configuredAtOffset: 4 },
      { stillOwed: () => false },
    ]) {
      await expect(
        app.host.callFacetAsPlatform(child, [["catchUpFromLog"]], undefined, { ...retry, ...change }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    expect(app.calls.at(-1)).toBe("ping guard");
    expect(await catchUp()).toBe("prepared");
  } finally {
    vi.useRealTimers();
  }
});

test("retiring a cursor during preparation leaves the guard and its deadline intact", async () => {
  vi.useFakeTimers();
  try {
    const { app, child, catchUp } = await timedOutOpen();
    let current = true;
    app.producer(async () => {
      current = false;
    });
    await expect(
      app.host.callFacetAsPlatform(child, [["catchUpFromLog"]], undefined, {
        ...retry,
        stillOwed: () => current,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(current).toBe(false);
    expect(app.calls.at(-1)).toBe("produce");
    await expect(catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.running.get("app")).toBe("guard");
    expect(app.kv.get("facet:app:loader-id")).toBe("old");
  } finally {
    vi.useRealTimers();
  }
});

test("a new pin or abort during early preparation cannot be displaced by a retry", async () => {
  vi.useFakeTimers();
  try {
    for (const action of ["pin", "abort"]) {
      const { app, catchUp } = await timedOutOpen();
      app.producer(async () => {
        if (action === "pin") app.host.pin("app", true);
        else await app.host.abort("app", "new owner");
      });
      await expect(catchUp()).rejects.toMatchObject({ code: "UNAVAILABLE" });
      // An explicit abort starts the replacement itself. The old
      // preparation must neither bind again nor invoke that replacement.
      expect(app.calls.filter((call) => call.startsWith("open"))).toEqual(
        action === "pin" ? ["open prepared"] : ["open prepared", "open ordinary"],
      );
      expect(app.calls.filter((call) => call.startsWith("catch up"))).toHaveLength(0);
      if (action === "pin") expect(app.running.get("app")).toBe("guard");
    }
  } finally {
    vi.useRealTimers();
  }
});
