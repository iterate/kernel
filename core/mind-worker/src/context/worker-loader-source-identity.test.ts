// A loader id names the source itself, not its cacheKey alone: two sources in one context under one
// cacheKey are two loaded workers (./worker-loader.ts `prepareConfinedWorker`).
import { env, exports } from "cloudflare:workers";
import { expect, test } from "vitest";
import { prepareConfinedWorker } from "./worker-loader.ts";

const files = (body: string) => ({ "package.json": '{"main":"facets.js"}', "facets.js": body });
const idOf = async (source: Record<string, string> | string, cacheKey = "v1") =>
  (
    await prepareConfinedWorker({
      iterateContextName: "/ctx",
      source,
      cacheKey,
      mainModule: "facets.js",
      invoke: async () => undefined,
      where: "test",
    })
  ).loaderId;

test("two literal sources with one cacheKey get two loader ids, one source keeps one", async () => {
  const a = files("export class Processor {}");
  expect(await idOf(a)).not.toBe(await idOf(files("export class Processor { other() {} }")));
  expect(await idOf(a)).toBe(await idOf(files("export class Processor {}")));
});

test("two producers with one cacheKey get two loader ids, one producer keeps one", async () => {
  const appA = "itx.appA.files()";
  const appB = "itx.appB.files()";
  expect(await idOf(appA)).not.toBe(await idOf(appB));
  expect(await idOf(appA)).toBe(await idOf("itx.appA.files()"));
});

test("a self-contained inline worker shares local code without a KV round trip", async () => {
  const calls: string[] = [];
  const kv = {
    get: async () => {
      calls.push("get");
      return null;
    },
    put: async () => {
      calls.push("put");
    },
  };
  const previous = env.MIND_KV;
  Object.assign(env, { MIND_KV: kv });
  try {
    const source = files("export default () => ({ answer: () => 42 })");
    const opts = { iterateContextName: "/ctx", source, invoke: async () => undefined, where: "test" };
    const inline = await prepareConfinedWorker(opts);
    expect((await inline.keep()).modules).toBe("transformed");
    const again = await prepareConfinedWorker({ ...opts, source: { ...source } });
    expect((await again.keep()).shared).toBe(true);
    expect(calls).toEqual([]);

    for (const variant of [
      { cacheKey: "v1" },
      { mainModule: "facets.js" },
      { source: { ...source, "package.json": '{"main":"facets.js","dependencies":{"pkg":"1"}}' } },
    ]) {
      calls.length = 0;
      const kept = await prepareConfinedWorker({ ...opts, ...variant });
      await kept.keep();
      expect(calls).toEqual(["get", "put"]);
    }
  } finally {
    Object.assign(env, { MIND_KV: previous });
  }
});

// A callback is allowed to run more than once for an id. Emulate two cold
// isolates. A warmed isolate would keep only the first callback's bindings.
test.each([
  ["one context, two facets", "/room", 'facet "voice"'],
  ["one facet, two contexts", "/another", 'facet "call"'],
] as const)("the complete Worker definition stays equal for %s", async (_, path, where) => {
  const previous = env.LOADER;
  const original = (exports as Record<string, unknown>).LoadedWorkerTail;
  const bindings: { key: string; worker: Promise<WorkerLoaderWorkerCode> }[] = [];
  const source = files("export class Call {}\nexport class Voice {}");
  const define = async (iterateContextName: string, where: string, prepared: boolean) => {
    const producer = await prepareConfinedWorker({
      iterateContextName, where, source, invoke: async () => undefined,
    });
    if (prepared) await producer.prepareCode();
    producer.load();
    return producer.loaderId;
  };
  try {
    Object.assign(exports, { LoadedWorkerTail: ({ props }: { props: unknown }) => props });
    Object.assign(env, {
      LOADER: {
        get(key: string, getCode: () => Promise<WorkerLoaderWorkerCode>) {
          const worker = getCode();
          bindings.push({ key, worker });
          return { getEntrypoint: () => ({ loaderReady: async () => !!(await worker) }) };
        },
      },
    });
    const first = await define("/room", 'facet "call"', false);
    const second = await define(path, where, true);
    expect(first).toBe(second);
    expect(bindings).toHaveLength(3);
    expect(new Set(bindings.map(({ key }) => key)).size).toBe(1);
    const [firstCode, probe, last] = await Promise.all(bindings.map(({ worker }) => worker));
    expect(firstCode!.tails).toEqual(last!.tails);
    expect(last).toEqual(probe);
    expect(firstCode).toEqual(last);
    expect(firstCode!.tails).toEqual([{ loaderId: first }]);
  } finally {
    Object.assign(env, { LOADER: previous });
    Object.assign(exports, { LoadedWorkerTail: original });
  }
});
