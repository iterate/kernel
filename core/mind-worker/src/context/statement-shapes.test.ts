// statement-shapes.test.ts — in workerd (./fixtures/statement-shapes.ts): a Durable Object's own
// SQLite takes each statement that writes many rows from one json_each parameter, and the
// catalog's ones search by the primary key, never scan.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const PAGE_READ = "FROM events WHERE offset > ? ORDER BY offset LIMIT ?";

test(
  "a commit that no follower takes: one page read and one cursor statement, and every cursor is at the head",
  { timeout: 60_000 },
  async () => {
    await using runtime = await worker();
    const answer = (await get(runtime, "/followers")) as {
      head: number;
      copies: string[];
      statements: string[];
      cursors: number[];
    };
    expect(answer.statements.filter((query) => query.includes(PAGE_READ))).toHaveLength(1);
    expect(
      answer.statements.filter((query) => query.includes("subscription_cursors")),
    ).toEqual([expect.stringContaining("FROM json_each(?)")]);
    expect(answer.copies).toEqual(["/agents/a3"]);
    expect(answer.cursors).toEqual(Array(20).fill(answer.head));
  },
);

test(
  "a catalog row's facts move in one statement for each side of each index, by the primary key",
  { timeout: 60_000 },
  async () => {
    await using runtime = await worker();
    const answer = (await get(runtime, "/catalog")) as {
      moves: { query: string; plan: string[] }[];
      facts: Record<string, { k: string; v: string; active_at?: number }[]>;
    };
    const deletes = answer.moves.filter(({ query }) => query.startsWith("DELETE"));
    // `active` twice (the time, then the fact), `created` and `path` once
    expect(deletes).toHaveLength(4);
    expect(answer.moves.filter(({ query }) => query.startsWith("INSERT"))).toHaveLength(4);
    for (const { query, plan } of deletes) {
      expect(plan.join("\n"), query).toMatch(/SEARCH rcat_fact_\w+ USING PRIMARY KEY/);
      expect(plan.join("\n"), query).not.toMatch(/SCAN rcat_fact/);
    }
    expect(answer.facts.rcat_fact_active!.every((fact) => fact.active_at === 11)).toBe(true);
    for (const table of ["rcat_fact_active", "rcat_fact_created", "rcat_fact_path"]) {
      const facts = answer.facts[table]!;
      expect(facts, table).toHaveLength(8);
      expect(
        facts.filter((fact) => fact.k === "status").map((fact) => fact.v),
        table,
      ).toEqual(["closed"]);
    }
  },
);

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  const response = await runtime.dispatchFetch(`http://mind${path}`);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return JSON.parse(text);
}

async function worker() {
  const code = (
    await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/statement-shapes.ts", import.meta.url).href)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd", "worker", "browser"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    })
  ).outputFiles[0]!.text;
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm" as const, contents: code } },
          },
          env: { STORES: { type: "durable-object", worker: "mind", exportName: "Store" } },
          exports: { Store: { type: "durable-object", storage: "sqlite" } },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
