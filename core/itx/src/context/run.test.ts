import { expect, test } from "vitest";
import { executeScript, runScriptModule } from "./run.ts";

test("identical functions get distinct origins without changing the worker source", async () => {
  const code = "async function (itx, origin) { return [itx.name, arguments.length, origin?.offset ?? null] }";
  const source = runScriptModule(code);
  const url = "data:text/javascript," + encodeURIComponent(source["worker.js"]);
  const worker = (await import(/* @vite-ignore */ url)).default({
    getItx: () => ({ name: "local", [Symbol.dispose]() {} }),
  });
  const itx = { builtins: { workers: {
    get: async (options: { source: unknown }) => {
      expect(options.source).toEqual(source);
      return worker;
    },
  } } };
  expect(await Promise.all([
    executeScript(itx as never, code, { offset: 7, partIndex: 1 }),
    executeScript(itx as never, code, { offset: 8, partIndex: 0 }),
    executeScript(itx as never, code),
  ])).toEqual([["local", 2, 7], ["local", 2, 8], ["local", 1, null]]);
});
