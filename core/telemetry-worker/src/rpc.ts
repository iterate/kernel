// rpc.ts — TELEMETRY AS THE BOUNDARY CALLS IT: the `Telemetry` entrypoint, which is
// `TelemetryService` (iterate/workers). It answers a mind's query, lands its events, counts them in
// `metrics` (./event-points.ts) and writes its metrics. A query over Cloudflare's own datasets
// (./store-query.ts) runs on the Analytics SQL binding with no token; one over the telemetry
// tables (./query.ts) needs the stack's token.
import { WorkerEntrypoint } from "cloudflare:workers";
import * as v from "valibot";
import { isTelemetryDatasetQuery } from "iterate/api";
import { codedError, errorCode } from "iterate/lib";
import type { TelemetryService } from "iterate/workers";
import { readBounded, ROW_MAX_BYTES, sends, sized } from "./bounds.ts";
import { telemetryWorkerConfigOf } from "./config.ts";
import type { Env } from "./env.ts";
import { writeEventPoints } from "./event-points.ts";
import { type EventsRow, eventsRow } from "./events-row.ts";
import { MAX_ROWS, refusalAsAnswer, scoped } from "./query.ts";
import { type StoreRun, storeQuery } from "./store-query.ts";

/** Plain sentence returned instead of an error when the stack holds no telemetry token, so it has
 *  no telemetry tables. */
const TELEMETRY_TABLES_OFF =
  "telemetry tables are off on this stack: query Cloudflare's own datasets (logs.workersLogs, logs.traces, logs.issues, events.workersInvocations) or metrics";

export class Telemetry extends WorkerEntrypoint<Env> implements TelemetryService {
  async query(...[sql, hours]: Parameters<TelemetryService["query"]>) {
    return refusalAsAnswer(() => this.#query(sql, hours));
  }

  async #query(sql: string, hours?: number) {
    const config = telemetryWorkerConfigOf(this.env);
    const own = config.workerNamesThatQueriesReadWhole;
    const logs = config.workerNamesWhoseLogsQueriesRead;
    const run = isTelemetryDatasetQuery(String(sql))
      ? {
          engine: "store" as const,
          ...storeQuery(sql, { own, logs, metricsDataset: config.metricsDatasetName }, hours),
        }
      : scoped(sql, { own, logs }, hours);
    const started = Date.now();
    let outcome: number | string = "unanswered";
    let cloudflareCode: number | undefined;
    try {
      if (run.engine === "store") {
        const rows = await this.#storeRows(run);
        outcome = rows.length;
        return {
          rows,
          sql: run.query,
          dataset: run.dataset,
          ...(rows.length >= MAX_ROWS && { truncated: true as const }),
        };
      }
      const token = config.catalogToken;
      if (!token) {
        outcome = "off";
        return { rows: [], sql: run.sql, notice: TELEMETRY_TABLES_OFF };
      }
      const rows = await this.#tableRows(run.sql, token.exposeSecret());
      outcome = rows.length;
      return { rows, sql: run.sql, ...(rows.length >= MAX_ROWS && { truncated: true as const }) };
    } catch (error) {
      // the code alone: an error's text may hold Cloudflare's words, which are never logged
      outcome = errorCode(error) ?? "failed";
      cloudflareCode = (error as { cloudflareCode?: number }).cloudflareCode;
      throw error;
    } finally {
      const ms = Date.now() - started;
      const dataset = run.engine === "store" ? run.dataset : undefined;
      console.log({
        event: "telemetry.query",
        engine: run.engine,
        dataset,
        ms,
        outcome,
        cloudflareCode,
      });
    }
  }

  /** A failed send throws and the whole batch comes again, so a row may land twice (dedupe on path
   *  and offset). A row over ROW_MAX_BYTES would hold every later event back: it is dropped from the
   *  stream, and still counted in `metrics`. The points go after the stream's sends, so a batch
   *  that comes again is counted once. */
  async sendEvents(events: Parameters<TelemetryService["sendEvents"]>[0]) {
    const worker = telemetryWorkerConfigOf(this.env).eventsWriterName;
    const all = events.map((event) => eventsRow(event, worker));
    const rows: { row: EventsRow; bytes: number }[] = [];
    let dropped = 0;
    for (const row of all.map(sized)) {
      if (row.bytes > ROW_MAX_BYTES) dropped++;
      else rows.push(row);
    }
    if (dropped > 0)
      console.warn({
        event: "telemetry.events-dropped",
        message: "rows over 1 MB, which no stream takes, never reach the events table",
        count: dropped,
      });
    // a stack with no telemetry tables has no stream: its events are counted in `metrics` alone
    if (this.env.EVENTS) for (const chunk of sends(rows)) await this.env.EVENTS.send(chunk);
    writeEventPoints(this.env.METRICS, all);
  }

