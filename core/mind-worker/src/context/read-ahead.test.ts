// read-ahead.test.ts — a context reads what its next call waits for before the call asks, in
// workerd (./fixtures/read-ahead.ts; core/itx/src/context/read-ahead.ts says why). The real
// context's class: a read of its table begins the gate's read, and the call that follows takes
// that read and makes none of its own.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

type Counts = { gateReads: number; tableReads: number };

test(
  "a read of a context's table begins the gate's read, and the call that follows waits for that one read",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    await get(runtime, "/table");
    // no call has asked yet
    expect(await counts(runtime)).toMatchObject({ gateReads: 1 });
    expect(await get(runtime, "/call")).toEqual({ ok: true, data: "/quiet" });
    expect(await counts(runtime)).toMatchObject({ gateReads: 1 });

    // a call that nothing went before reads once, at its entry
    expect(await get(runtime, "/call")).toEqual({ ok: true, data: "/quiet" });
    expect(await counts(runtime)).toMatchObject({ gateReads: 2 });
  },
);

test(
  "a read that answered before the call is no call's to take: the call asks the gate itself",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    await get(runtime, "/table");
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await counts(runtime)).toMatchObject({ gateReads: 1 });
    await get(runtime, "/call");
    expect(await counts(runtime)).toMatchObject({ gateReads: 2 });
  },
);

test(
  "a read of a context's table reads again the table that names a worker the context called, once that table's snapshot has ended",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    // the name resolves through the root's table; this fixture loads nothing
    expect(await get(runtime, "/name-a-worker")).toEqual({ loaded: "this fixture loads no code" });
    const { tableReads } = await counts(runtime, "/");
    expect(tableReads).toBeGreaterThan(0);

    // while the snapshot lasts, nothing is read
    await get(runtime, "/table");
    expect(await counts(runtime, "/")).toMatchObject({ tableReads });

    await new Promise((resolve) => setTimeout(resolve, 5_200));
    await get(runtime, "/table");
    expect(await countsOnce(runtime, "/", tableReads + 1)).toMatchObject({
      tableReads: tableReads + 1,
    });
  },
);

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  const response = await runtime.dispatchFetch(`http://mind.example${path}`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function counts(runtime: Miniflare, at = "/quiet"): Promise<Counts> {
  return (await get(runtime, `/counts?at=${encodeURIComponent(at)}`)) as Counts;
}

/** The counts once the table was read `tableReads` times: the read is sent behind the answer. */
async function countsOnce(runtime: Miniflare, at: string, tableReads: number): Promise<Counts> {
  for (let attempt = 0; ; attempt++) {
    const now = await counts(runtime, at);
    if (now.tableReads >= tableReads || attempt === 40) return now;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/read-ahead.ts", import.meta.url).href)],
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
