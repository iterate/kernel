// shared-productions-workerd.test.ts — ./shared-productions.ts in workerd: many Durable Objects
// of one isolate that start cold on one source together. Each asks the worker loader for the code
// under an id of its own (a caller's key is scoped by its context), so the loader calls each one's
// `getCode`; all of them get the one production, which only one of them ran. A caller that waited
// on another object's production then does I/O of its own: the runtime wakes it in its own request.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

test(
  "forty contexts that start cold on one source together run one production, and each loads and calls its worker",
  { timeout: 60_000 },
  async () => {
    await using runtime = await hostOf();
    const answers = await Promise.all(
      Array.from({ length: 40 }, async (_, index) =>
        (await runtime.dispatchFetch(`http://mind.example/start?context=doc-${index}`)).json(),
      ),
    );
    expect(answers).toEqual(
      Array.from({ length: 40 }, (_, index) => ({
        context: `doc-${index}`,
        said: "hello from the produced code",
        // written after the wait, in the object's own storage
        loads: 1,
      })),
    );
    const counts = (await (await runtime.dispatchFetch("http://mind.example/counts")).json()) as {
      productions: number;
      getCodes: number;
      shared: number;
    };
    expect(counts).toEqual({ productions: 1, getCodes: 40, shared: 39 });
  },
);

async function hostOf() {
  const host = await build({
    stdin: {
      contents: `
        import { DurableObject } from "cloudflare:workers";
        import { SharedProductions } from "./shared-productions.ts";
        const productions = new SharedProductions({ waitMs: 30_000, keepMs: 90_000, keepSize: 1 << 20 });
        const counts = { productions: 0, getCodes: 0, shared: 0 };
        export class Context extends DurableObject {
          async start(context) {
            const worker = this.env.LOADER.get("code of " + context, async () => {
              counts.getCodes++;
              const { value, shared } = await productions.get("one source", async () => {
                counts.productions++;
                // the producer is a call of another object, and a tree that takes a while
                const tree = await this.env.TREE.getByName("tree").files();
                return { value: tree, size: async () => JSON.stringify(tree).length };
              });
              if (shared) counts.shared++;
              // I/O of this object after the wait on another's promise
              this.ctx.storage.kv.put("loads", (this.ctx.storage.kv.get("loads") || 0) + 1);
              return {
                compatibilityDate: ${JSON.stringify(COMPATIBILITY_DATE)},
                mainModule: "worker.js",
                modules: value,
                env: {},
                globalOutbound: null,
              };
            });
            const said = await (await worker.getEntrypoint().fetch("http://worker/")).text();
            return { context, said, loads: this.ctx.storage.kv.get("loads") };
          }
        }
        export class Tree extends DurableObject {
          async files() {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return {
              "worker.js":
                'export default { fetch: () => new Response("hello from the produced code") };',
            };
          }
        }
        export default {
          async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname === "/counts") return Response.json(counts);
            const context = url.searchParams.get("context");
            return Response.json(await env.CONTEXT.getByName(context).start(context));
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
    target: "es2022",
    external: ["cloudflare:workers"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "host",
          compatibilityDate: COMPATIBILITY_DATE,
          manifest: {
            mainModule: "host.js",
            modules: { "host.js": { type: "esm" as const, contents: host.outputFiles[0]!.text } },
          },
          env: {
            LOADER: { type: "worker-loader" },
            CONTEXT: { type: "durable-object", worker: "host", exportName: "Context" },
            TREE: { type: "durable-object", worker: "host", exportName: "Tree" },
          },
          exports: {
            Context: { type: "durable-object", storage: "sqlite" },
            Tree: { type: "durable-object", storage: "sqlite" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
