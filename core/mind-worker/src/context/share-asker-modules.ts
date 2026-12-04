// share-asker-modules.ts — the three texts of the K0 spike's Worker (./fixtures/share-asker.ts),
// for workerd (./share-asker.test.ts) and for Cloudflare (../../scripts/share-asker-deployed.ts).
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url).href);

/** One module of the file at `entry`, for workerd. */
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

export async function shareAskerModules() {
  const [worker, sdk, thing] = await Promise.all([
    bundled("./fixtures/share-asker.ts"),
    bundled("./fixtures/share-asker-sdk.ts"),
    readFile(here("./fixtures/share-asker-thing.js"), "utf8"),
  ]);
  return { worker, sdk, thing };
}
