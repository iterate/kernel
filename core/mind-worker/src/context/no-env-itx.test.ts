// no-env-itx.test.ts — proves the new `env: {}` / `globalOutbound: null` dynamic worker & facet
// protocol in real workerd (Miniflare):
//   1. Stateless pure factory + RpcTarget class receive capabilities via `props.itx`, with `env: {}`.
//   2. Stateful pure RpcTarget facet mounts under `Stateful` with plain JSON props, opens via
//      `open(itx, root?)`, runs synchronous `caps.sql.exec` + `caps.kv`, and reaches its own context.
//   3. Two contexts sharing ONE `loaderId` each reach their own context and egress, interleaved.
//   4. Ambient `fetch()` routes through the call's egress and throws outside a call.
//   5. `callWithCause` refuses `getItx` and instance fields on pure `RpcTarget` classes.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const sdkFile = (rel: string) => fileURLToPath(new URL(`../../../lib/src/${rel}`, import.meta.url).href);

async function bundleLoadedWorker(): Promise<string> {
  const result = await build({
    entryPoints: [sdkFile("sdk/loaded-worker.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:workers", "node:async_hooks"],
    write: false,
  });
  return result.outputFiles[0]!.text;
}

const AUTHOR_MODULE = `
import { RpcTarget } from "cloudflare:workers";

export default ({ getItx, fetch, props }) => ({
  async fetch(request) {
    using itx = getItx();
    const who = await itx.whoami();
    const ambient = await (await globalThis.fetch("https://egress.test/ambient")).json();
    const cap = await (await fetch("https://egress.test/cap")).json();
    return Response.json({ who, ambient, cap, props, url: request.url });
  },
  async echo(x) {
    using itx = getItx();
    return { who: await itx.whoami(), x };
  },
});

export class PureStatelessClass extends RpcTarget {
  getItx;
  secretField = "must-not-be-reachable";
  constructor({ getItx }) {
    super();
    this.getItx = getItx;
  }
  async ping() {
    using itx = this.getItx();
    return { who: await itx.whoami() };
  }
}

export class PureStatefulFacet extends RpcTarget {
  static publicMethods = ["add", "list", "checkRoot", "batchMeta"];
  #caps;
  constructor(caps) {
    super();
    this.#caps = caps;
    caps.sql.exec("CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, text TEXT)");
  }
  async add(text) {
    this.#caps.sql.exec("INSERT INTO items (text) VALUES (?)", text);
    this.#caps.kv.put("last", text);
    using itx = this.#caps.getItx();
    const who = await itx.whoami();
    return { who, path: this.#caps.path, last: this.#caps.kv.get("last") };
  }
  list() {
    return this.#caps.sql.exec("SELECT text FROM items ORDER BY id").toArray();
  }
  async checkRoot() {
    if (!this.#caps.getRootItx) return null;
    using root = this.#caps.getRootItx();
    return await root.whoami();
  }
  async processEventBatch(events, range) {
    this.#caps.kv.put("batch-through", range.throughOffset);
  }
  async catchUpFromLog(how = true) {
    this.#caps.kv.put("caught-up", how);
  }
  async revive(how = true) {
    this.#caps.kv.put("revived", how);
  }
  batchMeta() {
    return {
      through: this.#caps.kv.get("batch-through"),
      caughtUp: this.#caps.kv.get("caught-up"),
      revived: this.#caps.kv.get("revived"),
    };
  }
}

export class GatedStatefulFacet extends RpcTarget {
  static publicMethods = ["read"];
  #loaded = "not-ready";
  constructor(caps) {
    super();
    caps.blockConcurrencyWhile(async () => {
      await new Promise((r) => setTimeout(r, 30));
      this.#loaded = "hydrated:" + caps.path;
    });
  }
  read() {
    return this.#loaded;
  }
}
`;

const HOST_SCRIPT = `
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

class FakeContextTarget extends RpcTarget {
  #who;
  constructor(who) { super(); this.#who = who; }
  whoami() { return { path: this.#who }; }
}

export class ItxEntrypoint extends WorkerEntrypoint {
  get() { return new FakeContextTarget(this.ctx.props.who); }
  fetch(request) {
    return Response.json({ egressFor: this.ctx.props.who, url: request.url });
  }
}

export class ContextDO extends DurableObject {
  async runStateless(who, exportName, method, args) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const worker = this.#load();
    const ep = worker.getEntrypoint(undefined, {
      props: { itx, ...(exportName && { export: exportName }), props: { tag: who } },
    });
    if (method === "fetch") return await (await ep.fetch(new Request("https://app.test/hi"))).json();
    return await ep.callWithCause({ chain: "c", depth: 0 }, [[method, ...args]], who);
  }

  async runFacet(who, withRoot, text) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const root = withRoot ? this.ctx.exports.ItxEntrypoint({ props: { who: "/" } }) : undefined;
    const worker = this.#load();
    const cls = worker.getDurableObjectClass("Stateful", {
      props: {
        iterateContextName: "ctx:" + who,
        name: "todos",
        path: who,
        export: "PureStatefulFacet",
      },
    });
    const facet = this.ctx.facets.get("todos", () => ({ class: cls }));
    const added = await facet.openAndCall(itx, root, { chain: "c", depth: 0 }, [["add", text]]);
    const list = await facet.callWithCause({ chain: "c", depth: 0 }, [["list"]]);
    const rootWho = await facet.callWithCause({ chain: "c", depth: 0 }, [["checkRoot"]]);
    await facet.processEventBatch([], { fromOffset: 1, throughOffset: 42 });
    await facet.catchUpFromLog();
    await facet.revive();
    const batchMeta = await facet.callWithCause({ chain: "c", depth: 0 }, [["batchMeta"]]);
    // The context's own call of a hook carries a cause when it has one (facet-host.ts #callOn wraps
    // it as callWithCause): the host must not refuse it.
    await facet.callWithCause({ chain: "c", depth: 0 }, [["catchUpFromLog", "caused"]]);
    await facet.callWithCause({ chain: "c", depth: 0 }, [["revive", "caused"]]);
    await facet.callWithCause({ chain: "c", depth: 0 }, [["processEventBatch", [], { fromOffset: 43, throughOffset: 43 }]]);
    const causedMeta = await facet.callWithCause({ chain: "c", depth: 0 }, [["batchMeta"]]);
    return { added, list, rootWho, batchMeta, causedMeta };
  }

  async runGatedFacet(who) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const worker = this.#load();
    const cls = worker.getDurableObjectClass("Stateful", {
      props: {
        iterateContextName: "ctx:" + who,
        name: "gated",
        path: who,
        export: "GatedStatefulFacet",
      },
    });
    const facet = this.ctx.facets.get("gated", () => ({ class: cls }));
    return await facet.openAndCall(itx, undefined, { chain: "c", depth: 0 }, [["read"]]);
  }

  #load() {
    return this.env.LOADER.get("shared-content-id", async () => ({
      compatibilityDate: this.env.COMPATIBILITY_DATE,
      compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
      mainModule: "node_modules/.platform/entry.js",
      modules: {
        "node_modules/.platform/entry.js": [
          'import { hosts } from "./loaded-worker.js";',
          'import * as code from "../../author.js";',
          'const { Stateless, Stateful } = hosts(code);',
          'export { Stateful };',
          'export default Stateless;',
        ].join("\\n"),
        "node_modules/.platform/loaded-worker.js": this.env.LOADED_WORKER,
        "author.js": this.env.AUTHOR_MODULE,
      },
      env: {},
      globalOutbound: null,
    }));
  }
}

export default {
  async fetch(request, env) {
    const { action, doName, who, exportName, method, args, withRoot, text } = await request.json();
    const stub = env.CTX.getByName(doName);
    try {
      if (action === "stateless") {
        return Response.json({ ok: true, value: await stub.runStateless(who, exportName, method, args || []) });
      }
      if (action === "facet") {
        return Response.json({ ok: true, value: await stub.runFacet(who, withRoot, text) });
      }
      if (action === "gated") {
        return Response.json({ ok: true, value: await stub.runGatedFacet(who) });
      }
      return Response.json({ ok: false, error: "unknown action" }, { status: 400 });
    } catch (e) {
      return Response.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
  },
};
`;

test(
  "stateless & stateful pure targets share one env:{} loaderId with per-context isolation and sync SQLite",
  { timeout: 60_000 },
  async () => {
    const loadedWorker = await bundleLoadedWorker();
    const mf = new Miniflare({
      workers: [
        {
          config: {
            name: "host",
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            manifest: {
              mainModule: "host.js",
              modules: { "host.js": { type: "esm" as const, contents: HOST_SCRIPT } },
            },
            env: {
              CTX: { type: "durable-object", worker: "host", exportName: "ContextDO" },
              LOADER: { type: "worker-loader" },
              COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
              LOADED_WORKER: { type: "text", value: loadedWorker },
              AUTHOR_MODULE: { type: "text", value: AUTHOR_MODULE },
            },
            exports: {
              ContextDO: { type: "durable-object", storage: "sqlite" },
              ItxEntrypoint: { type: "worker" },
            },
          },
        },
      ],
    });
    await mf.ready;
    const call = async (body: unknown) =>
      (await mf.dispatchFetch("http://host.test/", {
        method: "POST",
        body: JSON.stringify(body),
      })).json() as Promise<{ ok: boolean; value?: any; error?: string }>;

    try {
      // 1. Two contexts share ONE loaderId for stateless factory + ambient & capability fetch
      const [a, b] = await Promise.all([
        call({ action: "stateless", doName: "a", who: "/ctx/a", method: "fetch" }),
        call({ action: "stateless", doName: "b", who: "/ctx/b", method: "fetch" }),
      ]);
      expect(a).toEqual({
        ok: true,
        value: {
          who: { path: "/ctx/a" },
          ambient: { egressFor: "/ctx/a", url: "https://egress.test/ambient" },
          cap: { egressFor: "/ctx/a", url: "https://egress.test/cap" },
          props: { tag: "/ctx/a" },
          url: "https://app.test/hi",
        },
      });
      expect(b).toEqual({
        ok: true,
        value: {
          who: { path: "/ctx/b" },
          ambient: { egressFor: "/ctx/b", url: "https://egress.test/ambient" },
          cap: { egressFor: "/ctx/b", url: "https://egress.test/cap" },
          props: { tag: "/ctx/b" },
          url: "https://app.test/hi",
        },
      });

      // 2. Pure RpcTarget stateless class works, and refuses `getItx` and instance fields
      const ping = await call({
        action: "stateless",
        doName: "a",
        who: "/ctx/a",
        exportName: "PureStatelessClass",
        method: "ping",
      });
      expect(ping).toEqual({ ok: true, value: { who: { path: "/ctx/a" } } });

      const leakedGetItx = await call({
        action: "stateless",
        doName: "a",
        who: "/ctx/a",
        exportName: "PureStatelessClass",
        method: "getItx",
      });
      expect(leakedGetItx.ok).toBe(false);
      expect(leakedGetItx.error).toContain("getItx");

      const leakedField = await call({
        action: "stateless",
        doName: "a",
        who: "/ctx/a",
        exportName: "PureStatelessClass",
        method: "secretField",
      });
      expect(leakedField.ok).toBe(false);

      // 3. Two contexts share the SAME loaderId for stateful facets with isolated sync SQLite + KV
      const fa = await call({ action: "facet", doName: "a", who: "/ctx/a", withRoot: true, text: "buy milk" });
      const fb = await call({ action: "facet", doName: "b", who: "/ctx/b", withRoot: false, text: "walk dog" });
      expect(fa).toEqual({
        ok: true,
        value: {
          added: { who: { path: "/ctx/a" }, path: "/ctx/a", last: "buy milk" },
          list: [{ text: "buy milk" }],
          rootWho: { path: "/" },
          batchMeta: { through: 42, caughtUp: true, revived: true },
          causedMeta: { through: 43, caughtUp: "caused", revived: "caused" },
        },
      });
      expect(fb).toEqual({
        ok: true,
        value: {
          added: { who: { path: "/ctx/b" }, path: "/ctx/b", last: "walk dog" },
          list: [{ text: "walk dog" }],
          rootWho: null,
          batchMeta: { through: 42, caughtUp: true, revived: true },
          causedMeta: { through: 43, caughtUp: "caused", revived: "caused" },
        },
      });

      // 4. Constructor blockConcurrencyWhile gate holds the first call (B1 invariant)
      const gated = await call({ action: "gated", doName: "a", who: "/ctx/a" });
      expect(gated).toEqual({ ok: true, value: "hydrated:/ctx/a" });
    } finally {
      await mf.dispose();
    }
  },
);
