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
import { unwrapThrownAnswer } from "iterate/lib";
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

class NarrowedGuestMind extends RpcTarget {
  #person;
  #itx;
  constructor(person, itx) {
    super();
    this.#person = person;
    this.#itx = itx;
  }
  whoami() {
    return { path: "/", person: this.#person.person, ticket: this.#person.ticket };
  }
  async readAllowed(path) {
    if (path !== this.#person.ticket?.path) {
      throw new Error("FORBIDDEN path: " + path);
    }
    return await this.#itx.readFor(path);
  }
  async subscribe(cb) {
    const kept = typeof cb?.dup === "function" ? cb.dup() : cb;
    try {
      return await this.#itx.subscribe(kept);
    } finally {
      if (kept !== cb) kept?.[Symbol.dispose]?.();
    }
  }
  [Symbol.dispose]() {
    this.#itx?.[Symbol.dispose]?.();
  }
}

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
  forPerson(person, itx) {
    if (person?.member) return itx;
    if (person?.ticket?.path) return new NarrowedGuestMind(person, itx);
    return null;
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
  boom() {
    throw new TypeError("bad input");
  }
}

export class PureStatefulFacet extends RpcTarget {
  static publicMethods = ["add", "list", "checkRoot", "batchMeta"];
  #caps;
  #kept = {};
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
    // Platform calls catchUpFromLog and revive through callWithCause (regression for c061ac9)
    await facet.callWithCause({ chain: "c", depth: 0 }, [["catchUpFromLog"]]);
    await facet.callWithCause({ chain: "c", depth: 0 }, [["revive"]]);
    const batchMeta = await facet.callWithCause({ chain: "c", depth: 0 }, [["batchMeta"]]);
    // The context's own call of a hook carries a cause when it has one (facet-host.ts #callOn wraps
    // it as callWithCause): the host must not refuse it.
    await facet.callWithCause({ chain: "c", depth: 0 }, [["catchUpFromLog", "caused"]]);
    await facet.callWithCause({ chain: "c", depth: 0 }, [["revive", "caused"]]);
    await facet.callWithCause({ chain: "c", depth: 0 }, [["processEventBatch", [], { fromOffset: 43, throughOffset: 43 }]]);
    const causedMeta = await facet.callWithCause({ chain: "c", depth: 0 }, [["batchMeta"]]);
    return { added, list, rootWho, batchMeta, causedMeta };
  }

  async runOpenPerson(who) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const worker = this.#load();
    const ep = worker.getEntrypoint(undefined, { props: { itx } });

    const makeSessionMind = (label) => {
      const subs = [];
      let disposed = 0;
      return new (class FakeSessionMind extends RpcTarget {
        whoami() { return { path: "/", label }; }
        readFor(path) { return { label, path, events: [1, 2] }; }
        subscribe(cb) {
          const retained = cb.dup();
          subs.push(retained);
          return new (class Sub extends RpcTarget {
            [Symbol.dispose]() {
              disposed += 1;
              retained[Symbol.dispose]?.();
            }
          })();
        }
        push(ev) { return Promise.all(subs.map((fn) => fn(ev))); }
        stats() { return { subs: subs.length, disposed }; }
        [Symbol.dispose]() { disposed += 100; }
      })();
    };

    // 1. Member gets full session itx stub back directly
    const memberRoot = makeSessionMind("member:jonas");
    const memberApi = await ep.openPerson({ person: { userId: "u1", email: "j@x", name: "Jonas", method: "passkey" }, member: true, via: "meet.test" }, memberRoot);
    const memberWho = await memberApi.whoami();
    const memberRead = await memberApi.readFor("/agents/secret");
    memberApi[Symbol.dispose]?.();

    // 2. Ticket guest gets attenuated NarrowedGuestMind RpcTarget with live push + teardown
    const guestRoot = makeSessionMind("guest:tkt_1");
    const guestApi = await ep.openPerson(
      { person: { userId: "guest:tkt_1:a", email: "", name: "Ada", method: "guest" }, member: false, via: "meet.test", ticket: { id: "tkt_1", path: "/agents/meet/r1", createdBy: "u1" } },
      guestRoot,
    );
    const guestWho = await guestApi.whoami();
    const guestAllowed = await guestApi.readAllowed("/agents/meet/r1");
    let guestBlocked = false;
    try { await guestApi.readAllowed("/agents/secret"); } catch { guestBlocked = true; }
    const pushed = [];
    const sub = await guestApi.subscribe((ev) => { pushed.push(ev); });
    await guestRoot.push("live-ev-1");
    sub[Symbol.dispose]?.();
    await new Promise((r) => setTimeout(r, 25));
    const guestStatsAfterSubDispose = guestRoot.stats();
    guestApi[Symbol.dispose]?.();

