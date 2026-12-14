import { jsonValue } from "iterate/validation";
import * as v from "valibot";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";

const keyPart = v.pipe(v.string(), v.minLength(1));
const normalizedKey = v.pipe(
  keyPart,
  v.maxLength(200, "normalized schedule key exceeds 200 characters"),
  v.check((value) => !(value in Object.prototype)),
);
export const ScheduleKey = v.pipe(
  v.union([keyPart, v.strictTuple([keyPart, keyPart])]),
  v.transform((value) => (typeof value === "string" ? value : JSON.stringify(value))),
  normalizedKey,
);
export const ScheduleReceipt = v.object({
  key: normalizedKey,
  scheduledAtOffset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
});
const instant = v.pipe(
  v.string(),
  v.isoTimestamp(),
  v.check((value) => Date.parse(value) > 0, "invalid instant"),
);
const delay = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(365 * 24 * 60 * 60 * 1000));
const operatorControlEvents = new Set([
  "events.iterate.com/itx/paused",
  "events.iterate.com/itx/resumed",
  "events.iterate.com/itx/subscription-delivery-resumed",
]);
const EventBody = v.strictObject({
  type: v.pipe(
    v.string(),
    v.minLength(1),
    v.check(
      (value) => !value.startsWith("events.iterate.com/itx/schedule-") && !operatorControlEvents.has(value),
      "scheduling and operator control events cannot be scheduled",
    ),
  ),
  payload: v.optional(v.record(v.string(), jsonValue)),
  metadata: v.optional(v.record(v.string(), jsonValue)),
});

export const ScheduledAppendInput = v.pipe(
  v.strictObject({
    key: ScheduleKey,
    when: v.union([
      v.strictObject({ at: instant }),
      v.strictObject({ afterMs: delay }),
      v.strictObject({ afterMs: v.pipe(delay, v.minValue(1000)), continues: v.literal(true) }),
      v.strictObject({ everyMs: v.pipe(delay, v.minValue(1000)) }),
    ]),
    events: v.pipe(v.array(EventBody), v.minLength(1), v.maxLength(100)),
  }),
  v.check(
    (value) => JSON.stringify(value).length <= 64 * 1024,
    "schedule exceeds 65,536 serialized characters",
  ),
);

export const ScheduledAppendCancelled = v.strictObject({
  key: ScheduleKey,
  ifScheduledAtOffset: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
});
export type ScheduledAppendCancelled = v.InferOutput<typeof ScheduledAppendCancelled>;
export const ScheduledAppendSettled = v.strictObject({
  key: ScheduleKey,
  scheduledAtOffset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  at: v.optional(instant),
  error: v.optional(v.pipe(v.string(), v.maxLength(2000))),
});
export type ScheduledAppendSettled = v.InferOutput<typeof ScheduledAppendSettled>;

export type ScheduledAppend = v.InferOutput<typeof ScheduledAppendInput> & {
  nextAt: string;
  scheduledAtOffset: number;
  source?: StreamEventInput["source"];
  failure?: { error: string; offset: number };
};

export function reduceScheduledAppends(
  schedules: Record<string, ScheduledAppend>,
  event: StreamEvent,
): Record<string, ScheduledAppend> {
  if (event.ephemeral) return schedules;
  switch (event.type) {
    case "events.iterate.com/itx/schedule-set": {
      const input = event.payload as v.InferOutput<typeof ScheduledAppendInput>;
      return {
        ...schedules,
        [input.key]: {
          ...input,
          nextAt:
            "at" in input.when
              ? input.when.at
              : new Date(
                  Date.parse(event.createdAt) +
                    ("afterMs" in input.when ? input.when.afterMs : input.when.everyMs),
                ).toISOString(),
          scheduledAtOffset: event.offset,
          source: event.source,
        },
      };
    }
    case "events.iterate.com/itx/schedule-cancelled": {
      const input = event.payload as ScheduledAppendCancelled;
      const row = schedules[input.key];
      if (!row || (input.ifScheduledAtOffset && input.ifScheduledAtOffset !== row.scheduledAtOffset))
        return schedules;
      const next = { ...schedules };
      delete next[input.key];
      return next;
    }
    case "events.iterate.com/itx/schedule-fired":
    case "events.iterate.com/itx/schedule-failed": {
      const input = event.payload as ScheduledAppendSettled;
      const row = schedules[input.key];
      if (!row || row.scheduledAtOffset !== input.scheduledAtOffset) return schedules;
      if ("everyMs" in row.when && input.at !== row.nextAt) return schedules;
      const next = { ...schedules };
      if (event.type === "events.iterate.com/itx/schedule-failed")
        next[input.key] = {
          ...row,
          failure: { error: input.error || "scheduled append failed", offset: event.offset },
        };
      else if ("everyMs" in row.when) {
        const due = Date.parse(row.nextAt);
        const ticks = Math.floor(Math.max(0, Date.parse(event.createdAt) - due) / row.when.everyMs) + 1;
        next[input.key] = {
          ...row,
          nextAt: new Date(due + ticks * row.when.everyMs).toISOString(),
        };
      } else delete next[input.key];
      return next;
    }
    default:
      return schedules;
  }
}
