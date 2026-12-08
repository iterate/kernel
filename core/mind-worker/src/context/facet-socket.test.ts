import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const sdkEntry = fileURLToPath(
  new URL("../../../lib/src/sdk/loaded-worker.ts", import.meta.url).href,
);
const fixtureEntry = fileURLToPath(new URL("./fixtures/facet-socket.ts", import.meta.url).href);

test(
  "awake push feed + facet hibernatable WebSockets + openSocket deliver per-watcher updates",
  { timeout: 30_000 },
  async () => {
    const [fixture, sdk] = await Promise.all([
      build({
        entryPoints: [fixtureEntry],
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        conditions: ["workerd"],
        target: "es2022",
        external: ["cloudflare:*", "node:*"],
      }),
      build({
        entryPoints: [sdkEntry],
        bundle: true,
        write: false,
        format: "esm",
        platform: "neutral",
        conditions: ["workerd"],
        target: "es2022",
        external: ["cloudflare:workers", "node:async_hooks"],
      }),
    ]);
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "mind",
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
            manifest: {
              mainModule: "worker.js",
              modules: {
                "worker.js": { type: "esm" as const, contents: fixture.outputFiles[0]!.text },
              },
            },
            env: {
              CONTEXTS: {
                type: "durable-object",
                worker: "mind",
                exportName: "IterateContextDurableObject",
              },
              LOADER: { type: "worker-loader" },
              SDK: { type: "text", value: sdk.outputFiles[0]!.text },
              COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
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
    try {
      await runtime.ready;
      const res = await runtime.dispatchFetch("http://mind.example/run");
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        alphaMsgs: { path?: string; type?: string; subscribed?: string }[];
        betaMsgs: { path?: string; type?: string; subscribed?: string }[];
        socketsBeforeClose: number;
        socketsAfterClose: number;
        edgeStatus: number;
        edgeDeniedStatus: number;
        edgeMeta: string | null;
        edgeBinaryLen: number;
      };
      expect(data.socketsBeforeClose).toBe(2);
      expect(data.socketsAfterClose).toBe(0);
      expect(data.edgeStatus).toBe(101);
      expect(data.edgeDeniedStatus).toBe(403);
      expect(JSON.parse(data.edgeMeta ?? "null")).toEqual({ leg: "phone:abc" });
      expect(data.edgeBinaryLen).toBe(4);
      expect(
        data.alphaMsgs.some(
          (m) => m.path === "/alpha/one" && m.type === "events.iterate.com/itx/context-awake-changed",
        ),
      ).toBe(true);
      expect(
        data.alphaMsgs.some(
          (m) =>
            m.path === "/alpha/one" && m.type === "events.iterate.com/itx/context-summary-updated",
        ),
      ).toBe(true);
      expect(data.alphaMsgs.some((m) => m.path === "/beta/two")).toBe(false);
      expect(
        data.betaMsgs.some(
          (m) => m.path === "/beta/two" && m.type === "events.iterate.com/itx/context-awake-changed",
        ),
      ).toBe(true);
      expect(
        data.betaMsgs.some(
          (m) =>
            m.path === "/beta/two" && m.type === "events.iterate.com/itx/context-summary-updated",
        ),
      ).toBe(true);
      expect(data.betaMsgs.some((m) => m.path === "/alpha/one")).toBe(false);
    } finally {
      await runtime.dispose();
    }
  },
);
