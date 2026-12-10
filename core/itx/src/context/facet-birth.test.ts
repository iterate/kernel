// At birth a context starts again only the facets that a row still hosts: a facet whose row is gone
// stays unstarted, and its storage stays.
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { FacetHost } from "./facet-host.ts";

defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async () => ({
      loaderId: "v1",
      load: () => ({ getDurableObjectClass: () => "v1" }) as never,
      retire: () => {},
    }),
  },
});

test("a facet that no row hosts is not started at birth, and keeps its storage", async () => {
  const spec = (className: string) => ({ source: { "f.js": "" }, cacheKey: className, className });
  const kv = new Map<string, unknown>([
    ["facet:call", spec("Call")],
    ["facet-ran:call", true],
    ["facet:guests", spec("Guests")],
    ["facet-ran:guests", true],
  ]);
  const got: string[] = [];
  const host = new FacetHost({
    ctx: {
      facets: {
        get: (name: string) => {
          got.push(name);
          return { open: async () => {}, ping: async () => {} };
        },
        abort: () => {},
      },
      storage: {
        kv: {
          get: (key: string) => kv.get(key),
          put: (key: string, value: unknown) => void kv.set(key, value),
          delete: (key: string) => kv.delete(key),
          list: ({ prefix }: { prefix: string }) =>
            new Map([...kv].filter(([key]) => key.startsWith(prefix))),
        },
      },
      exports: {},
      blockConcurrencyWhile: (work: () => Promise<unknown>) => work(),
    },
    deployId: "deploy",
    iterateContextName: "/scratch/call",
    path: "/scratch/call",
    itxEntrypoint: () => ({}),
    stream: {
      coreReducedState: {
        path: "/scratch/call",
        itxExpressionRewriteRules: {},
        subscriptions: {
          call: {
            target: ["itx", "builtins", "facets", ["get", "call"], "processEventBatch"],
            hostedFacet: { name: "call", className: "Call", cacheKey: "Call" },
          },
        },
        pushes: {},
      },
    },
    reconcileAlarm: () => {},
    loadedFacetMaterialized: () => {},
    cause: () => undefined,
    caller: () => ({ path: "/scratch/call" }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);

  const { startMs } = await host.startFacetsTheLastIncarnationRan();

  expect([...startMs.keys()]).toEqual(["call"]);
  expect(got).not.toContain("guests");
  expect(kv.get("facet-ran:guests")).toBe(true);
  expect(kv.get("facet:guests")).toEqual(spec("Guests"));
});
