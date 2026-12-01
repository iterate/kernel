// owed-wake.test.ts — the first call after a wake waits for no write of its entry, in workerd
// (./fixtures/owed-wake.ts; core/itx/src/iterate-context-durable-object.ts `#wakeForACall` says
// why). The real context's class: the call's answer is handed back with no wake record on the
// log, and the record is there a turn later, with the call's words. A call that appends has the
// record before its event, and a long call has it while it runs.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

type Row = { type: string; call?: string };
type Looked = { answer: unknown; rows: Row[] };

const WOKEN = "events.iterate.com/itx/woken";

test(
  "the first call after a wake answers before its wake record is written, and the record follows with the call's words",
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
    expect(wakes(await rowsOnce(runtime, 2))).toEqual([
      { type: WOKEN, call: "itx.probe.at" },
      { type: WOKEN, call: "itx.probe.at" },
    ]);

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
  "a first call that takes long has its wake record while it runs",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    await get(runtime, "/call");
    await get(runtime, "/die");
    const { rows } = (await get(runtime, "/slow?ms=600")) as Looked;
    expect(rows.at(-1)).toEqual({ type: WOKEN, call: "itx.probe.slow" });
  },
);

function wakes(rows: Row[]): Row[] {
  return rows.filter(({ type }) => type === WOKEN);
}

/** The log once it holds `count` wake records: an owed one is written a turn after the answer. */
async function rowsOnce(runtime: Miniflare, count: number): Promise<Row[]> {
  for (let attempt = 0; ; attempt++) {
    const rows = (await get(runtime, "/rows")) as Row[];
    if (wakes(rows).length >= count || attempt === 40) return rows;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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
