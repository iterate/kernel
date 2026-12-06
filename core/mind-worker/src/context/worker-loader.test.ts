// worker-loader.test.ts — a burst of contexts that start cold on one source EXPRESSION, as
// `prepareConfinedWorker` serves them in one isolate: who shares a loaded worker, and how often
// the producer runs.
import { env, exports } from "cloudflare:workers";
import type { ItxExpression } from "iterate/expression";
import { beforeEach, expect, test, vi } from "vitest";
import { CODE_PRODUCTIONS } from "./shared-productions.ts";
import { prepareConfinedWorker } from "./worker-loader.ts";

// Git holds no built platform modules (scripts/build.ts writes them): the module that every
// loaded worker enters through stands for them.
vi.mock("../generated/platform-modules.js", () => ({
  default: {
    modules: { "node_modules/.platform/loaded-worker.js": "export {};" },
    imports: {},
  },
}));

// the spans that the loader makes, by name with their attributes (this test's Worker has no tracing)
const spans = vi.hoisted(() => [] as { name: string; attributes: Record<string, unknown> }[]);
vi.mock("cloudflare:workers", async (original) => ({
  ...(await original<object>()),
  tracing: {
    enterSpan: (name: string, code: (span: unknown) => unknown) => {
      const attributes: Record<string, unknown> = {};
      spans.push({ name, attributes });
      const set = (key: string, value: unknown) => void (attributes[key] = value);
      return code({ setAttribute: set, setAttributes: (all: object) => Object.entries(all).forEach(([k, v]) => set(k, v)) });
    },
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

test("a keep writes the source's files and its resolved modules under the keys that a load reads, and loads nothing", async () => {
  const kv = new Map<string, string>();
  let loads = 0;
  Object.assign(env, {
    MIND_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      getWithMetadata: async () => ({ value: null, metadata: null }),
      put: async (key: string, value: string) => void kv.set(key, value),
    },
    LOADER: {
      get: () => {
        loads++;
        throw new Error("a keep loads nothing");
      },
    },
  });
  let productions = 0;
  const { keep } = await prepareConfinedWorker({
    iterateContextName: "/",
    source: PRODUCER,
    cacheKey: "docs-kept-1",
    keyScope: "scope",
    invoke: async () => {
      productions++;
      return {
        ...TREE,
        "processors/doc.ts": `export default class { said = "kept"; }`,
      };
    },
    where: "workers.get",
  });
  expect(await keep()).toMatchObject({ modules: "transformed" });
  expect([loads, productions]).toEqual([0, 1]);
  // the earlier tests' writes land late in this map too: this test's are the ones of its tree
  const keys = [...kv]
    .filter(([, value]) => value.includes("kept"))
    .map(([key]) => key.slice(0, key.indexOf("/")));
  expect(keys.sort()).toEqual(["produced-modules-2", "resolved-modules-2"]);
});

test("a keep that meets another caller's production answers when the code is made, and waits on none of that caller's writes", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let producing!: () => void;
  const produced = new Promise<void>((resolve) => (producing = resolve));
  Object.assign(env, {
    MIND_KV: {
      get: async () => null,
      getWithMetadata: async () => ({ value: null, metadata: null }),
      // the other caller's writes never end
      put: () => new Promise(() => {}),
    },
    LOADER: { get: (_id: string, code: () => Promise<unknown>) => ({ code }) },
  });
  const options = {
    iterateContextName: "/",
    source: PRODUCER,
    cacheKey: "docs-shared-1",
    keyScope: "scope",
    invoke: async () => {
      producing();
      await held;
      return { ...TREE };
    },
    where: "workers.get",
  };
  const loading = (await prepareConfinedWorker(options)).load() as unknown as { code(): Promise<unknown> };
  const loaded = loading.code();
  // the load's production is under way before the keep asks: else the keep makes it itself, and
  // waits on its own writes, which this test's KV never ends
  await produced;
  const kept = (await prepareConfinedWorker(options)).keep();
  release();
  await loaded;
  expect(await kept).toMatchObject({ modules: "transformed", shared: true });
});

test("after a keep, a load in an isolate that holds no production reads the kept memo: no producer, no resolve", async () => {
  const kv = new Map<string, string>();
  Object.assign(env, {
    MIND_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      getWithMetadata: async (key: string) => ({ value: kv.has(key) ? JSON.parse(kv.get(key)!) : null, metadata: null }),
      put: async (key: string, value: string) => void kv.set(key, value),
    },
    LOADER: { get: (_id: string, code: () => Promise<unknown>) => ({ code }) },
  });
  let productions = 0;
  const options = {
    iterateContextName: "/",
    source: PRODUCER,
    cacheKey: "docs-kept-then-loaded",
    keyScope: "scope",
    invoke: async () => {
      productions++;
      return { ...TREE, "processors/doc.ts": `export default class { said = "kept then loaded"; }` };
    },
    where: "workers.get",
  };
  expect(await (await prepareConfinedWorker(options)).keep()).toMatchObject({ modules: "transformed" });
  // past the time an isolate keeps a production: the load reads KV, as another isolate's would
  vi.setSystemTime(Date.now() + CODE_PRODUCTIONS.keepMs + 30_000);
  try {
    const said = vi.spyOn(console, "info");
    const { load } = await prepareConfinedWorker(options);
    await (load() as unknown as { code(): Promise<unknown> }).code();
    expect(productions).toBe(1);
    expect(said).toHaveBeenCalledWith(
      expect.objectContaining({ event: "worker-loader.built", modules: "resolved-memo" }),
    );
    said.mockRestore();
  } finally {
    vi.useRealTimers();
  }
});

test("each getCode is one span, with where and how the code was made: names and numbers only", async () => {
  spans.length = 0;
  const { load } = await prepareConfinedWorker({
    iterateContextName: "/",
    source: PRODUCER,
    cacheKey: "docs-span-1",
    keyScope: "scope",
    invoke: async () => ({ ...TREE }),
    where: "workers.get",
  });
  await (load() as unknown as { code(): Promise<unknown> }).code();
  expect(spans).toEqual([
    { name: "worker-loader.getCode", attributes: { where: "workers.get", modules: "transformed", resolveMs: expect.any(Number) } },
  ]);
});
