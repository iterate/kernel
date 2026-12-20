// Exercise real source production, getCode, SDK open and SQLite storage. A local
// class cannot reproduce a getCode callback stranded outside the input lock.
import { expect, test } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

const worker = `
import { DurableObject } from "cloudflare:workers";
import { FacetHost } from "../itx/src/context/facet-host.ts";
import { keepModulesOfIdentity, moduleIdentityOf } from "./src/context/worker-loader.ts";
export { FacetStorageGuard, LoadedWorkerTail } from "./src/worker.ts";

export class Host extends DurableObject {
  supply(version) {
    this.ctx.storage.kv.put("answered", true);
    if (version === 2) this.startCalls = (this.startCalls ?? 0) + 1;
    if (version === "retired") {
      this.misses = (this.misses ?? 0) + 1;
      throw new Error("app tree removed");
    }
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
    const path = this.otherPath ? "/projects/sample" :
      this.revision && !this.session ? "/rooms/test" : "/agents/test";
    return new FacetHost({
      ctx: this.ctx, deployId:"deploy", iterateContextName:path, path,
      itxEntrypoint: () => this.ctx.exports.default({}),
      keyScopeOf: async () => this.scoped
        ? { scope: "publisher/tree", isCurrent: () => true } : undefined,
      invoke: (expr) => this.env.CTX.getByName("host").supply(expr[1][1]),
      namedWorker: async () => {
        const revision = this.revision ?? 2;
        return {
          vouched: true,
          spec: {
            source: ["itx", ["produce", revision]], cacheKey: "published-" + revision,
            mainModule: this.entry,
            manifest: { generation: revision, modules: { [this.entry ? "config/worker.js" : "worker.js"]: {
              identity: this.ids?.[revision] ?? identity, classes: ["App"],
            } } },
          },
          isCurrent: () => revision === (this.revision ?? 2),
          invoke: async (expr) => this.files(await this.env.CTX.getByName("host").supply(expr[1][1])),
        };
      },
      stream: {coreReducedState:{path,subscriptions:this.subscriptions ?? {},pushes:{},itxExpressionRewriteRules:{}}}, loadedFacetMaterialized:()=>{},
      reconcileAlarm: () => {},
      metrics: (...a) => {
        if (a[0] === "facet.activation_ms") this.metric = a;
        if (a[0] === "facet.loader_ready_ms") this.ready = a;
      }, cause: () => ({chain: "test", depth: 0}), caller: () => ({path})
    });
  }
  started() { this.begun.resolve(); }
  visit() { this.visits++; }
  async freshSibling(ids, spec, localHost, delay = 50) {
    this.revision = 2;
    this.session = true;
    this.ids = ids;
    const host = localHost ?? this.host();
    const owner = !localHost && this.env.CTX.getByName("host");
    // Intercept only this cold load. The callback either belongs to the
    // locked parent itself or needs a response from it before returning.
    const binding = this.env.LOADER;
    const original = binding.get;
    binding.get = (id, code) => {
      binding.get = original;
      return original.call(binding, id, async () => {
        if (owner) await owner.started();
        else this.started();
        await new Promise(resolve => setTimeout(resolve, delay));
        if (owner) await owner.visit();
        return code();
      });
    };
    try {
      const value = await host.callFacetAsPlatform(host.handle("fresh",spec), [["read"]]);
      return { value, id: this.ctx.storage.kv.get("facet:fresh:loader-id") };
    } finally {
      binding.get = original;
    }
  }
  async siblings(loader, spec) {
    this.session = true;
    const first = this.host();
    const prior = ["a", "b"];
    for (const name of prior)
      await first.callFacetAsPlatform(first.handle(name, spec), [["write"]]);
    this.revision = 2;
    const owner = loader.endsWith("-wake") ? this.host() : first;
    if (owner !== first)
      await this.ctx.blockConcurrencyWhile(() => owner.startFacetsTheLastIncarnationRan());

    this.visits = 0;
    this.begun = Promise.withResolvers();
    const peer = loader.includes("-peer");
    const stalled = loader.includes("-stalled");
    const read = name => owner.callFacetAsPlatform(owner.handle(name, spec), [["read"]])
      .catch(error => error.code ?? "rejected");
    const start = Date.now();
    const fresh = peer
      ? this.env.CTX.getByName("other").freshSibling(this.ids, spec, null, stalled ? 750 : 50)
      : this.freshSibling(this.ids, spec, owner);
    await this.begun.promise;
    // Observe completion before letting a slow loader finish its visit.
    // Joining that callback inside the parent lock deadlocks both reads.
    const done = Promise.all(prior.map(read)).then(reads => ({ reads, visitsAtRead: this.visits }));
    const [{ value, id }, { reads, visitsAtRead }] = await Promise.all([fresh, done]);
    const readMs = Date.now()-start;
    const again = await Promise.all(prior.map(read));
    return { value, reads, again, readMs, visitsAtRead, ready: this.ready, visits: this.visits, productions: this.startCalls,
      sameIdentity: !!id && prior.every(n => this.ctx.storage.kv.get("facet:" + n + ":loader-id") === id) };
  }
  async scopedPair(keyed) {
    this.revision = 1;
    this.scoped = true;
    const host = this.host();
    const names = ["first", "second"];
    const id = name => this.ctx.storage.kv.get("facet:" + name + ":loader-id");
    const call = (name, version, method) =>
      host.callFacetAsPlatform(host.handle(name, keyed(version)), [[method]]);
    for (const name of names) await call(name, 1, "write");
    const prior = names.map(id);
    const failed = [];
    const started = Date.now();
    // Two removed exports under one publisher. Re-entering supply() under the
    // input lock costs one entire start watchdog for each replacement.
    for (const name of names)
      failed.push(await call(name, "retired", "read").then(() => "", error => error.message));
    const refusalMs = Date.now() - started;
    const unchanged = names.every((name, i) => prior[i] && id(name) === prior[i]);
    const reads = await Promise.all(names.map(name => call(name, 2, "read")));
    return { refusalMs, failed, misses: this.misses, unchanged, reads, productions: this.startCalls };
  }
  async publishedSibling(spec, keep = false, peer) {
    // Publication knows config/worker.js. The room names worker.js beneath
    // the entry repo and already has a live sibling pinned to version 1.
    this.session = true;
    this.entry = "config/main.js";
    this.files = code => ({
      "package.json": '{"main":"config/main.js"}',
      "config/main.js": "export default {};",
      "config/worker.js": code,
    });
    this.revision = 1;
    this.ids = {};
    const entry = "config/worker.js";
    for (const v of [1, 2]) {
      const files = this.files(this.code(v));
      this.ids[v] = await moduleIdentityOf(files, entry, "test");
      await keepModulesOfIdentity(files, [entry], () => "published");
    }
    const host = this.host();
    const call = (name, method) => host.callFacetAsPlatform(host.handle(name, spec), [[method]]);
    for (const child of ["line", "first", "second"]) await call(child, "write");
    const id = name => this.ctx.storage.kv.get("facet:" + name + ":loader-id");
    const before = id("line");
    host.pin("line", true, keep ? ["first"] : []);
    const quiet = keep && await host.resetUnclaimedLoadedFacets();
    this.revision = 2;
    if (peer) {
      // The first class already served a call from the new publication.
      // The pinned older class cannot vouch for it once it has stopped.
      await call("first", "read");
      if (peer === "retired") await host.resetUnclaimedLoadedFacets();
      this.ready = undefined;
      const second = await call("second", "read");
      return { second, probed: !!this.ready, pinned: await call("line", "read") };
    }
    const reads = await Promise.all(["first", "second", "line"].map(n => call(n, "read")));
    const stayed = id("line") === before;
    const check = (name, revision) =>
      host.runningModuleTag(name) === Number.parseInt(this.ids[revision].slice(4, 16), 16);
    const observation = keep && {
      quiet, lineOld: check("line", 1), peerNew: check("first", 2),
      changed: (await host.resetUnclaimedLoadedFacets()).sort(),
    };
    host.pin("line", false);
    const after = await call("line", "read");
    return {
      ...(keep && { observation, lineNew: check("line", 2) }),
      reads, stayed, after, productions: this.startCalls ?? 0,
      advanced: id("line") !== before && id("line") === id("first") && id("line") === id("second"),
    };
  }
  async repoPublished() {
    const path = "/repos/sample";
    const repoSpec = {
      source: ["itx", ["cd", "/"], "config"],
      mainModule: "stdlib/repo-facet.ts",
      className: "RepoFacet",
    };
    const repoCode = version =>
      'import { RpcTarget } from "cloudflare:workers";' +
      'export class RepoFacet extends RpcTarget {' +
      '  constructor({kv}) { super(); this.kv = kv; }' +
      '  write() { for (let i=0; i<40; i++) this.kv.put("k"+i, "a".repeat(2048)+i); }' +
      '  read() { let found=0; for (let i=0; i<40; i++)' +
      '    if (this.kv.get("k"+i) === "a".repeat(2048)+i) found++;' +
      '    return { found, version: ' + version + ' }; }' +
      '}';
    const repoFiles = version => ({
      "package.json": '{"main":"config/worker.js"}',
      "config/worker.js": "export default {};",
      "stdlib/repo-facet.ts": repoCode(version),
    });
    const ids = {};
    for (const v of [1, 2])
      ids[v] = await moduleIdentityOf(repoFiles(v), "stdlib/repo-facet.ts", "test");
    const subscriptions = {
      "repo-v2": {
        target: ["itx", "facets", ["get", "repo-v2"], "processEventBatch"],
        consumes: [
          "events.iterate.com/repo/create-requested",
          "events.iterate.com/repo/pushed",
          "events.iterate.com/repo/commit-completed",
        ],
        hostedFacet: { name: "repo-v2", ...repoSpec },
      },
    };
    const make = (version, withCallback) => new FacetHost({
      ctx: this.ctx, deployId: "deploy", iterateContextName: path, path,
      itxEntrypoint: () => this.ctx.exports.default({}),
      keyScopeOf: async () => undefined,
      invoke: async () => { throw new Error("unexpected direct invoke"); },
      namedWorker: async () => {
        if (withCallback) await this.env.CTX.getByName("host").supply(version);
        return {
          vouched: true,
          spec: {
            source: ["itx", ["produce", version]], cacheKey: "published-" + version,
            mainModule: "config/worker.js",
            manifest: { generation: version, modules: {
              "stdlib/repo-facet.ts": { identity: ids[version], classes: ["RepoFacet"] },
            } },
          },
          isCurrent: () => true,
          invoke: async () => {
            if (version === 2) this.repoCalls = (this.repoCalls ?? 0) + 1;
            return repoFiles(version);
          },
        };
      },
      stream: { coreReducedState: {
        path, subscriptions, pushes: {},
        itxExpressionRewriteRules: { itx: { match: ["itx"], target: ["itx", ["cd", "/repos"]] } },
        paused: null,
      } },
      loadedFacetMaterialized: () => {},
      reconcileAlarm: () => {},
      metrics: (...a) => {
        if (a[0] === "facet.activation_ms") this.metric = a;
        if (a[0] === "facet.loader_ready_ms") this.ready = a;
      },
      cause: () => ({ chain: "test", depth: 0 }), caller: () => ({ path }),
    });
    const first = make(1, false);
    await first.callFacetAsPlatform(first.handle("repo-v2", repoSpec), [["write"]]);
    // Also install a sibling user processor to verify only repo-v2 is deferred.
    const siblingSpec = { source: this.files(this.code(1)), className: "App" };
    await first.callFacetAsPlatform(first.handle("custom", siblingSpec), [["write"]]);
    const second = make(2, true);
    const at = Date.now();
    await this.ctx.blockConcurrencyWhile(() => second.startFacetsTheLastIncarnationRan());
    const wakeMs = Date.now() - at;
    const duringWake = !!this.ctx.storage.kv.get("answered");
    this.ctx.storage.kv.put("other", 5);
    await this.ctx.storage.sync();
    const reads = await Promise.all([1, 2].map(() => second.callFacetAsPlatform("repo-v2", [["read"]])));
    const readMs = Date.now() - at;
    const siblingRead = await second.callFacetAsPlatform("custom", [["read"]]);
    const quiet = await second.resetUnclaimedLoadedFacets();
    const afterQuiet = await second.callFacetAsPlatform("repo-v2", [["read"]]);
    return {
      wakeMs, readMs, duringWake, answered: !!this.ctx.storage.kv.get("answered"),
      reads, siblingRead, quiet: quiet.sort(), afterQuiet, productions: this.repoCalls ?? 0,
      ready: this.ready, metric: this.metric,
    };
  }
  async run(loader) {
    if (loader === "repo-published") return this.repoPublished();
    this.otherPath = loader.startsWith("hosted-");
    const named = loader === "published" || loader === "hosted-published" || loader === "hosted-prior-published";
    const updating = loader.startsWith("live-");
    this.session = loader === "live-pinned";
    const keyed = version => ({
      source: ["itx",["produce", version]], cacheKey: "version-" + version, className: "App"
    });
    if (loader === "scoped-pair") return this.scopedPair(keyed);
    const published = {
      source: ["itx", ["cd", "/"], "config"], mainModule: "worker.js", className: "App"
    };
    if (loader === "open-peer") return this.publishedSibling(published, false, "open");
    if (loader === "retired-peer") return this.publishedSibling(published, false, "retired");
    if (loader === "published-sibling") return this.publishedSibling(published);
    if (loader === "warm-sibling") return this.publishedSibling(published, true);
    if (updating || loader.startsWith("siblings-")) {
      this.revision = 1;
      this.ids = {};
      for (const v of [1, 2])
        this.ids[v] = await moduleIdentityOf(this.files(this.code(v)), "worker.js", "test");
    }
    if (loader.startsWith("siblings-")) return this.siblings(loader, published);
    const first = this.host();
    const spec = loader === "live-published" || this.session ? published : {source:this.files(this.code(1)),className:"App"};
    await first.callFacetAsPlatform(first.handle("app",spec),[["write"]]);
    if (updating) {
      this.revision = 2;
      const start = Date.now();
      const handle = first.handle("app",published);
      let pinned;
      if (this.session) {
        first.pin("app", true);
        pinned = await first.callFacetAsPlatform(handle, [["read"]]);
        first.pin("app", false);
      }
      const reads = await Promise.all(Array.from({length:20}, () =>
        first.callFacetAsPlatform(handle,[["read"]]).catch(e=>e.code??"rejected")));
      return {readMs: Date.now() - start, reads, pinned, productions: this.startCalls ?? 0};
    }
    const agent = loader.startsWith("hosted-prior-") ? {
      source: ["itx", ["cd", "/"], "repos", ["get", "/repos/stdlib"],
        ["modules", { dir: "agent", commitOid: "b".repeat(40) }]],
      cacheKey: "agent:" + "a".repeat(24), mainModule: "facets.ts",
    } : published;
    if (this.otherPath) this.subscriptions = { agent: {
      target: ["itx","facets",["get","agent"],"processEventBatch"],
      consumes: ["events.iterate.com/agent/context-added"],
      hostedFacet: { ...agent, name:"agent", className:"AgentFacet" },
    } };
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
    const readMs = Date.now()-at;
    const productions = this.startCalls;
    const metric = this.metric, ready = this.ready;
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
    return { wakeMs, readMs, productions, duringWake, reads, answered:this.ctx.storage.kv.get("answered"), metric, ready,
      refused, refusalMs, brokenCalls, unchanged, restored, pinned, upgraded, recovered };
  }
}
export default {
  async fetch(req, env) {
    return Response.json(await env.CTX.getByName("host").run(new URL(req.url).pathname.slice(1)));
  }
};
`;

