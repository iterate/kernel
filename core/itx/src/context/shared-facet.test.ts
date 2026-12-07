import { expect, test, vi } from "vitest";
import type { FacetSpec } from "iterate/api";
import type { PrepareConfinedWorkerOptions } from "./worker-loader.ts";
import { defineItxHost } from "../host.ts";
import { CoreContract } from "../stream/core-processor.ts";
import { FacetHost } from "./facet-host.ts";
import { Residency } from "./residency.ts";

const preparedCalls: PrepareConfinedWorkerOptions[] = [];
const mintedClassNames: string[] = [];
const mintedProps: unknown[] = [];

defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async (opts) => {
      preparedCalls.push(opts);
      const loaderId = JSON.stringify([opts.moduleIdentity, opts.mainModule]);
      return {
        loaderId,
        load: () =>
          ({
            getDurableObjectClass: (className: string, options?: { props?: unknown }) => {
              mintedClassNames.push(className);
              mintedProps.push(options?.props);
              return class FakeFacet {};
            },
          }) as never,
        retire: () => {},
      };
    },
  },
});

function makeHost(path: string, vouched: boolean) {
  const kv = new Map<string, unknown>();
  const configStub = { kind: "config-root-itx" } as unknown as Fetcher;
  const localStub = { kind: `local-itx:${path}` } as unknown as Fetcher;
  const openCalls: unknown[][] = [];
  const facets = new Map<string, unknown>();
  const host = new FacetHost({
    ctx: {
      facets: {
        get: (name: string, init: () => { class: unknown }) => {
          if (!facets.has(name)) {
            init();
            facets.set(name, {
              open: vi.fn(async (...args: unknown[]) => {
                openCalls.push(args);
              }),
              processEventBatch: vi.fn(async () => undefined),
              callWithCause: vi.fn(async () => undefined),
            });
          }
          return facets.get(name) as Fetcher;
        },
        abort: vi.fn(),
      } as never,
      storage: {
        kv: {
          get: (k: string) => kv.get(k),
          put: (k: string, v: unknown) => void kv.set(k, v),
          delete: (k: string) => kv.delete(k),
          list: () => kv,
        },
      } as never,
      exports: {} as never,
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => await fn(),
    },
    deployId: "deploy-1",
    iterateContextName: `ctx:${path}`,
    path,
    itxEntrypoint: (config) => (config ? configStub : localStub),
    invoke: async () => ({}),
    keyScopeOf: async () => undefined,
    namedWorker: async () => ({
      vouched,
      spec: {
        source: ["itx", "config", ["modules", { commitOid: "abc" }]],
        cacheKey: "abc",
        manifest: {
          generation: 1,
          modules: {
            "config/process-event.ts": { identity: "mod-hash-1", classes: ["ProcessEventFacet"] },
          },
        },
      },
      invoke: async () => ({}),
    }),
    resolveItxExpression: () => [],
    stream: { coreReducedState: CoreContract.initialState() } as never,
    reconcileAlarm: () => {},
    loadedFacetMaterialized: () => {},
    deliveriesQueuedFor: async () => [],
    cause: () => undefined,
    caller: () => ({ principal: null }),
    causeOfCall: () => undefined,
  });
  return { host, configStub, localStub, openCalls };
}

