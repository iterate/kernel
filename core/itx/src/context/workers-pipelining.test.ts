import { expect, test, vi } from "vitest";
import type { ItxExpression } from "iterate/expression";
import { defineItxHost } from "../host.ts";
import { walkSteps } from "./dispatch.ts";
import { workersRoot } from "./built-ins.ts";

const callWithCause = vi.fn(async (_cause: unknown, steps: unknown[]) => ({ steps }));

defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async () => ({
      loaderId: "test-loader",
      load: () =>
        ({
          getEntrypoint: () => ({ callWithCause }),
        }) as unknown as WorkerStub,
      retire: () => {},
    }),
  },
});

const workers = workersRoot({
  path: "/work",
  iterateContextName: "/work",
  itxEntrypoint: () => ({}) as Fetcher,
  invoke: async () => ({}),
  caller: () => ({ principal: null }),
  delivery: () => undefined,
  cause: () => undefined,
  namedWorker: async () => {
    throw new Error("unused");
  },
  keyScopeOf: async () => undefined,
});

const NEVER_REACHED = [
  "callWithCause",
  "getItx",
  "forPerson",
  "processMindEvent",
  "openShare",
  "email",
] as const;

const SINGLE_STEP = [
  "fetch",
  "fetchAsVisitor",
  "keepCode",
  "deliverEvent",
  "processEvent",
  "mcpCall",
] as const;

test("workers.get pipelines multi-step chains into one callWithCause", async () => {
  callWithCause.mockClear();
  const handle = workers.get({ source: { "index.js": "export default () => ({})" } });
  const { value } = await walkSteps({ value: handle, receiver: undefined }, [
    ["connect", "https://example.test"],
    ["listTools"],
  ]);
  expect(value).toEqual({ steps: [["connect", "https://example.test"], ["listTools"]] });
  expect(callWithCause).toHaveBeenCalledTimes(1);
});

test.each(NEVER_REACHED)(
  "workers.get refuses %s at step 0, via a property, and via a method returning a stub",
  async (guarded) => {
    callWithCause.mockClear();
    const handle = workers.get({ source: { "index.js": "export default () => ({})" } });
    const chains: ItxExpression[] = [
      [[guarded]],
      [guarded],
      ["someProp", [guarded]],
      [["getStub"], [guarded]],
      [["getStub"], "nested", guarded],
    ];
    for (const steps of chains) {
      await expect(walkSteps({ value: handle, receiver: undefined }, steps)).rejects.toMatchObject({
        code: "NOT_A_METHOD",
      });
    }
    expect(callWithCause).not.toHaveBeenCalled();
  },
);

test.each(SINGLE_STEP)(
  "workers.get refuses %s when chained, read as a property, or reached past step 0",
  async (guarded) => {
    callWithCause.mockClear();
    const handle = workers.get({ source: { "index.js": "export default () => ({})" } });
    const chains: ItxExpression[] = [
      [guarded],
      [[guarded], ["extra"]],
      ["someProp", [guarded]],
      [["getStub"], [guarded]],
      [["getStub"], guarded],
    ];
    for (const steps of chains) {
      await expect(walkSteps({ value: handle, receiver: undefined }, steps)).rejects.toMatchObject({
        code: "NOT_A_METHOD",
      });
    }
    expect(callWithCause).not.toHaveBeenCalled();
  },
);
