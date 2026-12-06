// workers-keep-code.test.ts — `workers.get(spec).keepCode()` asks the host's loader for the same
// worker that a load of `spec` prepares, and keeps it: no load, no method of the worker.
import type { InvokeHandle } from "iterate/expression";
import { expect, test } from "vitest";
import { defineItxHost, type ItxLoader } from "../host.ts";
import { workersRoot } from "./built-ins.ts";

const prepared: Parameters<ItxLoader["prepareConfinedWorker"]>[0][] = [];
let loads = 0;
const loader: ItxLoader = {
  prepareConfinedWorker: async (options) => {
    prepared.push(options);
    return {
      loaderId: "id",
      load: () => {
        loads++;
        throw new Error("keepCode loads nothing");
      },
      keep: async () => ({ modules: "transformed", ms: 7 }),
      retire: () => {},
    };
  },
};
defineItxHost({ firstPartyFacets: {}, loader } as never);

test("keepCode prepares the spec's worker as a load would, keeps it, and loads nothing", async () => {
  const workers = workersRoot({
    path: "/",
    iterateContextName: "root",
    itxEntrypoint: () => ({}) as Fetcher,
    invoke: () =>
      Promise.reject(new Error("the loader of this test calls no producer")),
    caller: () => ({ principal: null, app: true, config: true }),
    delivery: () => undefined,
    cause: () => undefined,
    namedWorker: () =>
      Promise.reject(new Error("no worker is named in this test")),
    keyScopeOf: async () => "scope",
  });
  const spec = {
    source: ["itx", "config", ["appTree", { app: "/repos/dash-app" }]],
    cacheKey: "/repos/dash-app:a+/repos/stdlib:b",
  };
  const handle = workers.get(spec as never) as unknown as InvokeHandle;
  expect(await handle.invoke([["keepCode"]])).toEqual({
    modules: "transformed",
    ms: 7,
  });
  expect(loads).toBe(0);
  expect(prepared).toMatchObject([
    {
      source: spec.source,
      cacheKey: spec.cacheKey,
      keyScope: "scope",
      where: "workers.get",
    },
  ]);
  await expect(handle.invoke([["keepCode", 1]])).rejects.toThrow(
    "it takes no argument",
  );
  // a load of the same spec prepares with the same options
  await expect(handle.invoke([["run"]])).rejects.toThrow();
  expect(loads).toBeGreaterThan(0);
  expect(prepared.at(-1)).toEqual(prepared[0]);
});
