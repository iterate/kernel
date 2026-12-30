import * as v from "valibot";

/** Opaque provenance supplied by the caller; the kernel preserves it without interpreting it. */
export const RunOrigin = v.objectWithRest({
  offset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  partIndex: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
}, v.unknown());
export type RunOrigin = v.InferOutput<typeof RunOrigin>;

export const RunRequested = v.object({
  code: v.pipe(v.string(), v.minLength(1)),
  turn: v.optional(v.pipe(v.string(), v.regex(/^\/.*@[1-9][0-9]*$/))),
  session: v.optional(v.pipe(v.string(), v.regex(/^\/[^@]+$/))),
  origin: v.optional(RunOrigin),
  environment: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
export type RunRequested = v.InferOutput<typeof RunRequested>;
const RunFailureKind = v.picklist(["runtime", "deadline", "interrupted"]);
export const RunSettled = v.object({
  requestOffset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  settlement: v.variant("status", [
    v.object({ status: v.literal("succeeded"), result: v.optional(v.unknown()) }),
    v.object({ status: v.literal("failed"), error: v.string(), failureKind: RunFailureKind }),
  ]),
});
export const RunFailure = v.object({ failureKind: RunFailureKind });
export type RunSettled = v.InferOutput<typeof RunSettled>;
export type RunSettlement = RunSettled["settlement"];

export const RUN_DEADLINE_MS = 10 * 60_000;

export const RunEventCatalog = {
  events: {
    "events.iterate.com/itx/run-requested": {
      description:
        "A durable offline script this context is asked to run once, against its own itx, by whoever appended it (source.principal); the event's offset is the run. Persistable JSON results only.",
      payloadSchema: RunRequested,
    },
    "events.iterate.com/itx/run-settled": {
      description:
        "What the durable requested script returned (JSON-persistable), or how it failed; a run the context's restart interrupted is settled here too, never re-run.",
      payloadSchema: RunSettled,
    },
  },
};