    // 3. Anonymous (forPerson returns null) is refused cleanly as thrown answer
    const anonRoot = makeSessionMind("anon");
    const anonAnswer = await ep.openPerson({ person: null, member: false, via: null }, anonRoot);

    return {
      memberWho,
      memberRead,
      guestWho,
      guestAllowed,
      guestBlocked,
      pushed,
      guestStatsAfterSubDispose,
      anonAnswer,
    };
  }

  async runOpenNull(who) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const worker = this.#load();
    const cls = worker.getDurableObjectClass("Stateful", {
      props: {
        iterateContextName: "ctx:" + who,
        name: "open-null",
        path: who,
        export: "PureStatefulFacet",
      },
    });
    const facet = this.ctx.facets.get("open-null", () => ({ class: cls }));
    await facet.open(itx);
    await facet.open(null);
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
    // Two concurrent openAndCall calls must BOTH wait for constructor blockConcurrencyWhile
    const [first, second] = await Promise.all([
      facet.openAndCall(itx, undefined, { chain: "c", depth: 0 }, [["read"]]),
      facet.openAndCall(itx, undefined, { chain: "c", depth: 0 }, [["read"]]),
    ]);
    return { first, second };
  }

  async runMidFlightCodeChange(who) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const v1 = this.#loadVersion("v1", "export default () => ({ async ver() { await new Promise((r) => setTimeout(r, 25)); return 'v1'; } });");
    const v2 = this.#loadVersion("v2", "export default () => ({ async ver() { return 'v2'; } });");
    const ep1 = v1.getEntrypoint(undefined, { props: { itx } });
    const ep2 = v2.getEntrypoint(undefined, { props: { itx } });
    // Start v1 in-flight, immediately call v2 while v1 is still running
    const p1 = ep1.callWithCause({ chain: "c1", depth: 0 }, [["ver"]], who);
    const r2 = await ep2.callWithCause({ chain: "c2", depth: 0 }, [["ver"]], who);
    const r1 = await p1;
    return { r1, r2 };
  }

  async runFacetNotOpenedRecovery(who) {
    const itx = this.ctx.exports.ItxEntrypoint({ props: { who } });
    const worker = this.#load();
    const cls = worker.getDurableObjectClass("Stateful", {
      props: {
        iterateContextName: "ctx:" + who,
        name: "unopened-recovery",
        path: who,
        export: "GatedStatefulFacet",
      },
    });
    const facet = this.ctx.facets.get("unopened-recovery", () => ({ class: cls }));
    let firstError = null;
    try {
      await facet.callWithCause({ chain: "c", depth: 0 }, [["read"]]);
    } catch (e) {
      firstError = e instanceof Error ? e.message : String(e);
    }
    const recovered = await facet.openAndCall(itx, undefined, { chain: "c", depth: 0 }, [["read"]]);
    return { firstError, recovered };
  }

  #loadVersion(versionId, authorSource) {
    return this.env.LOADER.get("version-" + versionId, async () => ({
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
        "author.js": authorSource,
      },
      env: {},
      globalOutbound: null,
    }));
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
      if (action === "open-person") {
        return Response.json({ ok: true, value: await stub.runOpenPerson(who) });
      }
      if (action === "open-null") {
        await stub.runOpenNull(who);
        return Response.json({ ok: true });
      }
      if (action === "mid-flight-code-change") {
        return Response.json({ ok: true, value: await stub.runMidFlightCodeChange(who) });
      }
      if (action === "facet-not-opened-recovery") {
        return Response.json({ ok: true, value: await stub.runFacetNotOpenedRecovery(who) });
      }
      return Response.json({ ok: false, error: "unknown action" }, { status: 400 });
    } catch (e) {
      return Response.json(
        { ok: false, error: e instanceof Error ? e.message : String(e), code: e?.code },
        { status: 500 },
      );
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
      expect(leakedGetItx.ok).toBe(true);
      expect(unwrapThrownAnswer(leakedGetItx.value)?.error).toMatchObject({
        code: "NOT_A_METHOD",
        remote: true,
        message: expect.stringContaining("getItx"),
      });

      const leakedField = await call({
        action: "stateless",
        doName: "a",
        who: "/ctx/a",
        exportName: "PureStatelessClass",
        method: "secretField",
      });
      expect(leakedField.ok).toBe(true);
      expect((unwrapThrownAnswer(leakedField.value)?.error as Error).message).toContain(
        "is no method Workers RPC would reach",
      );

      const boom = await call({
        action: "stateless",
        doName: "a",
        who: "/ctx/a",
        exportName: "PureStatelessClass",
        method: "boom",
      });
      expect(boom.ok).toBe(true);
      const boomErr = unwrapThrownAnswer(boom.value)?.error as Error & { remote?: boolean };
      expect(boomErr).toBeInstanceOf(TypeError);
      expect(boomErr).toMatchObject({ message: "bad input", remote: true });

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

      // 4. Constructor blockConcurrencyWhile gate holds ALL concurrent openAndCall calls (Carbon race fix)
      const gated = await call({ action: "gated", doName: "a", who: "/ctx/a" });
      expect(gated).toEqual({
        ok: true,
        value: { first: "hydrated:/ctx/a", second: "hydrated:/ctx/a" },
      });

      // 5. Stateless.openPerson: ONE attenuation hook returning live RpcStub / RpcTarget with teardown
      const opened = await call({ action: "open-person", doName: "a", who: "/ctx/a" });
      expect(opened.ok).toBe(true);
      expect(opened.value).toMatchObject({
        memberWho: { path: "/", label: "member:jonas" },
        memberRead: { label: "member:jonas", path: "/agents/secret", events: [1, 2] },
        guestWho: {
          path: "/",
          person: { userId: "guest:tkt_1:a", name: "Ada", method: "guest" },
          ticket: { id: "tkt_1", path: "/agents/meet/r1", createdBy: "u1" },
        },
        guestAllowed: { label: "guest:tkt_1", path: "/agents/meet/r1", events: [1, 2] },
        guestBlocked: true,
        pushed: ["live-ev-1"],
        guestStatsAfterSubDispose: { subs: 1, disposed: 1 },
      });
      expect(unwrapThrownAnswer(opened.value.anonAnswer)?.error).toMatchObject({
        code: "FORBIDDEN",
      });

      // open(null) cannot un-open a facet
      const openNull = await call({ action: "open-null", doName: "a", who: "/ctx/a" });
      expect(openNull.ok).toBe(false);
      expect(openNull.error).toContain("open requires an ItxEntrypoint");

      // 6. Mid-flight code publish (v1 in flight while v2 starts) finishes both cleanly
      const midFlight = await call({ action: "mid-flight-code-change", doName: "a", who: "/ctx/a" });
      expect(midFlight).toEqual({ ok: true, value: { r1: "v1", r2: "v2" } });

      // 8. Unopened facet throws FACET_NOT_OPENED, then openAndCall recovers cleanly with init gate
      const recovery = await call({ action: "facet-not-opened-recovery", doName: "a", who: "/ctx/a" });
      expect(recovery.ok).toBe(true);
      expect(recovery.value.firstError).toContain("FACET_NOT_OPENED");
      expect(recovery.value.recovered).toBe("hydrated:/ctx/a");
    } finally {
      await mf.dispose();
    }
  },
);

