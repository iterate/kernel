import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, test } from "vitest";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

test.concurrent.each([
  "alias remove",
  "alias retarget",
  "route remove",
  "route retarget",
])("durable replacement and %s retire an unreferenced live subscription promptly", async (mode) => {
  const worker = `
import { defineItxHost, IterateContextDurableObject, sessionContext } from "core-itx";
import { RpcStub } from "capnweb";
export { ItxEntrypoint } from "core-itx";
defineItxHost({ firstPartyFacets: {} });
export class Room extends IterateContextDurableObject {}

const callback = () => {
  const seen = [];
  const before = Promise.withResolvers();
  const after = Promise.withResolvers();
  const stub = new RpcStub((events) => {
    for (const { payload } of events) {
      const stage = payload?.stage;
      seen.push(stage);
      if (stage === "before") before.resolve();
      if (stage === "after") after.resolve();
    }
  });
  return { seen, stub, before: before.promise, after: after.promise };
};

export default {
  async fetch(req, env, ctx) {
    using owner = sessionContext(ctx, { principal: { actor: "member-a" }, via: { appPage: "test" } });
    using replacer = sessionContext(ctx, { principal: { actor: "member-b" }, via: { appPage: "test" } });
    const roomA = owner.cd("/room");
    const roomB = replacer.cd("/room");
    const sink = replacer.cd("/sink");
    const list = async () => (await roomB.invoke(["itx", "rpcStubs", ["list"]])).sort();
    const [kind, action] = new URL(req.url).pathname.slice(1).split("/");
    const clear = action === "remove" ? null : "other";
    const aliasTargets = {
      kept: ["itx", "builtins", "rpcStubs", ["get", "subscription:kept"]],
      other: ["itx", "builtins", "whoami"],
    };
    const routeTargets = {
      kept: ["itx", "rpcStubs", ["get", "subscription:kept"]],
      other: ["itx", "whoami"],
    };
    const ref = (refKind, name, target) => {
      if (refKind === "alias") {
        return {
          type: "events.iterate.com/itx/rewrite-rule-configured",
          payload: { match: "itx." + name, target: target ? aliasTargets[target] : null },
        };
      }
      if (!target) {
        return {
          type: "events.iterate.com/itx/fetch-route-configured",
          payload: { fetchRouteName: name, requestMatcher: null },
        };
      }
      return {
        type: "events.iterate.com/itx/fetch-route-configured",
        payload: {
          fetchRouteName: name,
          requestMatcher: { url: { pathname: "/" + name } },
          target: routeTargets[target],
        },
      };
    };

    const feed = callback();
    const other = callback();
    const kept = callback();
    using feedStub = feed.stub;
    using otherStub = other.stub;
    using keptStub = kept.stub;
    using feedLive = await roomA.subscribe({ name: "feed", target: feedStub, consumes: ["test/event"] });
    using otherLive = await roomA.subscribe({ name: "other", target: otherStub, consumes: ["test/event"] });
    using keptLive = await roomA.subscribe({ name: "kept", target: keptStub, consumes: ["test/event"] });

    await roomB.append(ref("alias", "alias", "kept"));
    await roomB.append({ type: "test/event", payload: { stage: "before" } });
    await Promise.all([feed.before, other.before, kept.before]);
    const keysBefore = await list();

    // Replace the still-referenced subscription first, then replace feed and check presence immediately.
    await roomB.subscribe({ name: "kept", target: { path: "/sink", type: "copied/kept", payload: "payload" }, consumes: ["test/event"] });
    await roomB.subscribe({ name: "feed", target: { path: "/sink", type: "copied/feed", payload: "payload" }, consumes: ["test/event"] });
    const keysAfter = await list();
    const feedEnded = keysAfter.includes("subscription:feed") ? "still-present" : await feedLive.lendEnded();

    await roomB.append({ type: "test/event", payload: { stage: "after" } });
    const [, copiedFeed, copiedKept] = await Promise.all([
      other.after,
      sink.invoke(["itx", ["waitForEvent", { type: "copied/feed", afterOffset: 0 }]]),
      sink.invoke(["itx", ["waitForEvent", { type: "copied/kept", afterOffset: 0 }]]),
    ]);
    await roomB.invoke(["itx", ["alias", [{ type: "test/direct", payload: { stage: "alias" } }]]]);

    await roomB.append(ref(kind, "first", "kept"));
    await roomB.append(ref("alias", "alias", clear));
    const keysWhileNamed = await list();
    await roomB.append(ref(kind, "first", clear), ref(kind, "last", "kept"));
    const keysAfterSwap = await list();
    await roomB.append(ref(kind, "last", clear));
    const keysAfterRetire = await list();
    const keptEnded = keysAfterRetire.includes("subscription:kept") ? "still-present" : await keptLive.lendEnded();

    return Response.json({
      keysBefore,
      keysAfter,
      keysWhileNamed,
      keysAfterSwap,
      keysAfterRetire,
      feedEnded,
      keptEnded,
      feedSeen: feed.seen,
      otherSeen: other.seen,
      keptSeen: kept.seen,
      copiedStages: [copiedFeed.payload?.stage, copiedKept.payload?.stage],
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
    env: { CF_VERSION_METADATA: { type: "version-metadata" }, CONTEXTS: { type: "durable-object", worker: "mind", exportName: "Room" } },
    exports: { Room: { type: "durable-object", storage: "sqlite" }, ItxEntrypoint: { type: "worker" } },
  } }] });
  try {
    const response = await runtime.dispatchFetch(`http://mind.example/${mode.replace(" ", "/")}`);
    if (!response.ok) throw new Error(await response.text());
    expect(await response.json()).toEqual({
      keysBefore: ["subscription:feed", "subscription:kept", "subscription:other"],
      keysAfter: ["subscription:kept", "subscription:other"],
      keysWhileNamed: ["subscription:kept", "subscription:other"],
      keysAfterSwap: ["subscription:kept", "subscription:other"],
      keysAfterRetire: ["subscription:other"],
      feedEnded: "closed",
      keptEnded: "closed",
      feedSeen: ["before"],
      otherSeen: ["before", "after"],
      keptSeen: ["before", "alias"],
      copiedStages: ["after", "after"],
    });
  } finally {
    await runtime.dispose();
  }
}, 30_000);
