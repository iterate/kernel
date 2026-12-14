// config.ts — THE TELEMETRY WORKER'S SETTINGS: the config that every Worker of the mind gets
// (iterate/mind-config), and this Worker's own fields. The stack writes the fields into the
// variable `ITERATE`, and each secret as a secret variable of its own, `ITERATE__<NAME>`.
import { redacted } from "iterate/app-config";
import { mindConfigOf } from "iterate/mind-config";
import * as v from "valibot";

const own = {
  /** The Cloudflare account of the stack: both SQL APIs are addressed by it. */
  accountId: v.pipe(v.string(), v.minLength(1)),
  /** The R2 bucket whose data catalog holds the tables `events`, `logs` and `spans`, on a stack
   *  that has them. */
  telemetryBucketName: v.optional(v.pipe(v.string(), v.minLength(1))),
  /** The Analytics Engine dataset that a query reads as `metrics`. */
  metricsDatasetName: v.pipe(v.string(), v.minLength(1)),
  /** The Workers whose logs and spans a query reads whole: the mind's own. Of the stack's other
   *  Workers a query reads the spans without a request's detail. */
  workerNamesThatQueriesReadWhole: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1)),
  /** The Workers whose log lines a query reads: every Worker of the stack (mind, boundary, auth,
   *  secrets, telemetry), so a mind sees a crash of any. Spans are not in it: a span of the
   *  vault's outbound fetch can hold a secret's value, in a URL or a header. */
  workerNamesWhoseLogsQueriesRead: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.minLength(1)),
  /** What a row of `events` names as its writer, in the column `worker`: the mind Worker's name,
   *  or `external-mind` when the mind runs outside the stack and no Worker writes its events. */
  eventsWriterName: v.pipe(v.string(), v.minLength(1)),
  /** The name of the stack's queue of Cloudflare events: a trace of its own delivery is never
   *  sent on it (./tail.ts). */
  cloudflareEventsQueueName: v.pipe(v.string(), v.minLength(1)),
  /** What Cloudflare's OpenTelemetry export proves itself with. Set by the secret variable
   *  `ITERATE__OTLP_SECRET`, on a stack that has telemetry tables. */
  otlpSecret: v.optional(redacted(v.pipe(v.string(), v.minLength(1)))),
  /** The API token that reads `events`, `logs` and `spans` (R2 SQL), set by the secret variable
   *  `ITERATE__CATALOG_TOKEN` when telemetry tables are enabled. */
  catalogToken: v.optional(redacted(v.pipe(v.string(), v.minLength(1)))),
};

// A Worker's `env` is one object for the life of its isolate, so it keys the memo: the config is
// parsed at an isolate's first use of it, and a malformed one throws there, naming its field.
const parsed = new WeakMap<object, ReturnType<typeof mindConfigOf<typeof own>>>();

export function telemetryWorkerConfigOf(env: object) {
  const config = parsed.get(env) || mindConfigOf(env, own);
  parsed.set(env, config);
  return config;
}
