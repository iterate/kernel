// A processor facet the platform restarts mid-life is revived from the log at once, not at its
// next event.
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

test("an aborted processor facet is revived at its start", async () => {
  const kv = new Map<string, unknown>([
    ["facet:call", { source: { "call.js": "" }, cacheKey: "call", className: "Call" }],
  ]);
  let revives = 0;
  const facets = {
    get: () => ({ open: async () => {}, revive: async () => void revives++ }),
    abort: () => {},
  };
  const host = new FacetHost({
    ctx: {
      facets,
      storage: {
        kv: {
          get: (key: string) => kv.get(key),
          put: (key: string, value: unknown) => void kv.set(key, value),
          delete: (key: string) => kv.delete(key),
          list: () => new Map(),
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
      versionEnded: () => false,
      coreReducedState: {
        path: "/scratch/call",
        itxExpressionRewriteRules: {},
        subscriptions: {
          call: { target: ["itx", "builtins", "facets", ["get", "call"], "processEventBatch"] },
        },
        pushes: {},
      },
    },
    reconcileAlarm: () => {},
    loadedFacetMaterialized: () => {},
    cause: () => undefined,
    caller: () => ({ path: "/scratch/call" }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);

  await host.reviveDueClaims();
  expect(revives).toBe(0);
  await host.abort("call", "stuck");
  await host.reviveDueClaims();
  expect(revives).toBe(1);
});
