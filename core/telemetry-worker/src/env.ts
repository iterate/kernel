// env.ts — THE TELEMETRY WORKER'S BINDINGS, as core/alchemy/src/stack.ts makes them.
import type { Pipeline } from "cloudflare:pipelines";
import type { EventsRow } from "./events-row.ts";
import type { LogRow, SpanRow } from "./otlp.ts";
import type { FailedTrace } from "./tail.ts";

export type Env = {
  /** The config that every Worker of the mind gets, with this Worker's own fields, as JSON, and
   *  its secrets beside it (./config.ts reads them all). A secret is never returned or logged. */
  ITERATE: string;
  /** The next five are a stack's with telemetry tables alone (core/alchemy/src/stack.ts): a stack
   *  with no telemetry token has no tables, no stream and no export of logs and spans. */
  ITERATE__OTLP_SECRET?: string;
  ITERATE__CATALOG_TOKEN?: string;
  LOGS?: Pipeline<LogRow>;
  SPANS?: Pipeline<SpanRow>;
  EVENTS?: Pipeline<EventsRow>;
  /** Cloudflare's Analytics SQL over the whole account, with no token (./store-query.ts cuts it). */
  ANALYTICS: AnalyticsSQLBinding;
  METRICS: AnalyticsEngineDataset;
  /** The stack's one queue of Cloudflare events, which the boundary consumes: the tail's failed
   *  traces go on it (./tail.ts). */
  CLOUDFLARE_EVENTS: Queue<FailedTrace>;
  /** How many failed traces of one Worker the tail sends in a minute. */
  FAILED_TRACES: RateLimit;
};
