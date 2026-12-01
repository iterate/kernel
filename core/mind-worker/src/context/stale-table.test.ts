// stale-table.test.ts — a context runs a call that says which table routed it only when that
// table is still its own, in workerd (./fixtures/stale-table.ts;
// core/itx/src/context/rule-snapshots.ts `StaleTable` says why). The real context's class: a call
// with the table's version runs, a call with an older version is answered the table and writes
// nothing, and the version of another context's table says nothing here.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

type Table = { version: string; rules?: { match: unknown }[] };
type Answer = { ok: boolean; staleTable?: Table };

const noted = (types: string[]) => types.filter((type) => type === "demo/noted").length;

test(
  "a call runs when the table that routed it is the context's, and is answered the table, unrun, when it is not",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    // born by a call with no version
    expect(await get(runtime, "/call?at=/elsewhere")).toEqual({ ok: true });
    const first = (await get(runtime, "/table")) as Table;
    expect(await get(runtime, `/call?version=${first.version}`)).toEqual({ ok: true });
    expect(noted((await get(runtime, "/types")) as string[])).toBe(2);

    await get(runtime, "/rule");
    const refused = (await get(runtime, `/call?version=${first.version}`)) as Answer;
    expect(refused.ok).toBe(false);
    expect(refused.staleTable?.version).not.toBe(first.version);
    expect(refused.staleTable?.rules).toHaveLength((first.rules?.length ?? 0) + 1);
    // the call did not run: nothing of it is on the log
    expect(noted((await get(runtime, "/types")) as string[])).toBe(2);

    // routed again by the table it was answered, it runs
    expect(await get(runtime, `/call?version=${refused.staleTable!.version}`)).toEqual({
      ok: true,
    });
    // the version of another context's table is not this table's to judge
    expect(await get(runtime, `/call?at=/elsewhere&version=${first.version}`)).toEqual({
      ok: true,
    });
    expect(noted((await get(runtime, "/types")) as string[])).toBe(4);
  },
);

// A context on code from before this check runs such a call unchecked (at a changeover of the
// stack, a resolver on the new code reaches one). `at=/elsewhere` is that call here: its version
// is not this table's to judge, so no check is made.
test(
  "a call that is run with no check of its table is still resolved by the context's own table: a name that was masked meanwhile is refused",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    expect(await get(runtime, "/call?at=/elsewhere")).toEqual({ ok: true });
    const before = (await get(runtime, "/table")) as Table;
    await get(runtime, "/mask");
    // routed by the table from before the mask, and not checked
    expect(await get(runtime, `/call?at=/elsewhere&version=${before.version}`)).toEqual({
      ok: false,
      refused: "NO_ITX_EXPRESSION_MATCH",
    });
    expect(noted((await get(runtime, "/types")) as string[])).toBe(1);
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

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/stale-table.ts", import.meta.url).href)],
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
