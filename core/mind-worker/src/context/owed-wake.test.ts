// owed-wake.test.ts — the first call after a wake waits for no write of its entry, in workerd
// (./fixtures/owed-wake.ts; core/itx/src/iterate-context-durable-object.ts `#wakeForACall` says
// why). The real context's class: the call's answer is handed back with no wake record on the
// log, and a wake whose incarnation appends nothing durable stores none at all. The first
// durable append of the incarnation has the record before its event.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

type Row = { type: string; call?: string };
type Looked = { answer: unknown; rows: Row[] };

const WOKEN = "events.iterate.com/itx/woken";

test(
  "a wake whose calls only read stores no wake record, then or after",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    // a birth writes its records at the entry, as before
    const birth = (await get(runtime, "/call")) as Looked;
    expect(birth.answer).toEqual({ ok: true, data: "/quiet" });
    expect(wakes(birth.rows)).toEqual([{ type: WOKEN, call: "itx.probe.at" }]);

    await get(runtime, "/die");
    const first = (await get(runtime, "/call")) as Looked;
    expect(first.answer).toEqual({ ok: true, data: "/quiet" });
    expect(first.rows).toEqual(birth.rows);
    // past ENTRY_SETTLES_AFTER_MS and the turn after the answer
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(await get(runtime, "/rows")).toEqual(birth.rows);

    // a warm call writes nothing
    const head = ((await get(runtime, "/rows")) as Row[]).length;
    await get(runtime, "/call");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await get(runtime, "/rows")).toHaveLength(head);
  },
);

test(
  "a first call that appends has its wake record on the log before its event",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    await get(runtime, "/call");
    await get(runtime, "/die");
    const { rows } = (await get(runtime, "/append")) as Looked;
    expect(rows.slice(-2)).toEqual([{ type: WOKEN, call: "itx.append" }, { type: "demo/noted" }]);
  },
);

test(
  "a wake said while its first call ran is stored by the incarnation's first append, with that call's words",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    await get(runtime, "/call");
    await get(runtime, "/die");
    await get(runtime, "/slow?ms=600");
    expect(wakes((await get(runtime, "/rows")) as Row[])).toHaveLength(1);
    const { rows } = (await get(runtime, "/append")) as Looked;
    expect(rows.slice(-2)).toEqual([
      { type: WOKEN, call: "itx.probe.slow" },
      { type: "demo/noted" },
    ]);
  },
);

function wakes(rows: Row[]): Row[] {
  return rows.filter(({ type }) => type === WOKEN);
}

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  const response = await runtime.dispatchFetch(`http://mind.example${path}`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/owed-wake.ts", import.meta.url).href)],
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
