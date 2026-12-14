import * as v from "valibot";
import { defineProcessorContract, type ProcessorState } from "./stream/processor.ts";

const RecordedLate = v.optional(v.object({
    happenedAt: v.string(),
    droppedBefore: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
  }));

// Existing iterate/email consumers call these methods directly, including
// safeParse(value).data. Never expose partial output on validation failure.
function emailPayload<const T extends v.ObjectEntries>(entries: T) {
  const schema = v.object(entries);
  return Object.assign(schema, {
    parse: (input: unknown) => v.parse(schema, input),
    safeParse(input: unknown) {
      const result = v.safeParse(schema, input);
      return result.success
        ? { success: true as const, data: result.output }
        : { success: false as const, error: new v.ValiError(result.issues) };
    },
  });
}

const EmailMessage = emailPayload({
  messageId: v.nullable(v.string()),
  from: v.string(),
  to: v.array(v.string()),
  cc: v.array(v.string()),
  subject: v.string(),
  text: v.nullable(v.string()),
  html: v.nullable(v.string()),
  inReplyTo: v.nullable(v.string()),
  references: v.array(v.string()),
  attachments: v.array(
    v.object({
      filename: v.string(),
      contentType: v.string(),
      size: v.number(),
      path: v.string(),
    }),
  ),
});

