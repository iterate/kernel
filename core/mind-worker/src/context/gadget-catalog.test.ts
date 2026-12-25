import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, test } from "vitest";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

test("granted web tabs publish independent live gadget catalogue entries", async () => {
  const worker = `
import { defineItxHost, IterateContextDurableObject, sessionContext } from "core-itx";
import { RpcTarget, RpcStub } from "capnweb";
export { ItxEntrypoint } from "core-itx";
defineItxHost({ firstPartyFacets: {} });
export class Room extends IterateContextDurableObject {
  async invokeSafe(call, ...args) {
    const fact = call[2]?.[1];
    if (!this.failed && fact?.type === "events.iterate.com/gadgets/lend-ended") {
      this.failed = true;
      // Drop one write before it commits, and one acknowledgement after commit.
      if (fact.payload.rpcStubKey === "itx.web.tabB") await super.invokeSafe(call, ...args);
      return { ok: false, error: { code: "UNAVAILABLE", message: "injected", data: { kind: "disconnected" } } };
    }
    return super.invokeSafe(call, ...args);
  }
}

export default {
  async fetch(req, env, ctx) {
    const caller = { principal: { actor: "member" }, grant: "test-web" };
    using a = sessionContext(ctx, caller);
    using b = sessionContext(ctx, caller);
    using key = sessionContext(ctx, { principal: { actor: "bridge" }, grant: "key:bridge", approvedBy: "member" });
    using reader = sessionContext(ctx, { principal: caller.principal, via: { appPage: "test" } });
    async function lend(root, name, options = {
      gadget: "web", onlyFromItself: true,
      ...(name === "tabA" && { presentation: { title: "Desk", icon: "📄", detail: "panel", room: "/agents/main" } }),
    }) {
      const tab = new class extends RpcTarget {
        views() {
          return [{ id: name, document: new class extends RpcTarget {
            run() { return new Blob([name]); }
          } }];
        }
      };
      using stub = new RpcStub(tab);
      return await root.provide("itx.web." + name, stub, options);
    }
    async function waitCatalogue(match) {
      // Each context reports its summary to the root asynchronously.
      const end = Date.now() + 2500;
      for (;;) {
        const rows = await reader.invoke(["itx", "contexts", ["list", { under: "/gadgets/live", after: "" }]]);
        const tabs = rows.filter(row => row.metadata?.gadget).map(row => [row.path, row.metadata.gadget]);
        if (match(tabs)) return tabs;
        if (Date.now() >= end) throw Error("Unexpected catalogue: " + JSON.stringify(rows));
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    const catalogue = (aOnline, bOnline) => waitCatalogue(
      tabs => tabs.length === 2 && tabs[0][1].online === aOnline && tabs[1][1].online === bOnline,
    );
    const entry = (name, match) => waitCatalogue(
      tabs => tabs.some(([path, gadget]) => path === "/gadgets/live/web." + name && match(gadget)),
    ).then(tabs => tabs.find(([path]) => path === "/gadgets/live/web." + name)[1]);
    async function read(name) {
      const [view] = await reader.invoke(["itx", "web", name, ["views"]]);
      using doc = view.document;
      return (await doc.run('export default ({root}) => ({open: () => new Blob([root.innerText])})')).text();
    }
    async function history(name) {
      const room = reader.cd("/gadgets/live/web." + name);
      const { events } = await room.invoke(["itx", ["readEvents", 0, 20]]);
      return events.filter(e => e.type.includes("/gadgets/") || e.type.endsWith("/described"));
    }
    // An authenticated, protected name gets an exact binding without appearing in Gadgets.
    using clock = new RpcStub(new class extends RpcTarget { value() { return 42; } });
    using receipt = await a.provide("itx.clock", clock, { onlyFromItself: true });
    if (!receipt.registration) throw Error("missing named lend receipt");
    using binding = await reader.invoke(["itx", "rpcStubs", ["bind", "itx.clock", receipt.registration]]);
    if (await binding.target.value() !== 42) throw Error("wrong bound object");
    const first = await lend(a, "tabA");
    const second = await lend(b, "tabB");
    const opened = await catalogue(true, true);
    const answerA = await read("tabA");
    first[Symbol.dispose]();
    const remaining = await catalogue(false, true);
    const answerB = await read("tabB");
    using removal = await a.provide("itx.web.tabB", null);
    if (await second.lendEnded() !== "revoked") throw Error("expected live revocation");
    second[Symbol.dispose]();
    const closed = await catalogue(false, false);
    const memberTab = await lend(a, "tabC", { gadget: "web" });
    const tabCMember = await entry("tabC", g => g.online && g.registration === memberTab.registration);
    const keyTab = await lend(key, "tabC", { gadget: "mac" });
    if (await memberTab.lendEnded() !== "replaced") throw Error("expected gadget replacement");
    memberTab[Symbol.dispose]();
    const tabCKey = await entry("tabC", g => g.online && g.registration === keyTab.registration);
    using plainTab = await lend(key, "tabC", {});
    if (await keyTab.lendEnded() !== "replaced") throw Error("expected non-gadget replacement");
    keyTab[Symbol.dispose]();
    const tabCReplaced = await entry("tabC", g => !g.online);
    return Response.json({
      opened, remaining, closed, answerA, answerB,
      tabCMember, tabCKey, tabCReplaced,
      histories: [await history("tabA"), await history("tabB")],
    });
  }
};`;
  const contents = (await build({
    stdin: { resolveDir: new URL("../../", import.meta.url).pathname, contents: worker },
    bundle: true, write: false, platform: "neutral", format: "esm", target: "es2022",
    mainFields: ["module", "main"], conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
  })).outputFiles[0]!.text;
  const runtime = new Miniflare({ workers: [{ config: {
    name: "mind", compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents } } },
    env: {
      CF_VERSION_METADATA: { type: "version-metadata" },
      CONTEXTS: { type: "durable-object", worker: "mind", exportName: "Room" },
    },
    exports: { Room: { type: "durable-object", storage: "sqlite" }, ItxEntrypoint: { type: "worker" } },
  } }] });
  try {
    const response = await runtime.dispatchFetch("http://mind.example/");
    if (!response.ok) throw new Error(await response.text());
    const result = await response.json() as { histories: unknown[][] };
    const gadget = (name: string, online: boolean) => ({
      kind: "web", address: "itx.web." + name, online,
      ...(online && { actor: "member", registration: expect.any(String) }),
      ...(name === "tabA" && { title: "Desk", icon: "📄", detail: "panel", room: "/agents/main" }),
    });
    const row = (name: string, online: boolean) => ["/gadgets/live/web." + name, gadget(name, online)];
    expect(result).toEqual({
      histories: expect.any(Array),
      tabCMember: gadget("tabC", true),
      tabCKey: { kind: "mac", address: "itx.web.tabC", online: true, registration: expect.any(String) },
      tabCReplaced: { kind: "mac", address: "itx.web.tabC", online: false },
      opened: [row("tabA", true), row("tabB", true)],
      remaining: [row("tabA", false), row("tabB", true)],
      closed: [row("tabA", false), row("tabB", false)],
      answerA: "tabA", answerB: "tabB",
    });
    for (const [index, name] of ["tabA", "tabB"].entries()) {
      const rpcStubKey = "itx.web." + name;
      const source = { platform: true };
      const described = (online: boolean) => ({
        type: "events.iterate.com/itx/described", source, payload: { metadata: { gadget: gadget(name, online) } },
      });
      expect(result.histories[index]).toMatchObject([
        { type: "events.iterate.com/gadgets/lend-connected", source,
          payload: { rpcStubKey, gadget: "web", actor: "member", lentBy: "test-web", registration: expect.any(String) } },
        described(true),
        { type: "events.iterate.com/gadgets/lend-ended", source, payload: { rpcStubKey, reason: name === "tabA" ? "recalled" : "revoked" } },
        described(false),
      ]);
    }
  } finally {
    await runtime.dispose();
  }
}, 15000);