test(
  "loaded facet DO holds capnweb WebSocket across RPCs, pipelines InvokeHandle, and refuses guarded steps",
  { timeout: 30_000 },
  async () => {
    const platform = (await import("../generated/platform-modules.js")).default as {
      modules: Record<string, string>;
    };
    const hostScript = `
      import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
      import { RpcTarget, newWebSocketRpcSession } from "./node_modules/capnweb.js";

      const PLATFORM = ${JSON.stringify(platform.modules)};
      const AUTHOR = \`
        import { RpcTarget } from "cloudflare:workers";
        import { newWebSocketRpcSession } from "./node_modules/capnweb.js";
        import { InvokeHandle, walkStepsOnRpcStub } from "./node_modules/iterate/expression.js";

        export class CapnwebTestFacet extends RpcTarget {
          #caps;
          #session;
          constructor(caps) { super(); this.#caps = caps; }
          self() { return this; }
          processMindEvent() { return "LEAKED"; }
          openShare() { return "LEAKED"; }
          deliverEvent() { return "LEAKED"; }
          processEvent() { return "LEAKED"; }
          mcpCall() { return "LEAKED"; }
          fetchAsVisitor() { return "LEAKED"; }
          async connect(url) {
            if (!this.#session) {
              const res = await this.#caps.fetch(new Request(url.replace(/^wss?:/, "https:"), { headers: { upgrade: "websocket" } }));
              res.webSocket.accept();
              this.#session = newWebSocketRpcSession(res.webSocket);
            }
            const stub = this.#session;
            return new InvokeHandle((steps) => walkStepsOnRpcStub(stub, steps), { takesTheRest: true });
          }
        }
      \`;
      const ENTRY = \`
        import { hosts } from "./node_modules/.platform/loaded-worker.js";
        import * as mod from "./author.js";
        const { Stateless, Stateful } = hosts(mod);
        export { Stateful };
        export default Stateless;
      \`;

      class PeerChild extends RpcTarget {
        greet(who) { return "hello " + who; }
      }
      class PeerMain extends RpcTarget {
        get nested() { return new PeerChild(); }
      }

      let dials = 0;
      export class FakeItx extends WorkerEntrypoint {
        get() { return {}; }
        async fetch(request) {
          if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
            dials += 1;
            const pair = new WebSocketPair();
            pair[1].accept();
            newWebSocketRpcSession(pair[1], new PeerMain());
            return new Response(null, { status: 101, webSocket: pair[0] });
          }
          return new Response("ok");
        }
      }

      export class ParentDO extends DurableObject {
        async run() {
          const worker = this.env.LOADER.get("capnweb-facet-proof", async () => ({
            compatibilityDate: "${COMPATIBILITY_DATE}",
            compatibilityFlags: ["nodejs_als"],
            mainModule: "entry.js",
            modules: { ...PLATFORM, "author.js": AUTHOR, "entry.js": ENTRY },
            env: {},
            globalOutbound: null,
          }));
          const cls = worker.getDurableObjectClass("Stateful", {
            props: { iterateContextName: "/", name: "capnweb", path: "/", export: "CapnwebTestFacet" },
          });
          const facet = this.ctx.facets.get("capnweb", () => ({ class: cls }));
          const itx = this.ctx.exports.FakeItx({ props: {} });
          const first = await facet.openAndCall(itx, undefined, { chain: "c", depth: 0 }, [["connect", "wss://peer.test"], "nested", ["greet", "workerd"]]);
          const second = await facet.callWithCause({ chain: "c", depth: 0 }, [["connect", "wss://peer.test"], "nested", ["greet", "again"]]);
          const handle = await facet.callWithCause({ chain: "c", depth: 0 }, [["connect", "wss://peer.test"]]);
          const handleIsStub = typeof handle === "function" || (typeof handle === "object" && handle !== null);
          handle?.[Symbol.dispose]?.();
          const refused = {};
          for (const method of ["processMindEvent", "openShare", "deliverEvent", "processEvent", "mcpCall", "fetchAsVisitor"]) {
            try {
              await facet.callWithCause({ chain: "c", depth: 0 }, [["self"], [method]]);
              refused[method] = "ALLOWED";
            } catch (e) {
              refused[method] = String(e?.message || e);
            }
          }
          return { first, second, dials, handleIsStub, refused };
        }
      }

      export default {
        async fetch(_req, env) {
          const id = env.PARENT.idFromName("root");
          return Response.json(await env.PARENT.get(id).run());
        },
      };
    `;

    const mf = new Miniflare({
      workers: [
        {
          config: {
            name: "host",
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            manifest: {
              mainModule: "host.js",
              modules: {
                "host.js": { type: "esm" as const, contents: hostScript },
                ...Object.fromEntries(
                  Object.entries(platform.modules).map(([p, contents]) => [
                    p,
                    { type: "esm" as const, contents },
                  ]),
                ),
              },
            },
            env: {
              PARENT: { type: "durable-object", worker: "host", exportName: "ParentDO" },
              LOADER: { type: "worker-loader" },
            },
            exports: {
              ParentDO: { type: "durable-object", storage: "sqlite" },
              FakeItx: { type: "worker" },
            },
          },
        },
      ],
    });
    try {
      const res = await mf.dispatchFetch("https://host.test/");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        first: string;
        second: string;
        dials: number;
        handleIsStub: boolean;
        refused: Record<string, string>;
      };
      expect(body.first).toBe("hello workerd");
      expect(body.second).toBe("hello again");
      expect(body.dials).toBe(1);
      expect(body.handleIsStub).toBe(true);
      for (const [method, msg] of Object.entries(body.refused)) {
        expect(msg, method).toContain("is the platform's alone");
      }
    } finally {
      await mf.dispose();
    }
  },
);
