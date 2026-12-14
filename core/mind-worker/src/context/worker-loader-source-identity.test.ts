// A loader id names the source itself, not its cacheKey alone: two sources in one context under one
// cacheKey are two loaded workers (./worker-loader.ts `prepareConfinedWorker`).
import { env } from "cloudflare:workers";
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
