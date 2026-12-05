// tree-commits.test.ts — a loaded Worker is told the commits of its own tree (`caps.commits`), in
// workerd (./fixtures/tree-commits.ts): the published config's, an app's of one repo and of a
// tree of two, by the source that it is loaded from.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const CONFIG = "a".repeat(40);
const STDLIB = "b".repeat(40);
const APP = "c".repeat(40);

type Member = {
  workers: { get(spec: unknown): { commits(): Promise<Record<string, string>> } };
};

test(
  "a loaded Worker's caps.commits are the commits its source names, by repo path, and {} for a source of files",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mind();
    const socket = new WebSocket(`${runtime.origin}/member`);
    const itx = newWebSocketRpcSession<never>(socket) as unknown as Member;
    const commitsOf = (source: unknown, cacheKey: string) =>
      itx.workers.get({ source, cacheKey }).commits();

    // the published config, as the platform's pointer names it (mind/publication.ts)
    const tree = { "/repos/config": CONFIG, "/repos/stdlib": STDLIB };
    expect(
      await commitsOf(["itx", "config", ["modules", { commits: tree, entry: {} }]], "config"),
    ).toEqual(tree);
    // an app of one repo and an app with a library, as stdlib's appSourceOf names them
    expect(
      await commitsOf(
        ["itx", ["cd", "/"], "repos", ["get", "/repos/docs"], ["files", { commitOid: APP }]],
        "docs",
      ),
    ).toEqual({ "/repos/docs": APP });
    const app = { "/repos/docs": APP, "/repos/stdlib": STDLIB };
    expect(
      await commitsOf(["itx", "config", ["appTree", { app: "/repos/docs", commits: app }]], "docs+"),
    ).toEqual(app);
    // what names no whole commit names none
    expect(await commitsOf(["itx", "config", ["appTree", { app: "/repos/docs" }]], "tips")).toEqual(
      {},
    );
    expect(await commitsOf({ "worker.js": "export default () => ({})" }, "files")).toEqual({});
    socket.close();
  },
);

/** One module of the file at `entry`, for workerd. */
async function bundled(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url).href)],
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

async function mind() {
  const [fixture, sdk] = await Promise.all([
    bundled("./fixtures/tree-commits.ts"),
    bundled("./fixtures/worker-asker-sdk.ts"),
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
            modules: { "worker.js": { type: "esm" as const, contents: fixture } },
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
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return Object.assign(runtime, { origin, [Symbol.asyncDispose]: () => runtime.dispose() });
}
