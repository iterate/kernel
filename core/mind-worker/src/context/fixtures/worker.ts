import { build } from "esbuild";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
export async function worker(name: string, source: string, bindings: Record<string, unknown>) {
  const contents = (await build({
    stdin: { resolveDir: new URL("../../../../", import.meta.url).pathname, contents: source },
    bundle: true, write: false, platform: "neutral", format: "esm", target: "es2022",
    mainFields: ["module", "main"], conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
  })).outputFiles[0]!.text;
  return { config: {
    name, compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat"],
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm" as const, contents } } },
    ...bindings,
  } };
}
