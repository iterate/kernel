// A facet that fails at start, or whose new instance was never opened, is called again; a fetch's
// second send carries the whole body.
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

function hostOf(fetch: (request: Request) => Promise<unknown>): FacetHost {
  const kv = new Map<string, unknown>([
    ["facet:call", { source: { "call.js": "" }, cacheKey: "call", className: "Call" }],
  ]);
  const facets = { get: () => ({ open: async () => {}, fetch }), abort: () => {} };
  return new FacetHost({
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
}

test("a recovered fetch sends its body again", async () => {
  let sends = 0;
  const host = hostOf(async (request) => {
    const body = await request.text();
    if (sends++ === 0) throw new Error("internal error; reference = start");
    return body;
  });

  const request = new Request("https://call.invalid/", { method: "POST", body: "output" });
  expect(await host.callFacetAsPlatform("call", [["fetch", request]])).toBe("output");
  expect(sends).toBe(2);
});

test("a fetch that a facet's unopened new instance refuses is sent again with its body", async () => {
  let sends = 0;
  const host = hostOf(async (request) => {
    const body = await request.text();
    if (sends++ === 1)
      throw new Error("FACET_NOT_OPENED: facet has not been opened with capabilities");
    return body;
  });

  const send = (body: string) =>
    host.callFacetAsPlatform("call", [
      ["fetch", new Request("https://call.invalid/", { method: "POST", body })],
    ]);
  expect(await send("first")).toBe("first");
  expect(await send("second")).toBe("second");
  expect(sends).toBe(3);
});
