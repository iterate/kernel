// Exercise real source production, getCode, SDK open and SQLite storage. A local
// class cannot reproduce a getCode callback stranded outside the input lock.
import { expect, test } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

const worker = `
import { DurableObject } from "cloudflare:workers";
import { FacetHost } from "../itx/src/context/facet-host.ts";
import { moduleIdentityOf } from "./src/context/worker-loader.ts";
export { FacetStorageGuard, LoadedWorkerTail } from "./src/worker.ts";

export class Host extends DurableObject {
  supply(version) {
    this.ctx.storage.kv.put("answered", true);
    if (version === "broken") {
      const calls = this.ctx.storage.kv.get("brokenCalls") ?? 0;
      this.ctx.storage.kv.put("brokenCalls", calls + 1);
      if (calls > 0) return this.code(4);
      return 'import { missing } from "absent-library"; export function App(){ return missing; }';
    }
    return this.code(version);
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
  files(code) {
    return { "package.json": '{"main":"worker.js"}', "worker.js": code };
  }
  host(identity) {
    return new FacetHost({
      ctx: this.ctx, deployId:"deploy", iterateContextName:"/agents/test", path:"/agents/test",
      itxEntrypoint: () => this.ctx.exports.default({}), keyScopeOf: async () => undefined,
      invoke: (expr) => this.env.CTX.getByName("host").supply(expr[1][1]),
      namedWorker: async () => ({
        vouched: true,
        spec: {
          source: ["itx", ["produce", 2]], cacheKey: "published",
          manifest: { generation: 2, modules: { "worker.js": { identity, classes: ["App"] } } },
        },
        invoke: async (expr) => this.files(await this.env.CTX.getByName("host").supply(expr[1][1])),
      }),
      stream: {coreReducedState:{subscriptions:{},pushes:{}}}, loadedFacetMaterialized:()=>{},
      metrics: (...a) => this.metric=a, cause: () => ({chain: "test", depth: 0}), caller: () => ({path:"/agents/test"})
    });
  }
  async run(named) {
    const first = this.host();
    const spec = {source:this.files(this.code(1)),className:"App"};
    await first.callFacetAsPlatform(first.handle("app",spec),[["write"]]);
    const keyed = version => ({
      source: ["itx",["produce", version]], cacheKey: "version-" + version, className: "App"
    });
    const published = {
      source: ["itx", ["cd", "/"], "config"], mainModule: "worker.js", className: "App"
    };
    this.ctx.storage.kv.put("facet:app", named ? published : keyed(2));
    const identityAtPublication = named && await moduleIdentityOf(this.files(this.code(2)), "worker.js", "test");
    const second = this.host(identityAtPublication);
    const at = Date.now();
    await this.ctx.blockConcurrencyWhile(() => second.startFacetsTheLastIncarnationRan());
    const wakeMs = Date.now()-at;
    const duringWake = !!this.ctx.storage.kv.get("answered");
    this.ctx.storage.kv.put("other",5);
    await this.ctx.storage.sync();
    const reads = await Promise.all([1,2].map(() => second.callFacetAsPlatform("app",[["read"]])));
    const metric = this.metric;
    const identity = this.ctx.storage.kv.get("facet:app:loader-id");
    const replace = version => second.callFacetAsPlatform(second.handle("app", keyed(version)), [["read"]]);
    // Producing a missing dependency can yield a fallback id. Re-resolving
    // it while restarting would block supply() for the entire watchdog.
    const before = Date.now();
    const refused = await replace("broken").then(() => "", error => error.message);
    const refusalMs = Date.now() - before;
    const brokenCalls = this.ctx.storage.kv.get("brokenCalls");
    const unchanged = this.ctx.storage.kv.get("facet:app:loader-id") === identity;
    const restored = await replace(2);
    second.pin("app", true);
    const pinned = await replace(3);
    second.pin("app", false);
    const upgraded = await Promise.all([replace(3), replace(3)]);
    const recovered = await replace("broken");
    return { wakeMs, duringWake, reads, answered:this.ctx.storage.kv.get("answered"), metric,
      refused, refusalMs, brokenCalls, unchanged, restored, pinned, upgraded, recovered };
  }
}
export default {
  async fetch(req, env) {
    return Response.json(await env.CTX.getByName("host").run(new URL(req.url).pathname === "/published"));
  }
};
`;

test.each(["keyed", "published"])(
  "a new %s loader can call its host after wake and preserve stored rows",
  { timeout: 25_000 },
  async (loader) => {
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
      const response = await runtime.dispatchFetch("http://mind.example/" + loader);
      expect(response.status).toBe(200);
      const result = (await response.json()) as { wakeMs: number; refusalMs: number };
      expect(result.wakeMs).toBeLessThan(2_000);
      expect(result).toMatchObject({
        refused: expect.stringContaining("absent-library"),
        brokenCalls: 1,
        recovered: { found: 40, version: 4 },
        unchanged: true,
        restored: { found: 40, version: 2 },
        pinned: { found: 40, version: 2 },
        upgraded: [
          { found: 40, version: 3 },
          { found: 40, version: 3 },
        ],
        duringWake: false,
        answered: true,
        reads: [
          { found: 40, version: 2 },
          { found: 40, version: 2 },
        ],
        metric: ["facet.activation_ms", [expect.any(Number), expect.any(Number), 1], "app"],
      });
      expect(result.refusalMs).toBeLessThan(2_000);
    } finally {
      await runtime.dispose();
    }
  },
);
