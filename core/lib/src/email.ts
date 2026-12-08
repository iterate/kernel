import { z } from "zod";
import { defineProcessorContract, type ProcessorState } from "./stream/processor.ts";

const RecordedLate = z
  .object({
    happenedAt: z.string(),
    droppedBefore: z.number().int().positive().optional(),
  })
  .optional();

const EmailMessage = z.object({
  messageId: z.string().nullable(),
  from: z.string(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  text: z.string().nullable(),
  html: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  references: z.array(z.string()),
  attachments: z.array(
    z.object({
      filename: z.string(),
      contentType: z.string(),
      size: z.number(),
      path: z.string(),
    }),
  ),
});

export const EmailContract = defineProcessorContract({
  slug: "email",
  version: "1",
  description: "A mind's email, both directions, folded into threads.",
  stateSchema: z.object({
    threads: z
      .record(
        z.string(),
        z.object({
          subject: z.string(),
          messageOffsets: z.array(z.number()),
          mindHops: z.number().optional(),
        }),
      )
      .default({}),
    threadOffsetByMessageId: z.record(z.string(), z.number()).default({}),
  }),
  events: {
    "events.iterate.com/email/arrived": {
      description:
        "A raw message arrived at one of the mind's addresses and was stored in R2 at `key` (platform fact, idempotent by `key`).",
      payloadSchema: z.object({
        key: z.string(),
        from: z.string(),
        to: z.string(),
        size: z.number().int().nonnegative(),
        messageId: z.string().nullable(),
      }),
    },
    "events.iterate.com/email/received": {
      description:
        "A parsed inbound message on `/integrations/email`, emitted by the email processor after reading the stored `.eml` from `email/arrived`.",
      payloadSchema: EmailMessage.extend({
        replyTo: z.string().optional(),
        envelope: z.object({ from: z.string(), to: z.string() }),
        raw: z.object({ path: z.string(), contentType: z.string(), size: z.number() }).optional(),
        headers: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
        headersTruncated: z.boolean().optional(),
        sender: z.object({
          verified: z.boolean(),
          member: z.boolean(),
          direct: z.boolean(),
        }),
        automated: z.boolean(),
        authentication: z.object({
          spf: z.string().nullable(),
          dkim: z.string().nullable(),
          dmarc: z.string().nullable(),
        }),
        mind: z.object({ hops: z.number().int().positive() }).nullable().optional(),
      }),
    },
    "events.iterate.com/email/sent": {
      description: "The mind sent a message through `itx.email.send` (platform fact).",
      payloadSchema: EmailMessage,
    },
    "events.iterate.com/email/forwards-set": {
      description:
        "Standing Email Routing forward destinations for inbound mail on `/integrations/email`. Only the latest event written by the mind's config (`source.config`) is honoured at arrival; each `to` address must be verified in the account's Email Routing.",
      payloadSchema: z.object({
        to: z.array(z.string()),
      }),
    },
    "events.iterate.com/email/forward-requested": {
      description:
        "Asks the platform to forward an inbound message (`raw` path or `key`) to `to` while its delivery wait window is open (about 10 s from arrival, until `email/forward-requests-closed`). Honoured only when written by config or at `/`. Answered by `email/forwarded` or `email/forward-failed`.",
      payloadSchema: z.object({
        raw: z.string().optional(),
        key: z.string().optional(),
        to: z.string(),
      }),
    },
    "events.iterate.com/email/forward-requests-closed": {
      description:
        "The platform takes no more requests to forward this inbound message (platform fact, once per mail). Requests before this fact are served; requests after get no answer.",
      payloadSchema: z.object({
        raw: z.string(),
        key: z.string().optional(),
      }),
    },
    "events.iterate.com/email/forward-failed": {
      description:
        "An inbound message was not forwarded to `forwardTo` (from `email/forward-requested`, `email/forwards-set`, or `MAIL_FORWARD_TO`, platform fact). The mind has the message.",
      payloadSchema: z.object({
        to: z.string(),
        forwardTo: z.string(),
        messageId: z.string().nullable(),
        raw: z.string().optional(),
        received: z.number().optional(),
        error: z.string(),
        recordedLate: RecordedLate,
      }),
    },
    "events.iterate.com/email/forwarded": {
      description:
        "The inbound message went on to `to` as it arrived, from `email/forward-requested`, `email/forwards-set`, or `MAIL_FORWARD_TO` (platform fact). With `answered: false`, the boundary handed the forward to Cloudflare and gave up before Cloudflare answered. One for each mail and address.",
      payloadSchema: z.object({
        to: z.string(),
        raw: z.string(),
        messageId: z.string().nullable(),
        received: z.number().optional(),
        answered: z.literal(false).optional(),
        recordedLate: RecordedLate,
      }),
    },
    "events.iterate.com/email/send-failed": {
      description:
        "The mail provider refused a message from `itx.email.send`; nothing was sent (platform fact).",
      payloadSchema: z.object({
        from: z.string(),
        to: z.array(z.string()),
        cc: z.array(z.string()),
        subject: z.string(),
        error: z.string(),
        code: z.string().nullable(),
      }),
    },
    "events.iterate.com/email/delivery-failed": {
      description:
        "Cloudflare took a sent message and could not deliver it to one recipient, or the recipient marked it as spam (platform fact).",
      payloadSchema: z.object({
        messageId: z.string().nullable(),
        to: z.string(),
        kind: z.enum(["bounced", "failed", "rejected", "complained"]),
        permanent: z.boolean().nullable(),
        cause: z.string().nullable(),
        detail: z.string().nullable(),
      }),
    },
    "events.iterate.com/email/mind-mail-held": {
      description:
        "A received mail of another mind's agent reached its hop limit and woke no agent (the mind's config appends it).",
      payloadSchema: z.object({
        offset: z.number(),
        hops: z.number(),
        limit: z.number(),
      }),
    },
    "events.iterate.com/email/mind-hop-limit-configured": {
      description:
        "The hop count at which a received mail of another mind's agent wakes no agent (a person appends it; the config counts no other).",
      payloadSchema: z.object({ limit: z.number().int().positive() }),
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
