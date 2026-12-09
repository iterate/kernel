// A facet that fails at start is called again; a fetch's second send carries the whole body.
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

test("a recovered fetch sends its body again", async () => {
  const kv = new Map<string, unknown>([
    ["facet:call", { source: { "call.js": "" }, cacheKey: "call", className: "Call" }],
  ]);
  let sends = 0;
  const facets = {
    get: () => ({
      open: async () => {},
      fetch: async (request: Request) => {
        const body = await request.text();
        if (sends++ === 0) throw new Error("internal error; reference = start");
        return body;
      },
    }),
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
    stream: { coreReducedState: { subscriptions: {}, pushes: {} } },
    loadedFacetMaterialized: () => {},
    cause: () => undefined,
    caller: () => ({ path: "/scratch/call" }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);

  const request = new Request("https://call.invalid/", { method: "POST", body: "output" });
  expect(await host.callFacetAsPlatform("call", [["fetch", request]])).toBe("output");
  expect(sends).toBe(2);
});
