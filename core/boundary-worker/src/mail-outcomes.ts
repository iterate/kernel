import { z } from "zod";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

const Reason = z.string().optional().catch(undefined);

const SendingEvent = z.object({
  type: z.enum([
    "cf.email.sending.message.bounced",
    "cf.email.sending.message.failed",
    "cf.email.sending.message.rejected",
    "cf.email.sending.message.complained",
  ]),
  payload: z.object({
    eventId: Reason,
    messageId: Reason,
    recipient: z.string(),
    delivery: z.object({ smtpResponse: Reason }).optional().catch(undefined),
    bounce: z
      .object({ type: Reason, classification: Reason, reason: Reason })
      .optional()
      .catch(undefined),
    failure: z.object({ reason: Reason }).optional().catch(undefined),
    rejection: z.object({ reason: Reason, detail: Reason }).optional().catch(undefined),
    complaint: z.object({ type: Reason }).optional().catch(undefined),
  }),
});

const KIND_OF = {
  "cf.email.sending.message.bounced": "bounced",
  "cf.email.sending.message.failed": "failed",
  "cf.email.sending.message.rejected": "rejected",
  "cf.email.sending.message.complained": "complained",
} as const;

const mailFact: CloudflareEventRow = (body) => {
  const parsed = SendingEvent.safeParse(body);
  if (!parsed.success) return null;
  const { type, payload } = parsed.data;
  const kind = KIND_OF[type];
  const messageId = payload.messageId?.trim().replace(/^<(.*)>$/, "$1") || null;
  const bounceType = payload.bounce?.type;
  const { cause, detail } = {
    bounced: {
      cause: payload.bounce?.classification,
      detail: payload.bounce?.reason || payload.delivery?.smtpResponse,
    },
    failed: { cause: payload.failure?.reason, detail: payload.delivery?.smtpResponse },
    rejected: { cause: payload.rejection?.reason, detail: payload.rejection?.detail },
    complained: { cause: payload.complaint?.type, detail: undefined },
  }[kind];
  return {
    path: "/integrations/email",
    event: {
      type: "events.iterate.com/email/delivery-failed",
      idempotencyKey: `email/delivery-failed:${
        payload.eventId || `${messageId}:${kind}:${payload.recipient.toLowerCase()}`
      }`,
      payload: {
        messageId,
        to: payload.recipient,
        kind,
        permanent: bounceType === "hard" ? true : bounceType === "soft" ? false : null,
        cause: cause || null,
        detail: detail || null,
      },
    },
  };
};

export const mailRows: Record<string, CloudflareEventRow> = Object.fromEntries(
  SendingEvent.shape.type.options.map((type) => [type, mailFact]),
);
