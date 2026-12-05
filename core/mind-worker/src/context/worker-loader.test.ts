// worker-loader.test.ts — a burst of contexts that start cold on one source EXPRESSION, as
// `prepareConfinedWorker` serves them in one isolate: who shares a loaded worker, and how often
// the producer runs.
import { env, exports } from "cloudflare:workers";
import type { ItxExpression } from "iterate/expression";
import { beforeEach, expect, test, vi } from "vitest";
import { prepareConfinedWorker } from "./worker-loader.ts";

// Git holds no built platform modules (scripts/build.ts writes them): the module that every
// loaded worker enters through stands for them.
vi.mock("../generated/platform-modules.js", () => ({
  default: {
    modules: { "node_modules/.platform/loaded-worker.js": "export {};" },
    imports: {},
  },
}));

// KV answers nothing that was written in the test's time, as it does for a minute after a first
// write. The loader calls `getCode` for each caller that finds no code under its id yet, as the
// lines of 3 Dec 2026 show for one id (126 productions of facet "config" in 40 s).
beforeEach(() => {
  Object.assign(env, {
    MIND_KV: {
      get: async () => null,
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async () => undefined,
    },
    LOADER: { get: (_id: string, code: () => Promise<unknown>) => ({ code }) },
  });
  Object.assign(exports, { LoadedWorkerTail: () => ({}) });
});

const TREE = {
  "package.json": JSON.stringify({ main: "processors/doc.ts" }),
  "processors/doc.ts": `export default class { said: string = "hello"; }`,
};
const PRODUCER: ItxExpression = ["itx", "config", ["appTree", { app: "/repos/docs" }]];

/** `count` contexts start cold together on `PRODUCER` under one `cacheKey`: the ids that they load
 *  under, and how often the producer ran. */
async function burst(count: number, cacheKey: string, options: { keyScope?: string }) {
  let productions = 0;
  const started = await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const { loaderId, load } = await prepareConfinedWorker({
        iterateContextName: `/docs/doc-${index}`,
        source: PRODUCER,
        cacheKey,
        ...options,
        // the producer is a call of another object, which takes a while
        invoke: async () => {
          productions++;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { ...TREE };
        },
        where: 'facet "doc"',
      });
      const code = await (load() as unknown as { code(): Promise<{ mainModule: string }> }).code();
      return { loaderId, mainModule: code.mainModule };
    }),
  );
  return { ids: new Set(started.map(({ loaderId }) => loaderId)), productions, started };
}

test("contexts whose producer is a call of the published config share one loaded worker under their own cacheKey, and a burst of them runs the producer once", async () => {
  const { ids, productions, started } = await burst(141, "docs-proc-1", { keyScope: "scope" });
  expect(ids.size).toBe(1);
  expect(productions).toBe(1);
  expect(started.every(({ mainModule }) => !!mainModule)).toBe(true);
  // the id names the scope and the key, and no context
  expect([...ids][0]).toContain("pkey:");
  expect([...ids][0]).not.toContain("/docs/");
  // a context that starts after the burst, before KV answers the first write, produces nothing
  expect((await burst(5, "docs-proc-1", { keyScope: "scope" })).productions).toBe(0);
  // another key, or another scope, is other code
  const otherKey = await burst(3, "docs-proc-2", { keyScope: "scope" });
  const otherScope = await burst(3, "docs-proc-1", { keyScope: "another" });
  expect([otherKey.productions, otherScope.productions]).toEqual([1, 1]);
  expect(new Set([...ids, ...otherKey.ids, ...otherScope.ids]).size).toBe(3);
});

test("a caller's own key with no such producer stays its context's: no context loads, or is handed, what another one's producer answered", async () => {
  const { ids, productions } = await burst(12, "own-key", {});
  expect(ids.size).toBe(12);
  expect(productions).toBe(12);
  for (const id of ids) expect(id).toContain("ckey:");
});
