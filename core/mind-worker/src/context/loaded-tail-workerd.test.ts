// loaded-tail-workerd.test.ts — a facet of code that `prepareConfinedWorker` loads logs a line and
// throws, in workerd: the host's own log then has the line, the exception and the invocation's CPU,
// each naming the facet and the context (./loaded-tail.ts).
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

test(
  "a loaded facet's console line, its throw and its CPU reach the host's log, naming the facet and the context",
  { timeout: 60_000 },
  async () => {
    const lines: { level: string; message: string }[] = [];
    await using runtime = await hostOf((log) => lines.push(log));
    const answer = await (await runtime.dispatchFetch("http://mind.example/probe")).text();
    expect(answer).toContain("the probe throws");
    // workerd prints a logged object as `util.inspect` does; Workers Logs keeps its fields
    const loaded = () => lines.filter(({ message }) => message.includes("\n  loaded: {"));
    await expect.poll(() => loaded().length, { timeout: 10_000 }).toBe(4);
    const named = [`where: 'facet "probe"'`, "loadedBy: '/probe'", "entrypoint: 'Stateful'"];
    const lineOf = (level: string, ...parts: string[]) =>
      loaded().find(
        (line) => line.level === level && [...parts, ...named].every((part) => line.message.includes(part)),
      );
    // logged as one object: its own fields are the line's, so a query by `event` finds it
    expect(lineOf("info", "event: 'probe.said'", "words: 'before the throw'")).toBeDefined();
    expect(lineOf("log", "event: 'loaded-worker.console'", "message: 'a plain line'")).toBeDefined();
    expect(
      lineOf("error", "event: 'loaded-worker.exception'", "message: 'the probe throws'"),
    ).toBeDefined();
    expect(
      lineOf("warn", "event: 'loaded-worker.invocation'", "outcome: 'exception'", "cpuTime: "),
    ).toBeDefined();
  },
);

async function hostOf(onLog: (log: { level: string; message: string }) => void) {
  const host = await build({
    stdin: {
      contents: `
        import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
        import { prepareConfinedWorker } from "./worker-loader.ts";
        export { LoadedWorkerTail } from "./loaded-tail.ts";
        export class Capabilities extends WorkerEntrypoint {}
        export class Context extends DurableObject {
          async probe() {
            const { load } = await prepareConfinedWorker({
              iterateContextName: "/probe",
              where: 'facet "probe"',
              mainModule: "probe.ts",
              source: {
                "package.json": JSON.stringify({ main: "probe.ts" }),
                "probe.ts": [
                  "export default () => ({",
                  "  fetch() {",
                  "    console.info({ event: 'probe.said', words: 'before the throw' });",
                  "    console.log('a plain line');",
                  "    throw new Error('the probe throws');",
                  "  },",
                  "});",
                ].join("\\n"),
              },
            });
            const worker = load();
            const facet = this.ctx.facets.get("probe", () => ({
              class: worker.getDurableObjectClass("Stateful", {
                props: { iterateContextName: "/probe", name: "probe", path: "/probe", export: "default" },
              }),
            }));
            await facet.open(this.ctx.exports.Capabilities({ props: {} }));
            return await facet.fetch("http://probe/").then(
              (response) => response.text(),
              (error) => String(error),
            );
          }
        }
        export default {
          async fetch(request, env) {
            return new Response(await env.CONTEXT.getByName("probe").probe());
          },
        };
      `,
      resolveDir: fileURLToPath(new URL(".", import.meta.url).href),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    handleStructuredLogs: onLog,
    workers: [
      {
        config: {
          name: "host",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "host.js",
            modules: { "host.js": { type: "esm" as const, contents: host.outputFiles[0]!.text } },
          },
          env: {
            LOADER: { type: "worker-loader" },
            MIND_KV: { type: "kv" },
            CONTEXT: { type: "durable-object", worker: "host", exportName: "Context" },
          },
          exports: {
            Context: { type: "durable-object", storage: "sqlite" },
            Capabilities: { type: "worker" },
            LoadedWorkerTail: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
