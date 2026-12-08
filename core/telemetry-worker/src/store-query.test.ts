// The cut of a query over Cloudflare's own datasets (./store-query.ts), with no network, and the
// `Telemetry` entrypoint (./rpc.ts) that runs it on a stand-in Analytics SQL binding. Every SQL
// shape asserted here was sent to Cloudflare's Analytics SQL API on 22 Nov 2026 and taken.
import assert from "node:assert/strict";
import { test } from "node:test";
import { errorCode } from "iterate/lib";
import { proveTheCut, storeQuery } from "./store-query.ts";

const OWN = ["iterate-example-com-mind", "iterate-example-com-boundary"];
// the cut's shape is the same for any list: most tests here give the logs the same two names
const scope = { own: OWN, logs: OWN, metricsDataset: "iterate_example_com_metrics" };
const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const cut = (sql: string, hours?: number) => storeQuery(sql, scope, hours, NOW);

void test("WHOSE ROWS: the logs, issues and invocations of every Worker of the stack; the spans of the mind's own Workers alone", () => {
  const stack = [
    ...OWN,
    "iterate-example-com-auth",
    "iterate-example-com-secrets",
    "iterate-example-com-telemetry",
  ];
  const read = (sql: string) =>
    Object.entries(storeQuery(sql, { ...scope, logs: stack }, 24, NOW).params)
      .filter(([name]) => name.startsWith("itx_worker_"))
      .map(([, worker]) => worker);
  for (const dataset of ["logs.workersLogs", "logs.issues", "events.workersInvocations"])
    assert.deepEqual(read(`SELECT count() FROM ${dataset}`), stack, dataset);
  // a span of the vault's outbound fetch can hold a secret's value: the vault's spans stay out
  assert.deepEqual(read("SELECT count() FROM logs.traces"), OWN);
  assert.match(
    storeQuery("SELECT count() FROM logs.traces", { ...scope, logs: stack }, 24, NOW).query,
    /WHERE \(serviceName IN \(\$itx_worker_0, \$itx_worker_1\) AND startTime >= \$itx_since\) AND \(TRUE\)/,
  );
});

const refusedWith = (sql: string, words: RegExp, hours?: number) =>
  assert.throws(
    () => cut(sql, hours),
    (error: unknown) => errorCode(error) === "INVALID_INPUT" && words.test(String(error)),
  );

void test("the cut is the left side of an AND whose right side is the caller's whole WHERE, an OR in it", () => {
  const run = cut(
    "SELECT level, count() AS n FROM logs.workersLogs WHERE (level = 'error') OR (1 = 1) GROUP BY level HAVING count() > 0 ORDER BY n DESC",
  );
  assert.equal(
    run.query,
    `SELECT level, count() AS n FROM logs.workersLogs WHERE (scriptName IN ($itx_worker_0, $itx_worker_1) AND timestamp >= $itx_since) AND ((level = 'error') OR (1 = 1)) GROUP BY level HAVING count() > 0 ORDER BY n DESC LIMIT 1000`,
  );
  assert.deepEqual(run.params, {
    itx_since: "2026-11-21T12:00:00.000Z",
    itx_worker_0: "iterate-example-com-mind",
    itx_worker_1: "iterate-example-com-boundary",
  });
  assert.equal(run.dataset, "logs.workersLogs");
});

void test("at most 1,000 rows: a larger LIMIT comes down, a smaller one stays, none gets one", () => {
  const from = `FROM events.workersInvocations WHERE (scriptName IN ($itx_worker_0, $itx_worker_1) AND timestamp >= $itx_since) AND (TRUE)`;
  assert.equal(
    cut("SELECT status FROM events.workersInvocations LIMIT 5000 OFFSET 2").query,
    `SELECT status ${from} LIMIT 1000 OFFSET 2`,
  );
  assert.equal(cut("SELECT status FROM events.workersInvocations LIMIT 10").query, `SELECT status ${from} LIMIT 10`);
});

void test("unsafe SQL shapes and foreign datasets are refused", () => {
  for (const [sql, words] of [
    ["SELECT 1 FROM logs.traces; SELECT 2 FROM logs.traces", /`;`/],
    ["SELECT 1 FROM logs.traces -- x", /a comment/],
    ["SELECT url FROM logs.traces WHERE traceId = $1", /parameter/],
    ["SELECT t.url FROM logs.traces t JOIN logs.workersLogs l ON l.traceId = t.traceId", /a JOIN/],
    ["SELECT url FROM logs.traces UNION SELECT url FROM logs.workersLogs", /a UNION/],
    ["SELECT url FROM logs.traces WHERE traceId IN (SELECT traceId FROM logs.issues)", /a subquery/],
    ["SELECT count() FROM events.httpRequests", /names none of Cloudflare's datasets/],
    ["SELECT 'x' AS scriptName FROM logs.workersLogs", /alias named scriptname/],
  ] as const)
    refusedWith(sql, words);
});

void test("proveTheCut rejects lifted OR, altered dataset, or missing parameter", () => {
  const sql = "SELECT 1 FROM logs.traces WHERE ((spanName = 'a') OR (spanName = 'b'))";
  const run = cut(sql);
  const table = "logs.traces";
  const tableAt = sql.indexOf(table);
  const cutText = `serviceName IN ($itx_worker_0, $itx_worker_1) AND startTime >= $itx_since`;
  const theirs = "((spanName = 'a') OR (spanName = 'b'))";
  assert.doesNotThrow(() => proveTheCut(run.query, run.params, { cut: cutText, theirs, table, tableAt }));
  for (const [query, params] of [
    [run.query.replace("since) AND (", "since) OR ("), run.params],
    [run.query.replace("FROM logs.traces", "FROM logs.issues"), run.params],
    [run.query, { itx_since: "x", itx_worker_0: "x" }],
  ] as const)
    assert.throws(
      () => proveTheCut(query, params, { cut: cutText, theirs, table, tableAt }),
      (error: unknown) => errorCode(error) === "INVALID_INPUT",
    );
});
