// The cut of a query over the telemetry tables (./query.ts), with no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { errorCode } from "iterate/lib";
import { COLUMNS, refusalAsAnswer, scoped } from "./query.ts";

const OWN = ["iterate-example-com-mind", "iterate-example-com-boundary"];
const cut = (sql: string) => scoped(sql, { own: OWN, logs: OWN }, 1);

void test("COLUMNS are each table's schema, and the partition for events and logs", () => {
  for (const [table, columns] of Object.entries(COLUMNS)) {
    const schema = JSON.parse(
      readFileSync(
        fileURLToPath(new URL(`../schemas/${table}.json`, import.meta.url).href),
        "utf8",
      ),
    ) as { fields: { name: string }[] };
    const names = schema.fields.map((field) => field.name);
    assert.deepEqual(
      [...columns].sort(),
      [...names, ...(table === "spans" ? [] : ["__ingest_ts"])].sort(),
      table,
    );
  }
});

void test("a column that no table of the query has is refused before the query is sent, with the columns that they have", () => {
  assert.throws(
    () => cut("SELECT * FROM events ORDER BY createdAt DESC LIMIT 5"),
    (error: unknown) =>
      errorCode(error) === "INVALID_INPUT" &&
      (error as Error).message.startsWith(
        "itx.telemetry.query: no column createdAt in events: events has __ingest_ts, timestamp, worker, path, offset, type, actor, cause_chain, cause_depth, cause_parent, payload, payload_bytes (",
      ),
  );
  // a quoted name is read as written, and every column is in lower case
  assert.throws(() => cut(`SELECT "Timestamp" FROM events`), /no column Timestamp in events/);
  assert.throws(() => cut("SELECT e.level FROM events e"), /no column level in events/);
  assert.throws(
    () =>
      cut("SELECT count(*) FROM logs l JOIN spans s ON l.trace_id = s.trace_id WHERE s.nope = 1"),
    /no column nope in logs or spans: logs has __ingest_ts, .*; spans has timestamp, /,
  );
  assert.throws(() => cut("SELECT __ingest_ts FROM spans"), /no column __ingest_ts in spans/);
});

void test("a query that names its tables' columns, its own aliases and no column at all passes", () => {
  for (const sql of [
    "SELECT * FROM events",
    "SELECT count(*) AS n, type FROM events GROUP BY type ORDER BY n DESC",
    "SELECT e.type, e.* FROM events e WHERE e.__ingest_ts > now() - interval '1 hour'",
    `SELECT "offset", date_trunc('hour', timestamp) AS h FROM events GROUP BY h`,
    "SELECT t.a FROM (SELECT type AS a FROM events) t",
    "SELECT t.b FROM (SELECT type FROM events) t(b)",
    "SELECT l.body, s.name FROM logs l JOIN spans s ON l.trace_id = s.trace_id",
    "SELECT level FROM logs WHERE exception IS NOT NULL AND stack LIKE '%createdAt%'",
    "SELECT attributes, http_status FROM spans WHERE duration_ms > 100",
    "SELECT current_date, 1, 'createdAt' FROM events",
  ])
    assert.equal(cut(sql).engine, "basin", sql);
});

void test("a refused query is an answer that holds the refusal, and any other failure is still thrown", async () => {
  const answered = await refusalAsAnswer(() => cut("SHOW TABLES"));
  assert.ok("refused" in answered);
  assert.equal(answered.refused.code, "INVALID_INPUT");
  assert.match(answered.refused.message, /^itx\.telemetry\.query: /);
  assert.deepEqual(await refusalAsAnswer(async () => ({ rows: [] })), { rows: [] });
  await assert.rejects(
    refusalAsAnswer(async () => Promise.reject(new Error("no answer"))),
    /no answer/,
  );
});
