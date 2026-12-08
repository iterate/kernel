import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const fixtureEntry = fileURLToPath(new URL("./fixtures/subscribe-wake.ts", import.meta.url).href);

async function boot(workerCode: string, persistDir: string): Promise<Miniflare> {
  const runtime = new Miniflare({
    resourcePersistencePath: persistDir,
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": { type: "esm" as const, contents: workerCode },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return runtime;
}

test(
  "subscribe() as the first call to a hibernated context receives subsequent ephemeral events (both session and loaded-code callers)",
  { timeout: 30_000 },
  async () => {
    const built = await build({
      entryPoints: [fixtureEntry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    });
    const workerCode = built.outputFiles[0]!.text;
    const persistDir = mkdtempSync(join(tmpdir(), "itx-subscribe-wake-"));
    try {
      // Phase 1: birth /box-loaded and /box-session, then shut down so both DOs hibernate.
      const rt1 = await boot(workerCode, persistDir);
      try {
        const seedRes = await rt1.dispatchFetch("http://mind.example/seed");
        expect(seedRes.status).toBe(200);
      } finally {
        await rt1.dispose();
      }

      // Phase 2: fresh incarnation — subscribe() is the VERY FIRST call on each hibernated DO.
      const rt2 = await boot(workerCode, persistDir);
      try {
        const res = await rt2.dispatchFetch("http://mind.example/check");
        const bodyText = await res.text();
        expect(res.status, bodyText).toBe(200);
        const data = JSON.parse(bodyText) as {
          loadedGot: number;
          sessionGot: number;
          unbornGot: number;
        };
        expect(data.sessionGot).toBe(1);
        expect(data.loadedGot).toBe(1);
        expect(data.unbornGot).toBe(1);
      } finally {
        await rt2.dispose();
      }
    } finally {
      rmSync(persistDir, { recursive: true, force: true });
    }
  },
);
