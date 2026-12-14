import * as v from "valibot";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

const Reason = v.fallback(v.optional(v.string()), undefined);

const SendingEvent = v.object({
  type: v.picklist([
    "cf.email.sending.message.bounced",
    "cf.email.sending.message.failed",
    "cf.email.sending.message.rejected",
    "cf.email.sending.message.complained",
  ]),
  payload: v.object({
    eventId: Reason,
    messageId: Reason,
    recipient: v.string(),
    delivery: v.fallback(v.optional(v.object({ smtpResponse: Reason })), undefined),
    bounce: v.fallback(
      v.optional(v.object({ type: Reason, classification: Reason, reason: Reason })),
      undefined,
    ),
    failure: v.fallback(v.optional(v.object({ reason: Reason })), undefined),
    rejection: v.fallback(v.optional(v.object({ reason: Reason, detail: Reason })), undefined),
    complaint: v.fallback(v.optional(v.object({ type: Reason })), undefined),
  }),
});

const KIND_OF = {
  "cf.email.sending.message.bounced": "bounced",
  "cf.email.sending.message.failed": "failed",
  "cf.email.sending.message.rejected": "rejected",
  "cf.email.sending.message.complained": "complained",
} as const;

const mailFact: CloudflareEventRow = (body) => {
  const parsed = v.safeParse(SendingEvent, body);
  if (!parsed.success) return null;
  const { type, payload } = parsed.output;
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
  SendingEvent.entries.type.options.map((type) => [type, mailFact]),
);
