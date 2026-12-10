// A loader id names the source itself, not its cacheKey alone: two sources in one context under one
// cacheKey are two loaded workers (./worker-loader.ts `prepareConfinedWorker`).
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
