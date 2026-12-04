// WHAT A NEW ISOLATE OF THE MIND WORKER EVALUATES BEFORE IT ANSWERS. Cloudflare answers a WebSocket
// upgrade with a new isolate nearly every time, so each page's socket waits for all that the Worker
// imports with an `import` statement. The MCP SDK and sucrase were about a third of that (workerd,
// 4 Dec 2026: 412 ms to start with them, 292 ms without), for requests that use neither. They
// load with an `import()` where they are first used; this test fails when a new `import`
// statement brings one back.
import path from "node:path";
import { build } from "esbuild";
import { expect, test } from "vitest";

const LOADED_ON_FIRST_USE = [
  "@modelcontextprotocol/client",
  "@modelcontextprotocol/server",
  "sucrase",
];

test("the Worker's start evaluates neither the MCP SDK nor sucrase: each loads with its first use", async () => {
  const outdir = path.resolve(import.meta.dirname, "../.worker-start-test");
  const { metafile } = await build({
    entryPoints: [path.resolve(import.meta.dirname, "worker.ts")],
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    write: false,
    metafile: true,
    outdir,
    logLevel: "silent",
  });
  const outputs = metafile.outputs;
  const entry = Object.keys(outputs).find((name) => outputs[name]!.entryPoint);
  expect(entry).toBeDefined();
  // the chunks that the entry reaches through `import` statements alone
  const atStart = new Set<string>();
  const queue = [entry!];
  while (queue.length) {
    const name = queue.pop()!;
    if (atStart.has(name)) continue;
    atStart.add(name);
    for (const imported of outputs[name]!.imports)
      if (imported.kind === "import-statement" && !imported.external) queue.push(imported.path);
  }
  const packagesIn = (chunks: Iterable<string>) => {
    const inputs = [...chunks].flatMap((name) => Object.keys(outputs[name]!.inputs));
    return LOADED_ON_FIRST_USE.filter((name) =>
      inputs.some((input) => input.includes(`/node_modules/${name}/`)),
    );
  };

  expect(packagesIn(atStart)).toEqual([]);
  // each is still in the Worker, in a chunk that an `import()` loads
  expect(packagesIn(Object.keys(outputs).filter((name) => !atStart.has(name)))).toEqual(
    LOADED_ON_FIRST_USE,
  );
});