test.each([
  "published-sibling",
  "open-peer",
  "retired-peer",
  "warm-sibling",
  "scoped-pair",
  "live-published",
  "live-export",
  "live-pinned",
  "keyed",
  "published",
  "hosted-keyed",
  "hosted-published",
  "hosted-prior-keyed",
  "hosted-prior-published",
  "repo-published",
  "siblings-wake",
  "siblings-live",
  "siblings-peer-live",
  "siblings-peer-wake",
  "siblings-peer-stalled-wake",
])(
  "a new %s loader can call its host and preserve stored rows",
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
      const result = (await response.json()) as {
        wakeMs: number;
        readMs: number;
        refusalMs: number;
      };
      if (loader === "repo-published") {
        expect(result.wakeMs).toBeLessThan(2_000);
        expect(result.readMs).toBeLessThan(2_000);
        expect(result).toMatchObject({
          duringWake: false,
          answered: true,
          productions: 1,
          reads: [
            { found: 40, version: 2 },
            { found: 40, version: 2 },
          ],
          siblingRead: { found: 40, version: 1 },
          quiet: ["custom", "repo-v2"],
          afterQuiet: { found: 40, version: 2 },
          ready: ["facet.loader_ready_ms", [expect.any(Number), expect.any(Number)], "repo-v2"],
          metric: [
            "facet.activation_ms",
            [expect.any(Number), expect.any(Number), 1, expect.any(Number), expect.any(Number), expect.any(Number), -1, 0, 0, 0, 0],
            "repo-v2",
          ],
        });
        return;
      }
      if (loader === "open-peer" || loader === "retired-peer") {
        expect(result).toEqual({
          second: { found: 40, version: 2 },
          probed: loader === "retired-peer",
          pinned: { found: 40, version: 1 },
        });
        return;
      }
      if (loader === "published-sibling" || loader === "warm-sibling") {
        const live = { found: 40, version: 2 };
        expect(result).toEqual({
          ...(loader === "warm-sibling" && {
            observation: { quiet: ["second"], lineOld: true, peerNew: true, changed: ["first", "second"] },
            lineNew: true,
          }),
          productions: 0, stayed: true, advanced: true,
          reads: [live, live, { found: 40, version: 1 }],
          after: live,
        });
        return;
      }
      if (loader === "scoped-pair") {
        expect(result.refusalMs).toBeLessThan(2_000);
        expect(result).toMatchObject({
          failed: [expect.stringContaining("app tree removed"), expect.stringContaining("app tree removed")],
          misses: 2,
          unchanged: true,
          reads: Array(2).fill({ found: 40, version: 2 }),
          productions: 1,
        });
        return;
      }
      if (loader.startsWith("siblings-")) {
        const prior = { found: 40, version: 2 };
        expect(result).toMatchObject({
          productions: 1,
          value: { found: 0, version: 2 },
          reads: [prior, prior],
          again: [prior, prior],
          sameIdentity: true,
          visits: loader.includes("-peer") ? 1 : 0,
        });
        if (loader.includes("-stalled")) {
          expect(result).toMatchObject({
            visitsAtRead: 0,
            ready: ["facet.loader_ready_ms", [expect.any(Number), 1], expect.any(String)],
          });
          expect(result.readMs).toBeLessThan(1_900);
        } else expect(result.readMs).toBeLessThan(1_000);
        return;
      }
      if (loader.startsWith("live-")) {
        if (loader === "live-pinned")
          expect(result).toMatchObject({ pinned: { found: 40, version: 1 } });
        expect(result.readMs).toBeLessThan(2_000);
        expect(result).toMatchObject({
          productions: 1,
          reads: Array(20).fill({ found: 40, version: 2 }),
        });
        return;
      }
      expect(result.wakeMs).toBeLessThan(2_000);
      expect(result.readMs).toBeLessThan(2_000);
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
        productions: 1,
        duringWake: false,
        answered: true,
        reads: [
          { found: 40, version: 2 },
          { found: 40, version: 2 },
        ],
        ready: ["facet.loader_ready_ms", [expect.any(Number), expect.any(Number)], "app"],
        metric: [
          "facet.activation_ms",
          [expect.any(Number), expect.any(Number), 1, expect.any(Number), expect.any(Number), expect.any(Number), -1, 0, 0, 0, 0],
          "app",
        ],
      });
      expect(result.refusalMs).toBeLessThan(2_000);
    } finally {
      await runtime.dispose();
    }
  },
);