test("vouched shared facet mounts Stateful with plain props and opens with local itx + root config stub", async () => {
  preparedCalls.length = 0;
  mintedClassNames.length = 0;
  mintedProps.length = 0;
  const a = makeHost("/agents/one", true);
  const b = makeHost("/agents/two", true);
  const spec: FacetSpec = {
    source: ["itx", ["cd", "/"], "config"],
    mainModule: "config/process-event.ts",
    className: "ProcessEventFacet",
    shared: true,
  };
  await a.host.callFacetAsPlatform(a.host.handle("config", spec), [
    ["processEventBatch", [], { fromOffset: 1, throughOffset: 1 }],
  ]);
  await b.host.callFacetAsPlatform(b.host.handle("config", spec), [
    ["processEventBatch", [], { fromOffset: 1, throughOffset: 1 }],
  ]);

  expect(preparedCalls).toHaveLength(2);
  expect(mintedClassNames).toEqual(["Stateful", "Stateful"]);
  expect(mintedProps[0]).toMatchObject({
    path: "/agents/one",
    export: "ProcessEventFacet",
    shared: true,
    name: "config",
  });
  expect(mintedProps[1]).toMatchObject({
    path: "/agents/two",
    export: "ProcessEventFacet",
    shared: true,
    name: "config",
  });
  expect(a.openCalls).toEqual([[a.localStub, a.configStub]]);
  expect(b.openCalls).toEqual([[b.localStub, b.configStub]]);
});

test("unvouched facet never receives root config stub even if shared: true is set", async () => {
  preparedCalls.length = 0;
  mintedClassNames.length = 0;
  mintedProps.length = 0;
  const a = makeHost("/agents/untrusted", false);
  const spec: FacetSpec = {
    source: ["itx", ["cd", "/"], "untrusted"],
    mainModule: "config/process-event.ts",
    className: "ProcessEventFacet",
    shared: true,
  };
  await a.host.callFacetAsPlatform(a.host.handle("custom", spec), [
    ["processEventBatch", [], { fromOffset: 1, throughOffset: 1 }],
  ]);

  expect(preparedCalls).toHaveLength(1);
  expect(mintedClassNames).toEqual(["Stateful"]);
  expect(mintedProps[0]).not.toHaveProperty("shared");
  expect(a.openCalls).toEqual([[a.localStub]]);
});

test("pinned facet is skipped by unclaimed sweep and keeps Residency.busy() until unpinned", async () => {
  const kv = new Map<string, unknown>([["facet-ran:capnweb", true]]);
  const abort = vi.fn();
  const host = new FacetHost({
    ctx: {
      facets: { get: vi.fn(), abort } as never,
      storage: {
        kv: {
          get: (k: string) => kv.get(k),
          put: (k: string, v: unknown) => void kv.set(k, v),
          delete: (k: string) => kv.delete(k),
          list: ({ prefix }: { prefix?: string } = {}) =>
            [...kv.entries()].filter(([k]) => !prefix || k.startsWith(prefix)),
        },
      } as never,
      exports: {} as never,
      blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => await fn(),
    },
    deployId: "deploy-1",
    iterateContextName: "ctx:/",
    path: "/",
    itxEntrypoint: () => ({}) as Fetcher,
    invoke: async () => ({}),
    keyScopeOf: async () => undefined,
    namedWorker: async () => {
      throw new Error("unused");
    },
    resolveItxExpression: () => [],
    stream: { coreReducedState: CoreContract.initialState() } as never,
    reconcileAlarm: () => {},
    loadedFacetMaterialized: () => {},
    deliveriesQueuedFor: async () => [],
    cause: () => undefined,
    caller: () => ({ principal: null }),
    causeOfCall: () => undefined,
  });
  const residency = new Residency({
    name: "ctx:/",
    facetHost: host,
    rpcStubs: { hasBorrowedRpcStubs: () => false, returnBorrowedRpcStubs: () => {} },
    connections: {
      holdsOpenSocket: () => false,
      keepsOpenSocket: () => false,
      release: () => {},
    },
    scriptRunsInFlight: () => 0,
    reconcileAlarm: () => {},
    inboundCallsHeldChanged: () => {},
  });

  expect(residency.busy()).toBe(false);
  host.pin("capnweb", true);
  expect(residency.busy()).toBe(true);
  expect(await host.resetUnclaimedLoadedFacets()).toEqual([]);
  expect(abort).not.toHaveBeenCalled();

  host.pin("capnweb", false);
  expect(residency.busy()).toBe(false);
  expect(await host.resetUnclaimedLoadedFacets()).toEqual(["capnweb"]);
  expect(abort).toHaveBeenCalledWith("capnweb", expect.any(String));
});
