// Exercise real source production, getCode, SDK open and SQLite storage. A local
// class cannot reproduce a getCode callback stranded outside the input lock.
import { expect, test } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

const worker = `
import { DurableObject } from "cloudflare:workers";
import { FacetHost } from "../itx/src/context/facet-host.ts";
export { FacetStorageGuard, LoadedWorkerTail } from "./src/worker.ts";

export class Host extends DurableObject {
  supply() {
    this.ctx.storage.kv.put("answered", true);
    return this.code(2);
  }
  code(version) {
    return 'import { RpcTarget } from "cloudflare:workers";' +
      'export class App extends RpcTarget {' +
      '  constructor({kv}) { super(); this.kv = kv; }' +
      '  write() { for (let i=0; i<40; i++) this.kv.put("k"+i, "a".repeat(2048)+i); }' +
      '  read() { let found=0; for (let i=0; i<40; i++)' +
      '    if (this.kv.get("k"+i) === "a".repeat(2048)+i) found++;' +
      '    return { found, version: ' + version + ' }; }' +
      '}';
  }
  host() {
    return new FacetHost({
      ctx: this.ctx, deployId:"deploy", iterateContextName:"/agents/test", path:"/agents/test",
      itxEntrypoint: () => this.ctx.exports.default({}), keyScopeOf: async () => undefined,
      invoke: () => this.env.CTX.getByName("host").supply(),
      stream: {coreReducedState:{subscriptions:{},pushes:{}}}, loadedFacetMaterialized:()=>{},
      metrics: (...a) => this.metric=a, cause: () => ({chain: "test", depth: 0}), caller: () => ({path:"/agents/test"})
    });
  }
  async run() {
    const first = this.host();
    const spec = {source:{"package.json":'{"main":"worker.js"}', "worker.js":this.code(1)},className:"App"};
    await first.callFacetAsPlatform(first.handle("app",spec),[["write"]]);
    this.ctx.storage.kv.put("facet:app", {source:["itx",["produce"]],cacheKey:"new",className:"App"});
    const second = this.host();
    const at = Date.now();
    await this.ctx.blockConcurrencyWhile(() => second.startFacetsTheLastIncarnationRan());
    const wakeMs = Date.now()-at;
    const duringWake = !!this.ctx.storage.kv.get("answered");
    this.ctx.storage.kv.put("other",5);
    await this.ctx.storage.sync();
    const reads = await Promise.all([1,2].map(() => second.callFacetAsPlatform("app",[["read"]])));
    return { wakeMs, duringWake, reads, answered:this.ctx.storage.kv.get("answered"), metric:this.metric };
  }
}
export default {
  async fetch(req, env) {
    return Response.json(await env.CTX.getByName("host").run());
  }
};
`;

test(
  "a new keyed loader can call its host after wake and preserve stored rows",
  { timeout: 25_000 },
  async () => {
    const contents = (
      await build({
        stdin: { resolveDir: new URL("../../", import.meta.url).pathname, contents: worker },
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
    const exp = { type: "durable-object", storage: "sqlite" } as const;
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "mind",
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents } },
            },
            env: {
              MIND_KV: { type: "kv", id: "test" },
              LOADER: { type: "worker-loader" },
              CTX: { type: "durable-object", worker: "mind", exportName: "Host" },
            },
            exports: { Host: exp, FacetStorageGuard: exp, LoadedWorkerTail: { type: "worker" } },
          },
        },
      ],
    });
    try {
      await runtime.ready;
      const response = await runtime.dispatchFetch("http://mind.example/");
      expect(response.status).toBe(200);
      const result = (await response.json()) as { wakeMs: number };
      expect(result).toMatchObject({
        duringWake: false,
        answered: true,
        reads: [
          { found: 40, version: 2 },
          { found: 40, version: 2 },
        ],
        metric: ["facet.activation_ms", [expect.any(Number), expect.any(Number), 1], "app"],
      });
      expect(result.wakeMs).toBeLessThan(2_000);
    } finally {
      await runtime.dispose();
    }
  },
);