  async writeMetrics(points: Parameters<TelemetryService["writeMetrics"]>[0]) {
    for (const point of v.parse(MetricPoints, points)) this.env.METRICS.writeDataPoint(point);
  }

  /** The binding reads the whole account: `run` holds the cut to the mind's own rows. Cloudflare's
   *  own words go on after ours (`storeError`), and the answer is held to ANSWER_MAX_BYTES of
   *  JSON. */
  async #storeRows(run: StoreRun): Promise<Record<string, unknown>[]> {
    const answer = await this.env.ANALYTICS.query({ query: run.query, params: run.params }).catch(
      (error: unknown) => {
        throw storeError(error);
      },
    );
    const rows = answer.data.slice(0, MAX_ROWS);
    if (new TextEncoder().encode(JSON.stringify(rows)).byteLength > ANSWER_MAX_BYTES)
      throw answerTooLarge();
    return rows;
  }

  async #tableRows(sql: string, token: string): Promise<Record<string, unknown>[]> {
    const config = telemetryWorkerConfigOf(this.env);
    const response = await fetch(
      `https://api.sql.cloudflarestorage.com/api/v1/accounts/${config.accountId}/basin-sql/query/${config.telemetryBucketName}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: sql }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    const text = await boundedText(response);
    const body = v.safeParse(BasinAnswer, jsonOrUndefined(text));
    if (response.ok && body.success && body.output.result) return body.output.result.rows;
    throw tablesError(response.status, (body.success ? body.output : undefined)?.errors?.[0]?.code, text);
  }
}

// 1,000 rows of the widest table, each cut at 96 KiB of text (otlp.ts), stay under it
const ANSWER_MAX_BYTES = 8 * 1024 * 1024;

const answerTooLarge = () =>
  codedError(
    "INVALID_INPUT",
    `itx.telemetry.query: the answer is over ${ANSWER_MAX_BYTES} bytes: select fewer columns or rows`,
  );

async function boundedText(response: Response): Promise<string> {
  const read = await readBounded(response.body, ANSWER_MAX_BYTES);
  if (!read) throw answerTooLarge();
  return read.text;
}

/** The refusals of Cloudflare's Analytics SQL that the proofs met (22 Nov 2026), each read off
 *  Cloudflare's words and said in a fixed sentence of our own. */
const STORE_REFUSALS: [RegExp, string][] = [
  [
    /\bMAX is not supported on sampled datasets/i,
    "MAX is not supported on a sampled dataset: use APPROX_MAX",
  ],
  [
    /\bMIN is not supported on sampled datasets/i,
    "MIN is not supported on a sampled dataset: use APPROX_MIN",
  ],
  [/unknown column/i, "a column that the dataset does not have"],
  [/function .* is not supported/i, "a function that Cloudflare's Analytics SQL does not support"],
  [
    /time range exceeds the maximum duration/i,
    "a time range over what one query of this dataset reads: ask fewer hours",
  ],
  [/subquer/i, "a subquery is not supported"],
];

/** The Analytics SQL binding's error as ours, with Cloudflare's own words after ours, for every
 *  dataset. The binding reads the whole account, so the words of an error that a row raised may
 *  quote a value of a row that the cut keeps out, another mind's among them: the minds of one
 *  account trust each other (Jonas, 4 Dec 2026: "we do want error text to be maximally verbose if
 *  it might help. the minds trust each other already"). The rows that a query answers stay cut. A refusal, which fails the same asked again (`retryable: false`,
 *  https://developers.cloudflare.com/workers/runtime-apis/bindings/analytics-sql/#errors), is
 *  INVALID_INPUT; a failure that may pass asked again keeps workerd's `retryable` stamp, so the
 *  hop reads it as the platform's (iterate/lib `failureKind`). */
function storeError(error: unknown): Error {
  const { retryable, message } = v.parse(StoreError, error instanceof Object ? error : {});
  const code = cloudflareCodeOf(error);
  const coded = code === undefined ? "" : ` (Cloudflare's code ${code})`;
  const said = saidBy("Cloudflare's Analytics SQL", message || "");
  const withCode = <T extends Error>(ours: T) =>
    code === undefined ? ours : Object.assign(ours, { cloudflareCode: code });
  if (retryable === false) {
    const known = STORE_REFUSALS.find(([words]) => words.test(message || ""));
    return withCode(
      codedError(
        "INVALID_INPUT",
        known
          ? `itx.telemetry.query: ${known[1]}${said} (docs/telemetry.md)`
          : `itx.telemetry.query: Cloudflare's Analytics SQL refused the query${coded}${said} (docs/telemetry.md)`,
      ),
    );
  }
  return withCode(
    Object.assign(
      new Error(`itx.telemetry.query: Cloudflare's Analytics SQL did not answer${coded}${said}`),
      retryable === true && { retryable: true },
    ),
  );
}

/** The refusals of R2 SQL, each said in a fixed sentence of our own. The words are those of
 *  Cloudflare's troubleshooting page (https://developers.cloudflare.com/r2-sql/troubleshooting/)
 *  and of Apache DataFusion, R2 SQL's engine; an unknown function, a failed cast and a column
 *  outside the GROUP BY were met live (4 Dec 2026). The first that R2 SQL's answer holds is said. */
const TABLES_REFUSALS: [RegExp, string][] = [
  [
    /no field named|unknown column|column\b.{0,200}\b(not found|does not exist)/i,
    "a column that the table does not have",
  ],
  [
    /invalid function|unknown function|function\b.{0,200}\b(not found|does not exist|is not supported)/i,
    "a function that R2 SQL does not have",
  ],
  [
    /must appear in the GROUP BY|non-aggregate values/i,
    "a selected column that is neither in the GROUP BY nor inside an aggregate",
  ],
  [/exactly 1 table in FROM/i, "a FROM that R2 SQL does not take: it reads one table"],
  [
    /cannot coerce|coercion|cannot (be )?cast|type mismatch|incompatible types/i,
    "a value whose type does not fit there, or a CAST that a row's value does not take",
  ],
  [
    /not (yet )?implemented|not (yet )?supported|unsupported/i,
    "SQL that R2 SQL does not support yet",
  ],
  [/parser ?error|syntax error|sql error/i, "SQL that R2 SQL does not read"],
];

/** R2 SQL's error as ours: a fixed sentence with its HTTP status and Cloudflare's numeric code,
 *  then R2 SQL's own words (`tablesWords`). They go on because the tables are the stack's own:
 *  every row is the mind's, and what the cut keeps of a span of the stack's other Workers is
 *  null before the caller's SQL reads it (./query.ts). A 400 is the query's own (R2 SQL's
 *  `invalid query`): it fails the same asked again, and the sentence says why when its answer
 *  (`text`, the whole body: its shape is not written down) holds a known refusal. */
function tablesError(status: number, code: number | undefined, text = ""): Error {
  const coded = `(HTTP ${status}${code === undefined ? "" : `, Cloudflare's code ${code}`})`;
  const known = TABLES_REFUSALS.find(([words]) => words.test(text));
  const said = saidBy("R2 SQL", tablesWords(text));
  const error =
    status === 400
      ? codedError(
          "INVALID_INPUT",
          `itx.telemetry.query: R2 SQL refused the query${known ? `: ${known[1]}` : ""} ${coded}${said} (docs/telemetry.md)`,
        )
      : new Error(`itx.telemetry.query: R2 SQL did not answer ${coded}${said}`);
  return code === undefined ? error : Object.assign(error, { cloudflareCode: code });
}

/** The messages of R2 SQL's answer when it is JSON with `errors` that hold one each, else the
 *  whole body as it came. */
function tablesWords(text: string): string {
  const body = v.safeParse(BasinAnswer, jsonOrUndefined(text));
  const messages = ((body.success ? body.output : undefined)?.errors || []).flatMap(({ message }) =>
    message ? [message] : [],
  );
  return messages.length > 0 ? messages.join("; ") : text;
}

const SAID_MAX_CHARS = 2_000;

/** Cloudflare's own words as the end of our sentence, on one line and at most SAID_MAX_CHARS. */
function saidBy(who: string, words: string): string {
  const line = words.replace(/\s+/g, " ").trim();
  if (!line) return "";
  const cut = line.length > SAID_MAX_CHARS ? `${line.slice(0, SAID_MAX_CHARS)}…` : line;
  return `. ${who} said: ${cut}`;
}

const StoreError = v.object({
  retryable: v.fallback(v.optional(v.boolean()), undefined),
  message: v.fallback(v.optional(v.string()), undefined),
});

/** Cloudflare's numeric error code on an error, when it has one. */
function cloudflareCodeOf(error: unknown): number | undefined {
  const code = error instanceof Object ? (error as { code?: unknown }).code : undefined;
  return typeof code === "number" && Number.isInteger(code) ? code : undefined;
}

// at most what one Analytics Engine data point takes
const MetricPoints = v.array(
  v.object({
    indexes: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(96))), v.maxLength(1))),
    blobs: v.optional(v.pipe(v.array(v.string()), v.maxLength(20))),
    doubles: v.optional(v.pipe(v.array(v.pipe(v.number(), v.finite())), v.maxLength(20))),
  }),
);

const BasinAnswer = v.object({
  // a refusal answers `"result": null` (met live, 4 Dec 2026)
  result: v.nullish(v.object({ rows: v.array(v.record(v.string(), v.unknown())) })),
  errors: v.optional(
    v.array(
      v.object({
        code: v.fallback(v.optional(v.pipe(v.number(), v.finite())), undefined),
        message: v.fallback(v.optional(v.string()), undefined),
      }),
    ),
  ),
});

function jsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
