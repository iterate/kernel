// catalog-replay.test.ts — the agents catalog's version re-reduce at iterate.com's size, in workerd
// (./fixtures/catalog-replay.ts): 492,497 events over 6,500 agents, as /agents had on 5 Dec 2026,
// when the re-reduce of a version bump died on the CPU limit. Timed from outside the request.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const EVENTS = Number(process.env.CATALOG_REPLAY_EVENTS || 492_497);

test(
  `a version bump re-reduces ${String(EVENTS)} events of /agents in one request, in seconds`,
  { timeout: 600_000 },
  async () => {
    await using runtime = await worker();
    const get = async (path: string) => {
      const response = await runtime.dispatchFetch(`http://mind${path}`);
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    };
    expect(await get(`/seed?events=${String(EVENTS)}&agents=6500`)).toBe(EVENTS);
    const started = performance.now();
    const after = await get("/rereduce");
    const ms = performance.now() - started;
    // as before the cure, on 20,000 events: about 30 s, so only when asked for
    let perEvent20kMs: number | undefined;
    if (process.env.CATALOG_REPLAY_PER_EVENT) {
      await get("/seed?log=small&events=20000&agents=6500");
      const smallStarted = performance.now();
      await get("/rereduce?log=small&perEvent");
      perEvent20kMs = Math.round(performance.now() - smallStarted);
    }
    console.info({ events: EVENTS, rereduceMs: Math.round(ms), ...after, perEvent20kMs });
    expect(after).toMatchObject({ offset: EVENTS, version: "5", progressLeft: false });
    expect(ms).toBeLessThan(60_000);
  },
);

async function worker() {
  const code = (
    await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/catalog-replay.ts", import.meta.url).href)],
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
            modules: { "worker.js": { type: "esm" as const, contents: code } },
          },
          env: { LOGS: { type: "durable-object", worker: "mind", exportName: "Log" } },
          exports: { Log: { type: "durable-object", storage: "sqlite" } },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
