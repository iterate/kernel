import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url).href);

async function bundled(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [here(entry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  return result.outputFiles[0]!.text;
}

test(
  "exceptConfig frees the published config and a worker it loads, and holds row, agent, and nested worker calls",
  { timeout: 60_000 },
  async () => {
    const [worker, sdk] = await Promise.all([
      bundled("./fixtures/except-config-loaded-worker.ts"),
      bundled("./fixtures/share-asker-sdk.ts"),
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
              modules: { "worker.js": { type: "esm" as const, contents: worker } },
            },
            env: {
              CONTEXTS: {
                type: "durable-object",
                worker: "mind",
                exportName: "IterateContextDurableObject",
              },
              CF_VERSION_METADATA: { type: "version-metadata" },
              LOADER: { type: "worker-loader" },
              SDK: { type: "text", value: sdk },
              COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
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
      expect(await (await runtime.dispatchFetch("http://mind.example/setup")).json()).toEqual({
        ok: true,
      });
      const result = (await (await runtime.dispatchFetch("http://mind.example/run")).json()) as {
        configOwn: { ok: boolean; value?: string };
        configLoadedApp: { ok: boolean; value?: string };
        configLoadedAppFetch: { ok: boolean; value?: string };
        agentThroughNameRow: { ok: boolean; error?: string };
        agentLoadedWorker: { ok: boolean; error?: string };
        appLoadedNested: { ok: boolean; error?: string };
        appConfigPowers: {
          ok: boolean;
          value?: { prune: string; asVisitor: string; builtinRow: string };
        };
        setSecrets: string[];
      };

      expect(result.configOwn).toEqual({ ok: true, value: "set:by-config" });
      expect(result.configLoadedApp).toEqual({ ok: true, value: "set:by-config-app" });
      expect(result.configLoadedAppFetch).toEqual({ ok: true, value: "set:by-config-app-fetch" });
      expect(result.agentThroughNameRow.ok).toBe(false);
      expect(result.agentThroughNameRow.error).toContain("itx.secrets.set: a member rejected this call");
      expect(result.agentLoadedWorker.ok).toBe(false);
      expect(result.agentLoadedWorker.error).toContain("itx.secrets.set: a member rejected this call");
      expect(result.appLoadedNested.ok).toBe(false);
      expect(result.appLoadedNested.error).toContain("itx.secrets.set: a member rejected this call");
      expect(result.appConfigPowers.ok).toBe(true);
      expect(result.appConfigPowers.value?.prune).toContain("is refused");
      expect(result.appConfigPowers.value?.asVisitor).toContain("only the mind's published config calls it");
      expect(result.appConfigPowers.value?.builtinRow).toContain("builtins");
      expect(result.setSecrets).toEqual(["by-config", "by-config-app", "by-config-app-fetch"]);
    } finally {
      await runtime.dispose();
    }
  },
);
