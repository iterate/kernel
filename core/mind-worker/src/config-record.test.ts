// config-record.test.ts — the config's record in real workerd (Miniflare): a request that ends
// while its comparison is still out holds no later request of the isolate.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

// The host Worker: `/start` begins a comparison and ends before it is done; `/call` waits on its
// own, as the `Mind` entrypoint's waitUntil does, and says whether it settled within a second.
const HOST = `
import { configRecorded } from "./config-record.ts";
const envOf = (env) => ({ ...env, CF_VERSION_METADATA: { id: "v1" } });
export default {
  async fetch(request, env) {
    globalThis.APPENDS = env.APPENDS;
    if (new URL(request.url).pathname === "/start") {
      configRecorded(envOf(env));
      return new Response("started");
    }
    const timeout = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1000));
    return new Response(await Promise.race([configRecorded(envOf(env)).then(() => "settled", (e) => "rejected: " + e), timeout]));
  },
};`;

// Each append is a slow call to another Worker, which counts it.
const APPENDS = `
let count = 0;
export default {
  async fetch(request) {
    if (new URL(request.url).pathname === "/count") return new Response(String(count));
    await new Promise((resolve) => setTimeout(resolve, 200));
    count++;
    return new Response("appended");
  },
};`;

const stubs = {
  "./platform-append.ts": `export const appendAsPlatform = async () => { await (await globalThis.APPENDS.fetch("http://appends/")).text(); };`,
  "./config.ts": `export const mindWorkerConfigOf = () => ({ mind: "a-mind" });`,
  "core-itx": `export const sha256Hex = async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");`,
};

async function hostScript() {
  const result = await build({
    stdin: { contents: HOST, resolveDir: fileURLToPath(new URL(".", import.meta.url).href), loader: "js" },
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    plugins: [
      {
        name: "stubs",
        setup(build) {
          build.onResolve({ filter: /^(\.\/platform-append\.ts|\.\/config\.ts|core-itx)$/ }, ({ path }) => ({ path, namespace: "stub" }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stubs[path as keyof typeof stubs], loader: "js" }));
        },
      },
    ],
  });
  return result.outputFiles[0]!.text;
}

const worker = (name: string, contents: string, env = {}) => ({
  config: {
    name,
    compatibilityDate: COMPATIBILITY_DATE,
    manifest: { mainModule: "main.js", modules: { "main.js": { type: "esm" as const, contents } } },
    env,
  },
});

test("a comparison left by an ended request holds no later call, and one finished is the isolate's last", async () => {
  const mf = new Miniflare({
    workers: [
      worker("host", await hostScript(), {
        APPENDS: { type: "worker", worker: "appends" },
        MIND_KV: { type: "kv" },
      }),
      worker("appends", APPENDS),
    ],
  });
  try {
    const text = async (path: string) => (await mf.dispatchFetch(`http://host.test${path}`)).text();
    expect(await text("/start")).toBe("started");
    expect(await text("/call")).toBe("settled");
    expect(await text("/call")).toBe("settled");
    const appends = await mf.getWorker("appends");
    expect(await (await appends.fetch("http://appends/count")).text()).toBe("1");
  } finally {
    await mf.dispose();
  }
});
