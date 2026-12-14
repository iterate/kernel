import { expect, test, vi } from "vitest";
import { defineItxHost } from "../host.ts";
import { FacetHost } from "./facet-host.ts";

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
        },
        load: () => ({ getDurableObjectClass: () => (ready ? "prepared" : "ordinary") }) as never,
        retire: () => {},
      };
    },
  },
});

function setup(claimed = false, path = "/agents/test") {
  const kv = new Map<string, unknown>([
    ["facet:app", { source: ["itx", ["produce"]], cacheKey: "v1", className: "App" }],
    ["facet:app:loader-id", "old"],
    ["facet-ran:app", true],
  ]);
  if (claimed) kv.set("facet-claim:app", { at: Date.now() });
  const calls: string[] = [];
  let failOpen = false;
  let hangOpen = false;
  let running: string | undefined;
  let locked = false;
  let produce = async () => {};
  const host = new FacetHost({
    ctx: {
      facets: {
        get: (_: string, start: () => { class: string }) => {
          running ??= start().class;
          const target = running;
          return {
            ping: async () => calls.push("ping " + target),
            open: async () => {
              calls.push("open " + target);
              if (hangOpen) await new Promise(() => {});
              if (failOpen) throw new Error("open failed");
            },
            read: () => target,
          };
        },
        abort: () => {
          running = undefined;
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
      blockConcurrencyWhile: async (work: () => Promise<unknown>) => {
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
    keyScopeOf: async () => undefined,
    invoke: async () => {
      calls.push(locked ? "blocked" : "produce");
      await produce();
    },
    stream: { coreReducedState: { subscriptions: {}, pushes: {} } },
    loadedFacetMaterialized: () => {},
    metrics: () => {},
    cause: () => undefined,
    caller: () => ({ path }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);
  return {
    host,
    calls,
    kv,
    locked: () => locked,
    hangOpen: () => {
      hangOpen = true;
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
  const app = setup();
  await app.host.startFacetsTheLastIncarnationRan();
  app.hangOpen();
  vi.useFakeTimers();
  try {
    const reads = Promise.allSettled([app.read(), app.read()]);
    await vi.advanceTimersByTimeAsync(2_001);
    for (const result of await reads)
      expect(result).toMatchObject({ status: "rejected", reason: { code: "UNAVAILABLE" } });
    expect(app.locked()).toBe(false);
    await expect(app.read()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(app.calls.filter((entry) => entry.startsWith("open"))).toHaveLength(1);
    expect(app.calls.at(-1)).toBe("ping guard");
    expect(app.kv.get("facet-ran:app")).toBe(true);
  } finally {
    vi.useRealTimers();
  }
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
