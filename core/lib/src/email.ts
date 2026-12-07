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
    "events.iterate.com/email/received": {
      description:
        "A message arrived at one of the mind's addresses (platform fact, keyed by its Message-ID and the address it reached). The platform appends it for every mail, after it stored the mail's files under `/email/`.",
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
    "events.iterate.com/email/forward-requested": {
      description:
        "Asks the platform to send a received message on to `to`, as it arrived (the mind's config appends it, in `processEvent`, when it gets the mail's `email/received`). The platform forwards while the mail's delivery is open: about 10 s from the receipt (core/boundary-worker/src/mail.ts `FORWARD_REQUEST_MS`), until its fact `email/forward-requests-closed` for the mail. Its answer is `email/forwarded` or `email/forward-failed`; a request after that fact gets no answer. Only a request written at the root context counts (the config's own code, or a member there). `to` is a destination address that a person verified in the mind's Cloudflare account.",
      payloadSchema: z.object({
        raw: z.string(),
        to: z.string(),
      }),
    },
    "events.iterate.com/email/forward-requests-closed": {
      description:
        "The platform takes no more requests to forward this received message: its delivery's time for them is up (platform fact, once for each mail). An `email/forward-requested` for the mail that is on the log BEFORE this fact is served and gets its answer; one AFTER it is never served and gets none. A writer whose request must not be lost reads the log from the mail's `email/received` to its own request: this fact before the request means that the request was late.",
      payloadSchema: z.object({
        raw: z.string(),
      }),
    },
    "events.iterate.com/email/forward-failed": {
      description:
        "A received message was not forwarded to `forwardTo`: an `email/forward-requested` of the mind, or the stack's `mail.forwardTo` (platform fact). The mind has the message.",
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
        "The received message went on to `to`, as it arrived, while its delivery was open: for an `email/forward-requested` of the mind, or by the stack's `mail.forwardTo` (platform fact). With `answered: false`, the boundary handed the forward to Cloudflare and gave up before Cloudflare answered: the copy most likely went, but nobody confirmed it. One for each mail and address.",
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
  consumes: ["events.iterate.com/email/received", "events.iterate.com/email/sent"],
  emits: [],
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