export const EmailContract = defineProcessorContract({
  slug: "email",
  version: "1",
  description: "A mind's email, both directions, folded into threads.",
  stateSchema: v.object({
    threads: v.optional(v.record(
        v.string(),
        v.object({
          subject: v.string(),
          messageOffsets: v.array(v.number()),
          mindHops: v.optional(v.number()),
        }),
      ), {}),
    threadOffsetByMessageId: v.optional(v.record(v.string(), v.number()), {}),
  }),
  events: {
    "events.iterate.com/email/arrived": {
      description:
        "A raw message arrived at one of the mind's addresses and was stored in R2 at `key` (platform fact, idempotent by `key`).",
      payloadSchema: emailPayload({
        key: v.string(),
        from: v.string(),
        to: v.string(),
        size: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
        messageId: v.nullable(v.string()),
      }),
    },
    "events.iterate.com/email/received": {
      description:
        "A parsed inbound message on `/integrations/email`, emitted by the email processor after reading the stored `.eml` from `email/arrived`.",
      payloadSchema: emailPayload({ ...EmailMessage.entries,
        replyTo: v.optional(v.string()),
        envelope: v.object({ from: v.string(), to: v.string() }),
        raw: v.optional(v.object({ path: v.string(), contentType: v.string(), size: v.number() })),
        headers: v.optional(v.array(v.object({ name: v.string(), value: v.string() }))),
        headersTruncated: v.optional(v.boolean()),
        sender: v.object({
          verified: v.boolean(),
          member: v.boolean(),
          direct: v.boolean(),
        }),
        automated: v.boolean(),
        authentication: v.object({
          spf: v.nullable(v.string()),
          dkim: v.nullable(v.string()),
          dmarc: v.nullable(v.string()),
        }),
        mind: v.optional(v.nullable(v.object({ hops: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)) }))),
      }),
    },
    "events.iterate.com/email/sent": {
      description: "The mind sent a message through `itx.email.send` (platform fact).",
      payloadSchema: EmailMessage,
    },
    "events.iterate.com/email/forwards-set": {
      description:
        "Standing Email Routing forward destinations for inbound mail on `/integrations/email`. Only the latest event written by the mind's config (`source.config`) is honoured at arrival; each `to` address must be verified in the account's Email Routing.",
      payloadSchema: emailPayload({
        to: v.array(v.string()),
      }),
    },
    "events.iterate.com/email/forward-requested": {
      description:
        "Asks the platform to forward an inbound message (`raw` path or `key`) to `to` while its delivery wait window is open (about 10 s from arrival, until `email/forward-requests-closed`). Honoured only when written by config or at `/`. Answered by `email/forwarded` or `email/forward-failed`.",
      payloadSchema: emailPayload({
        raw: v.optional(v.string()),
        key: v.optional(v.string()),
        to: v.string(),
      }),
    },
    "events.iterate.com/email/forward-requests-closed": {
      description:
        "The platform takes no more requests to forward this inbound message (platform fact, once per mail). Requests before this fact are served; requests after get no answer.",
      payloadSchema: emailPayload({
        raw: v.string(),
        key: v.optional(v.string()),
      }),
    },
    "events.iterate.com/email/forward-failed": {
      description:
        "An inbound message was not forwarded to `forwardTo` (from `email/forward-requested`, `email/forwards-set`, or `MAIL_FORWARD_TO`, platform fact). The mind has the message.",
      payloadSchema: emailPayload({
        to: v.string(),
        forwardTo: v.string(),
        messageId: v.nullable(v.string()),
        raw: v.optional(v.string()),
        received: v.optional(v.number()),
        error: v.string(),
        recordedLate: RecordedLate,
      }),
    },
    "events.iterate.com/email/forwarded": {
      description:
        "The inbound message went on to `to` as it arrived, from `email/forward-requested`, `email/forwards-set`, or `MAIL_FORWARD_TO` (platform fact). With `answered: false`, the boundary handed the forward to Cloudflare and gave up before Cloudflare answered. One for each mail and address.",
      payloadSchema: emailPayload({
        to: v.string(),
        raw: v.string(),
        messageId: v.nullable(v.string()),
        received: v.optional(v.number()),
        answered: v.optional(v.literal(false)),
        recordedLate: RecordedLate,
      }),
    },
    "events.iterate.com/email/send-failed": {
      description:
        "The mail provider refused a message from `itx.email.send`; nothing was sent (platform fact).",
      payloadSchema: emailPayload({
        from: v.string(),
        to: v.array(v.string()),
        cc: v.array(v.string()),
        subject: v.string(),
        error: v.string(),
        code: v.nullable(v.string()),
      }),
    },
    "events.iterate.com/email/delivery-failed": {
      description:
        "Cloudflare took a sent message and could not deliver it to one recipient, or the recipient marked it as spam (platform fact).",
      payloadSchema: emailPayload({
        messageId: v.nullable(v.string()),
        to: v.string(),
        kind: v.picklist(["bounced", "failed", "rejected", "complained"]),
        permanent: v.nullable(v.boolean()),
        cause: v.nullable(v.string()),
        detail: v.nullable(v.string()),
      }),
    },
    "events.iterate.com/email/mind-mail-held": {
      description:
        "A received mail of another mind's agent reached its hop limit and woke no agent (the mind's config appends it).",
      payloadSchema: emailPayload({
        offset: v.number(),
        hops: v.number(),
        limit: v.number(),
      }),
    },
    "events.iterate.com/email/mind-hop-limit-configured": {
      description:
        "The hop count at which a received mail of another mind's agent wakes no agent (a person appends it; the config counts no other).",
      payloadSchema: emailPayload({ limit: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)) }),
    },
  },
  consumes: [
    "events.iterate.com/email/arrived",
    "events.iterate.com/email/received",
    "events.iterate.com/email/sent",
  ],
  emits: ["events.iterate.com/email/received"],
});

export function nextMailHops(receivedHops: readonly number[]): number {
  return Math.max(0, ...receivedHops) + 1;
}

export function emailForwardedKey(raw: string, to: string): string {
  return `email/forwarded:${raw}:${to.trim().toLowerCase()}`;
}

export function bareMessageIdsOf(value: string | undefined): string[] {
  const bracketed = [...(value || "").matchAll(/<([^<>\s]+)>/g)].map((match) => match[1]!);
  return bracketed.length > 0 || !value?.trim() ? bracketed : [value.trim()];
}

export type EmailState = ProcessorState<typeof EmailContract>;
