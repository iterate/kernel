// subscribe-under-fence.test.ts — a live callback's subscribe is answered while a provide waits out
// the revocation fence (core/itx/src/iterate-context-durable-object.ts `#serveFetch`), in workerd
// (./fixtures/live-subscription-wake.ts). A woken context assumes an earlier incarnation's
// snapshot lease for SNAPSHOT_TTL_MS, so the first rule taken away after a wake fences the context
// for about 5 s: on 6 Dec 2026 every subscribe of a fresh Dash page waited that out.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const ROOM = "/rooms/fence";

test(
  "after a wake, a subscribe is answered while a rule taken away waits out the fence",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime);
    await itx.cd(ROOM).provide("itx.demo.elsewhere", ["itx", "cd", ["cd", "/rooms/elsewhere"]]);
    await get(runtime, `/die?context=${ROOM}`);
    await itx.cd(ROOM).append({ type: "demo/noted", payload: {} });

    const startedAt = Date.now();
    let takenAwayAt: number | undefined;
    const takenAway = itx
      .cd(ROOM)
      .provide("itx.demo.elsewhere", null)
      .then(() => (takenAwayAt = Date.now()));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const handle = await itx.cd(ROOM).subscribe({ consumes: ["demo/noted"], target: () => {} });
    const subscribedAt = Date.now();
    expect(await handle.headOffset).toBeGreaterThan(0);
    expect(takenAwayAt).toBeUndefined();
    expect(subscribedAt - startedAt).toBeLessThan(2_000);

    await takenAway;
    // the provide did wait: the fence stands for the rule that it took away
    expect(takenAwayAt! - startedAt).toBeGreaterThan(2_000);
  },
);

type Session = {
  cd(path: string): Session;
  append(event: { type: string; payload: unknown }): Promise<unknown>;
  provide(match: string, target: unknown): Promise<unknown>;
  subscribe(input: {
    consumes: string[];
    target: (events: unknown[]) => void;
  }): Promise<{ headOffset: number | Promise<number> }>;
};

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  return await (await runtime.dispatchFetch(`http://mind${path}`)).text();
}

async function session(runtime: Miniflare): Promise<Session> {
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return newWebSocketRpcSession<Session>(`${origin}/page`) as unknown as Session;
}

async function mind() {
  const fixture = await build({
    entryPoints: [
      fileURLToPath(new URL("./fixtures/live-subscription-wake.ts", import.meta.url).href),
    ],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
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
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
