import { z } from "zod";

/** Opaque provenance supplied by the caller; the kernel preserves it without interpreting it. */
export const RunOrigin = z.object({
  offset: z.number().int().positive(),
  partIndex: z.number().int().nonnegative().optional(),
}).catchall(z.unknown());
export type RunOrigin = z.infer<typeof RunOrigin>;

export const RunRequested = z.object({
  code: z.string().min(1),
  turn: z
    .string()
    .regex(/^\/.*@[1-9][0-9]*$/)
    .optional(),
  session: z
    .string()
    .regex(/^\/[^@]+$/)
    .optional(),
  origin: RunOrigin.optional(),
  environment: z.number().int().nonnegative().optional(),
});
export type RunRequested = z.infer<typeof RunRequested>;
const RunFailureKind = z.enum(["runtime", "deadline", "interrupted"]);
export const RunSettled = z.object({
  requestOffset: z.number().int().positive(),
  settlement: z.discriminatedUnion("status", [
    z.object({ status: z.literal("succeeded"), result: z.unknown().optional() }),
    z.object({ status: z.literal("failed"), error: z.string(), failureKind: RunFailureKind }),
  ]),
});
export const RunFailure = z.object({ failureKind: RunFailureKind });
export type RunSettled = z.infer<typeof RunSettled>;
export type RunSettlement = RunSettled["settlement"];

export const RUN_DEADLINE_MS = 10 * 60_000;

export const RunEventCatalog = {
  events: {
    "events.iterate.com/itx/run-requested": {
      description:
        "A script this context is asked to run once, against its own itx, by whoever appended it (source.principal); the event's offset is the run.",
      payloadSchema: RunRequested,
    },
    "events.iterate.com/itx/run-settled": {
      description:
        "What the requested script returned, or how it failed; a run the context's restart interrupted is settled here too, never re-run.",
      payloadSchema: RunSettled,
    },
  },
};
