import { expect, test } from "vitest";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";

// Use real workerd promises. The first RPC stays open while the second enters
// the same Durable Object via a new stub. No delay is injected at the caller.
const worker = `
import { DurableObject } from "cloudflare:workers";
import { ruleSnapshots } from "../itx/src/context/rule-snapshots.ts";
export class Owner extends DurableObject {
  calls = 0;
  async rulesSnapshot() {
    const first = ++this.calls === 1;
    if (first) await new Promise(resolve => setTimeout(resolve, 1600));
    return { version: first ? "late" : "current", rules: [],
      routing: { fetchRoutes: {}, ingressTarget: null } };
  }
  count() { return this.calls; }
}
export default {
  async fetch(req, env, ctx) {
    const stub = () => env.OWNER.getByName("/");
    const writes = [];
    const read = () => ruleSnapshots.get("/", ctx, v => stub().rulesSnapshot(v),
      reading => ctx.waitUntil(reading), (...args) => writes.push(args));
    const at = Date.now();
    const [a, b] = await Promise.all([read(), read()]);
    const elapsed = Date.now() - at;
    await new Promise(resolve => setTimeout(resolve, 1700));
    return Response.json({ elapsed, writes, versions: [a.version, b.version, (await read()).version],
      calls: await stub().count() });
  }
};`;

test("a stalled root RPC does not hold up its readers or overwrite its replacement", async () => {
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
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm", contents } },
          },
          env: { OWNER: { type: "durable-object", worker: "mind", exportName: "Owner" } },
          exports: { Owner: { type: "durable-object", storage: "sqlite" } },
        },
      },
    ],
  });
  try {
    await runtime.ready;
    const response = await runtime.dispatchFetch("http://mind.example/");
    expect(response.status).toBe(200);
    const result = (await response.json()) as { elapsed: number };
    expect(result).toMatchObject({
      calls: 2,
      versions: ["current", "current", "current"],
      writes: [["rule_snapshot.root_ms", [expect.any(Number), 2, expect.any(Number), 1], "hedge"]],
    });
    expect(result.elapsed).toBeLessThan(1_500);
  } finally {
    await runtime.dispose();
  }
}, 15_000);
