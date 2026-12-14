// Keep this a leaf module (Valibot only): browser clients bundle the Mind contract that names this
// catalog, so it must not pull core-processor.ts into a client.
import * as v from "valibot";

export const CONTEXT_ACTIVITY_PUSHED_TYPE = "events.iterate.com/itx/activity-pushed";
export const CONTEXT_ACTIVITY_POPPED_TYPE = "events.iterate.com/itx/activity-popped";
export const CONTEXT_SUMMARY_UPDATED_TYPE = "events.iterate.com/itx/context-summary-updated";
export const CONTEXT_AWAKE_CHANGED_TYPE = "events.iterate.com/itx/context-awake-changed";

export const CONTEXT_ACTIVITY_STACK_LIMIT = 32;

const ContextActivityTag = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(40));

export const ContextActivity = v.object({
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  text: v.pipe(v.string(), v.minLength(1), v.maxLength(160)),
  icon: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(500))),
  url: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(500))),
  tags: v.optional(v.pipe(v.array(ContextActivityTag), v.maxLength(8))),
  pushedAt: v.optional(v.string()),
  expiresAt: v.optional(v.string()),
});
export type ContextActivity = v.InferOutput<typeof ContextActivity>;

export const ContextActivityPushedEntry = v.object({
  ...v.omit(ContextActivity, ["pushedAt"]).entries,
  ttlMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0), v.maxValue(86_400_000))),
});
export type ContextActivityPushedEntry = v.InferOutput<typeof ContextActivityPushedEntry>;

export const ContextActivityPushedPayload = v.union([
  ContextActivityPushedEntry,
  v.object({
    items: v.pipe(
      v.array(ContextActivityPushedEntry),
      v.minLength(1),
      v.maxLength(CONTEXT_ACTIVITY_STACK_LIMIT),
    ),
  }),
]);
export type ContextActivityPushedPayload = v.InferOutput<typeof ContextActivityPushedPayload>;

export const ContextActivityPoppedPayload = v.union([
  v.object({ key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)) }),
  v.object({
    keys: v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(120))),
      v.minLength(1),
      v.maxLength(CONTEXT_ACTIVITY_STACK_LIMIT),
    ),
  }),
  v.object({ tag: ContextActivityTag }),
]);
export type ContextActivityPoppedPayload = v.InferOutput<typeof ContextActivityPoppedPayload>;

export const CoreEventCatalog = {
  events: {
    "events.iterate.com/itx/ingress-configured": {
      description:
        "Where the mind's hosts go: an itx expression, or null for nowhere. The core's control event: the append validates it, the core's reduce keeps it, and the edge reads it from the root's snapshot (stream/core-processor.ts). The Mind saga points it at the mind's published config, `itx.config`, once.",
      payloadSchema: v.object({ target: v.nullable(v.array(v.unknown())) }),
    },
    "events.iterate.com/itx/file-set": {
      description:
        "A file was written: the evidence every write through `itx.files` or `itx.r2` lands on the context that made it, and a signed upload on `/` or on the context its link names (`r2.presign`'s `recordOn`). Its bytes stay in the bucket.",
      payloadSchema: v.object({
        path: v.pipe(v.string(), v.minLength(1)),
        size: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
        contentType: v.pipe(v.string(), v.minLength(1)),
        etag: v.pipe(v.string(), v.minLength(1)),
      }),
    },
    "events.iterate.com/itx/file-deleted": {
      description: "A file was deleted through `itx.files` or `itx.r2`, on the context that did it.",
      payloadSchema: v.object({ path: v.pipe(v.string(), v.minLength(1)) }),
    },
    "events.iterate.com/itx/described": {
      description:
        "What this context is for, in its own words, and any metadata about it: the newest one stands, an absent field keeps what stood and null clears it. `metadata` folds key by key by the same rule: `{ metadata: { inCall: null } }` clears that key alone and keeps the rest, and a record that would print longer than 4,000 characters is not taken. Every context folds it into the summary it sends to the mind's catalog (context/context-summary.ts), which `itx.contexts.list` answers.",
      payloadSchema: v.object({
        description: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2_000)))),
        metadata: v.optional(v.nullable(v.record(v.string(), v.unknown()))),
      }),
    },
    [CONTEXT_ACTIVITY_PUSHED_TYPE]: {
      description:
        "One or more live activities were pushed onto this context's in-memory activity stack (context/context-activity-stack.ts). Pushing an existing key updates it in place and promotes it to the top of the stack.",
      payloadSchema: ContextActivityPushedPayload,
    },
    [CONTEXT_ACTIVITY_POPPED_TYPE]: {
      description:
        "Activities were removed from this context's in-memory activity stack by key, keys, or tag (context/context-activity-stack.ts).",
      payloadSchema: ContextActivityPoppedPayload,
    },
    "events.iterate.com/itx/signed-request-sent": {
      description:
        "A request this context's caller asked the built-in fetch to send signed as the mind, after egress answered or threw (context/built-ins.ts `recordSignedRequest`). The platform's alone, written when egress settles. Its `source` names who asked, as any event of that caller. The URL is its origin and path, never its query: a path can itself hold a token.",
      payloadSchema: v.object({
        peer: v.string(),
        method: v.string(),
        url: v.string(),
        callerPath: v.string(),
        principal: v.optional(v.string()),
        app: v.boolean(),
        outcome: v.union([
          v.object({ status: v.pipe(v.number(), v.safeInteger()) }),
          v.object({ threw: v.string() }),
        ]),
      }),
    },
    "events.iterate.com/itx/child-created": {
      description:
        "A context under this one exists: every context appends it to each ancestor up to its root when it wakes (iterate-context-durable-object.ts `announceToAncestors`), keyed by the child's path, so it lands once per child. The Mind processor reduces the ones on `/` into its context registry.",
      payloadSchema: v.object({ childPath: v.pipe(v.string(), v.minLength(1)) }),
    },
    [CONTEXT_SUMMARY_UPDATED_TYPE]: {
      description: "Ephemeral push on /awake when a context's durable summary is stored or updated.",
      payloadSchema: v.looseObject({
        path: v.pipe(v.string(), v.startsWith("/")),
        activeMs: v.pipe(v.number(), v.safeInteger()),
        createdMs: v.pipe(v.number(), v.safeInteger()),
      }),
    },
    [CONTEXT_AWAKE_CHANGED_TYPE]: {
      description: "Ephemeral push on /awake when a context opens, closes, or changes its live activities.",
      payloadSchema: v.object({
        path: v.pipe(v.string(), v.startsWith("/")),
        awake: v.nullable(
          v.object({
            since: v.pipe(v.number(), v.finite()),
            activities: v.optional(v.array(ContextActivity)),
          }),
        ),
      }),
    },
  },
};
