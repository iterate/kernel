import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { expect, test } from "vitest";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

test("session receipts count a blocked cold start once, with the committed offset", async () => {
  const worker = `
import { defineItxHost, IterateContextDurableObject, sessionContext } from "core-itx";
export { ItxEntrypoint } from "core-itx";
const points = [];
defineItxHost({ firstPartyFacets: {}, metrics: { writeDataPoint({ blobs, doubles }) {
  if (blobs[0] === "context.append_receipt_ms" && blobs[1] === "/trial") points.push(doubles);
} } });
export class Room extends IterateContextDurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.id.name === "/trial") ctx.blockConcurrencyWhile(() => new Promise(r => setTimeout(r, 150)));
  }
}
export default {
  async fetch(req, env, ctx) {
    using session = sessionContext(ctx, { principal: { actor: "member" }, via: { appPage: "test" } });
    const room = session.cd("/trial");
    const input = { type: "test/input", idempotencyKey: "first", payload: { submittedAt: 1 } };
    const [first] = await room.append(input);
    const [again, second] = await room.appendOffsets(input, { type: "test/other" });
    await room.append({ type: "test/live", ephemeral: true });
    return Response.json({ first, again, second, points });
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
    const { first, again, second, points } = await response.json() as {
      first: { offset: number; createdAt: string }; again: number; second: number; points: number[][];
    };
    expect(again).toBe(first.offset);
    expect(points.map(point => point[1])).toEqual([first.offset, second]);
    const [total, , queued, handling, submitted, receipt] = points[0]!;
    expect(queued).toBeGreaterThanOrEqual(140);
    expect(receipt).toBe(Date.parse(first.createdAt));
    expect(total).toBe(receipt! - submitted!);
    expect(total).toBe(queued! + handling!);
  } finally {
    await runtime.dispose();
  }
});
