// A pinned facet that runs keeps its loaded code across a landing; its first call after it unpins
// runs the new code.
import { expect, test } from "vitest";
import { defineItxHost } from "../host.ts";
import { FacetHost } from "./facet-host.ts";

let landed = "v1";
defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async () => {
      const version = landed;
      return {
        loaderId: version,
        load: () => ({ getDurableObjectClass: () => version }) as never,
        retire: () => {},
      };
    },
  },
});

test("a landing leaves a pinned facet running; its next call after unpinning upgrades it", async () => {
  const kv = new Map<string, unknown>([
    ["facet:call", { source: { "call.js": "" }, cacheKey: "call", className: "Call" }],
  ]);
  const running = new Map<string, string>();
  const facets = {
    get: (name: string, start: () => { class: string }) => {
      if (!running.has(name)) running.set(name, start().class);
      const version = running.get(name)!;
      return { open: async () => {}, version: () => version };
    },
    abort: (name: string) => void running.delete(name),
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
    stream: { coreReducedState: { subscriptions: {}, pushes: {} } },
    loadedFacetMaterialized: () => {},
    cause: () => undefined,
    caller: () => ({ path: "/scratch/call" }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);
  const version = () => host.callFacetAsPlatform("call", [["version"]]);

  expect(await version()).toBe("v1");
  host.pin("call", true);
  landed = "v2";
  expect(await version()).toBe("v1");
  host.pin("call", false);
  expect(await version()).toBe("v2");
});
