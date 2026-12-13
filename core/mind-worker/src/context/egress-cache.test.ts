// itx.fetch of a Request with cache: "no-store" goes out through egress, across a fetch() hop and
// a JS RPC pass, and answers the upstream's status (./fixtures/egress-cache-worker.ts).
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url).href);

const DOOR = `
import { WorkerEntrypoint } from "cloudflare:workers";
export default class Door extends WorkerEntrypoint {
  fetch(request) { return this.env.UPSTREAM.answer(request); }
}`;

const UPSTREAM = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class Upstream extends WorkerEntrypoint {
  answer(request) { return Response.json(request.cf ?? null, { status: 302 }); }
}
export default { fetch: () => new Response(null, { status: 404 }) };`;

const worker = (name: string, contents: string, more: Record<string, unknown> = {}) => ({
  config: {
    name,
    compatibilityDate: COMPATIBILITY_DATE,
    manifest: {
      mainModule: "worker.js",
      modules: { "worker.js": { type: "esm" as const, contents } },
    },
    ...more,
  },
});

const NAME = "itx.fetch with cache: no-store answers the upstream's status";

test(NAME, { timeout: 60_000 }, async () => {
  const mind = (
    await build({
      entryPoints: [here("./fixtures/egress-cache-worker.ts")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    })
  ).outputFiles[0]!.text;
  const runtime = new Miniflare({
    workers: [
      worker("mind", mind, {
        compatibilityFlags: ["nodejs_compat"],
        env: {
          CONTEXTS: {
            type: "durable-object",
            worker: "mind",
            exportName: "IterateContextDurableObject",
          },
          DOOR: { type: "worker", worker: "door" },
          CF_VERSION_METADATA: { type: "version-metadata" },
        },
        exports: {
          IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
          ItxEntrypoint: { type: "worker" },
        },
      }),
      worker("door", DOOR, {
        env: { UPSTREAM: { type: "worker", worker: "upstream", exportName: "Upstream" } },
      }),
      worker("upstream", UPSTREAM, { exports: { Upstream: { type: "worker" } } }),
    ],
  });
  try {
    await runtime.ready;
    for (const path of ["/", "/hopped"]) {
      const answer = await (await runtime.dispatchFetch(`http://mind.example${path}`)).json();
      expect(answer, path).toEqual({
        status: 302,
        cf: { cacheLevel: "bypass", cacheControl: "no-store" },
      });
    }
  } finally {
    await runtime.dispose();
  }
});
