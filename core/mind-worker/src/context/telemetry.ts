import * as cloudflareWorkers from "cloudflare:workers";
import type { ItxHostRoot } from "core-itx";
import type { ItxTracingApi } from "iterate/api";
import { codedError } from "iterate/lib";
import type { StreamEvent } from "iterate/stream/processor";
import type { Door } from "iterate/workers";
import * as v from "valibot";
import { assertDeliveryCaller } from "./hop-caller.ts";

const MAX_OPEN_SPANS = 64;
const MAX_NESTED_SPANS = 8;
const MAX_SPAN_ATTRS = 32;

const SpanAttributeValue = v.union([v.string(), v.pipe(v.number(), v.finite()), v.boolean()]);
const SpanAttributesSchema = v.pipe(
  v.record(v.pipe(v.string(), v.minLength(1), v.maxLength(128)), v.optional(SpanAttributeValue)),
  v.check((value) => Object.keys(value).length <= MAX_SPAN_ATTRS),
);
const SpanSpecSchema = v.strictObject({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  attributes: v.optional(SpanAttributesSchema),
});
const SpanInputSchema = v.union([
  SpanSpecSchema,
  v.pipe(v.array(SpanSpecSchema), v.minLength(1), v.maxLength(MAX_NESTED_SPANS)),
]);
const SpanUpdateSchema = v.strictObject({
  name: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  attributes: v.optional(SpanAttributesSchema),
  index: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
const SpanEndSchema = v.strictObject({
  attributes: v.optional(SpanAttributesSchema),
  errorType: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  index: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});

type SpanTracing = Pick<Tracing, "startActiveSpan">;
const openSpansByOwner = new WeakMap<object, Map<string, Span[]>>();

function boundedAttributes(
  attrs: Record<string, string | number | boolean | undefined> | undefined,
  extra?: Record<string, string | number | boolean>,
): Record<string, string | number | boolean | undefined> {
  const out: Record<string, string | number | boolean | undefined> = {};
  if (attrs)
    for (const [k, v] of Object.entries(attrs))
      if (v !== undefined) out[k] = typeof v === "string" ? v.slice(0, 256) : v;
  return extra ? { ...out, ...extra } : out;
}

export function tracingRoot(
  path: string,
  owner: object,
  getTracing: () => SpanTracing | undefined = () => (cloudflareWorkers as { tracing?: SpanTracing }).tracing,
): ItxTracingApi {
  let open = openSpansByOwner.get(owner);
  if (!open) {
    open = new Map();
    openSpansByOwner.set(owner, open);
  }
  const endAll = (spans: Span[], errorType?: string) => {
    for (let i = spans.length - 1; i >= 0; i--) {
      if (errorType) spans[i]!.setAttribute("error.type", errorType);
      spans[i]!.end();
    }
  };
  return {
    startSpan: async (input) => {
      const parsed = v.parse(SpanInputSchema, input);
      const tracing = getTracing();
      if (!tracing) return "";
      const specs = Array.isArray(parsed) ? parsed : [parsed];
      const spans: Span[] = [];
      const openNested = (i: number) => {
        if (i >= specs.length) return;
        const spec = specs[i]!;
        tracing.startActiveSpan(spec.name, (span) => {
          span.setAttributes(boundedAttributes(spec.attributes, { "iterate.path": path }));
          spans.push(span);
          openNested(i + 1);
        });
      };
      openNested(0);
      while (open.size >= MAX_OPEN_SPANS) {
        const oldest = open.keys().next().value;
        if (!oldest) break;
        const stale = open.get(oldest);
        open.delete(oldest);
        if (stale) endAll(stale, "evicted");
      }
      const id = crypto.randomUUID();
      open.set(id, spans);
      return id;
    },
    updateSpan: async (id, input) => {
      if (typeof id !== "string" || !id) return;
      const spans = open.get(id);
      if (!spans) return;
      const update = v.parse(SpanUpdateSchema, input);
      const span = spans[update.index ?? spans.length - 1];
      if (!span) return;
      if (update.name) span.updateName(update.name);
      if (update.attributes) span.setAttributes(boundedAttributes(update.attributes));
    },
    endSpan: async (id, input) => {
      if (typeof id !== "string" || !id) return;
      const spans = open.get(id);
      if (!spans) return;
      open.delete(id);
      const finish = input === undefined ? undefined : v.parse(SpanEndSchema, input);
      if (finish?.attributes) {
        const target = spans[finish.index ?? spans.length - 1];
        target?.setAttributes(boundedAttributes(finish.attributes));
      }
      endAll(spans, finish?.errorType);
    },
  };
}

export const telemetryRoots = (egress: () => Pick<Door, "queryTelemetry" | "sendEvents">) =>
  ({
    telemetry: {
      description:
        "the mind's telemetry as SQL, its last day unless `{ hours }` says: `telemetry.query(\"SELECT level, count() AS n FROM logs.workersLogs GROUP BY level\")` over one of Cloudflare's own datasets (`logs.workersLogs`, `logs.traces`, `logs.issues`, `events.workersInvocations`, `metrics`) with no token, or over the tables `events`, `logs` and `spans` when the stack has them",
      build: () => ({
        query: async (sql: string, options?: { hours?: number }) => {
          const answered = await egress().queryTelemetry(String(sql), options?.hours);
          if ("refused" in answered)
            throw codedError(answered.refused.code, answered.refused.message);
          return answered;
        },
      }),
    },
    tracing: {
      description:
        "host tracing spans for loaded code: `tracing.startSpan(spec | specs)` → id · `tracing.updateSpan(id, { name?, attributes?, index? })` · `tracing.endSpan(id, { attributes?, errorType?, index? })`",
      everyContext: true,
      ofItsContext: true,
      build: ({ path, connections }) => connections && tracingRoot(path, connections),
    },
    platformHook: {
      description:
        "the platform's own subscriber of every durable event here: an ordered row's target, called by the delivery loop alone",
      build: ({ caller }) => ({
        deliverEvents: async (events: StreamEvent[]) => {
          await assertDeliveryCaller(
            caller().delivery,
            "platformHook.deliverEvents",
            JSON.stringify(events),
          );
          await egress().sendEvents(events);
        },
        deliverEvent: async (event: StreamEvent) => {
          await assertDeliveryCaller(
            caller().delivery,
            "platformHook.deliverEvent",
            JSON.stringify(event),
          );
          await egress().sendEvents([event]);
        },
      }),
    },
  }) satisfies Record<string, ItxHostRoot>;

export const PLATFORM_WAKE_EVENTS = [
  {
    type: "events.iterate.com/itx/subscription-configured",
    idempotencyKey: "itx/platform-subscription",
    payload: {
      name: "platform",
      target: "itx.builtins.platformHook.deliverEvents",
      afterOffset: 0,
    },
  },
] as const;
