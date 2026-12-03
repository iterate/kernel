import { expect, test, vi } from "vitest";
import type { FacetSpec } from "iterate/api";
import type { PrepareConfinedWorkerOptions } from "./worker-loader.ts";
import { defineItxHost } from "../host.ts";
import { CoreContract } from "../stream/core-processor.ts";
import { FacetHost } from "./facet-host.ts";

const preparedCalls: PrepareConfinedWorkerOptions[] = [];
const mintedProps: unknown[] = [];

defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async (opts) => {
      preparedCalls.push(opts);
      const loaderId = JSON.stringify([opts.kind, opts.owner, opts.moduleIdentity, opts.mainModule]);
      return {
        loaderId,
        load: () =>
          ({
            getDurableObjectClass: (_className: string, options?: { props?: unknown }) => {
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
  const facets = new Map<string, unknown>();
  const host = new FacetHost({
    ctx: {
      facets: {
        get: (name: string, init: () => { class: unknown }) => {
          if (!facets.has(name)) {
            init();
            facets.set(name, {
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
  return { host, configStub, localStub };
}

test("shared: true on a vouched config facet shares one mind-scoped owner and config itxEntrypoint across contexts", async () => {
  preparedCalls.length = 0;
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
  expect(preparedCalls[0]!.owner).toEqual(["/", "ProcessEventFacet"]);
  expect(preparedCalls[1]!.owner).toEqual(["/", "ProcessEventFacet"]);
  expect(preparedCalls[0]!.itxEntrypoint).toBe(a.configStub);
  expect(preparedCalls[1]!.itxEntrypoint).toBe(b.configStub);
  expect(mintedProps[0]).toMatchObject({ path: "/agents/one", shared: true, name: "config" });
  expect(mintedProps[1]).toMatchObject({ path: "/agents/two", shared: true, name: "config" });
});

test("shared: true on an unvouched worker is ignored: each context keeps its own owner and local itxEntrypoint", async () => {
  preparedCalls.length = 0;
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
  expect(preparedCalls[0]!.owner).toEqual(["ctx:/agents/untrusted", "ProcessEventFacet"]);
  expect(preparedCalls[0]!.itxEntrypoint).toBe(a.localStub);
  expect(mintedProps[0]).not.toHaveProperty("shared");
});
