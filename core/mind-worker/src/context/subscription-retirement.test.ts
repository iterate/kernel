import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, test } from "vitest";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

test("durable replacement retires an unreferenced live subscription promptly and switches delivery", async () => {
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

    const feed = callback();
    const other = callback();
    const kept = callback();
    using feedStub = feed.stub;
    using otherStub = other.stub;
    using keptStub = kept.stub;
    using feedLive = await roomA.subscribe({ name: "feed", target: feedStub, consumes: ["test/event"] });
    using otherLive = await roomA.subscribe({ name: "other", target: otherStub, consumes: ["test/event"] });
    using keptLive = await roomA.subscribe({ name: "kept", target: keptStub, consumes: ["test/event"] });

    await roomB.append({
      type: "events.iterate.com/itx/rewrite-rule-configured",
      payload: { match: "itx.alias", target: ["itx", "builtins", "rpcStubs", ["get", "subscription:kept"]] },
    });
    await roomB.append({ type: "test/event", payload: { stage: "before" } });
    await Promise.all([feed.before, other.before, kept.before]);
    const keysBefore = (await roomB.invoke(["itx", "rpcStubs", ["list"]])).sort();

    // Replace the still-referenced subscription first, then replace feed and check presence immediately.
    await roomB.subscribe({ name: "kept", target: { path: "/sink", type: "copied/kept", payload: "payload" }, consumes: ["test/event"] });
    await roomB.subscribe({ name: "feed", target: { path: "/sink", type: "copied/feed", payload: "payload" }, consumes: ["test/event"] });
    const keysAfter = (await roomB.invoke(["itx", "rpcStubs", ["list"]])).sort();
    const feedEnded = keysAfter.includes("subscription:feed") ? "still-present" : await feedLive.lendEnded();

    await roomB.append({ type: "test/event", payload: { stage: "after" } });
    const [, copiedFeed, copiedKept] = await Promise.all([
      other.after,
      sink.invoke(["itx", ["waitForEvent", { type: "copied/feed", afterOffset: 0 }]]),
      sink.invoke(["itx", ["waitForEvent", { type: "copied/kept", afterOffset: 0 }]]),
    ]);
    await roomB.invoke(["itx", ["alias", [{ type: "test/direct", payload: { stage: "alias" } }]]]);

    return Response.json({
      keysBefore,
      keysAfter,
      feedEnded,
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
    const response = await runtime.dispatchFetch("http://mind.example/");
    if (!response.ok) throw new Error(await response.text());
    expect(await response.json()).toEqual({
      keysBefore: ["subscription:feed", "subscription:kept", "subscription:other"],
      keysAfter: ["subscription:kept", "subscription:other"],
      feedEnded: "closed",
      feedSeen: ["before"],
      otherSeen: ["before", "after"],
      keptSeen: ["before", "alias"],
      copiedStages: ["after", "after"],
    });
  } finally {
    await runtime.dispose();
  }
});
