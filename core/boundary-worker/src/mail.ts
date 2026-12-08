import { emailForwardedKey } from "iterate/email";
import type { MindTransport, PlatformFact } from "./http.ts";

const EMAIL_PATH = "/integrations/email";
const NOT_FORWARDABLE = "non-authenticated emails cannot be forwarded";
const FORWARDED_BEFORE =
  "not forwarded: the mail's X-Forwarded-To says it was forwarded to this address before";
const FORWARD_REQUEST_MS = 10_000;
const FORWARD_ANSWER_MS = 20_000;
const FACTS_MS = 5_000;

async function raceMs<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then((value) => ({ done: true as const, value })),
    new Promise<{ done: false }>((resolve) => {
      timer = setTimeout(() => resolve({ done: false }), Math.max(0, ms));
    }),
  ]).finally(() => clearTimeout(timer));
}

export async function receivedMail(
  message: ForwardableEmailMessage,
  env: { MAIL_FORWARD_TO?: string },
  mind: Pick<MindTransport, "inboundMail" | "append" | "appendOrKeep">,
  limits: { requestMs: number; forwardAnswerMs: number; factsMs: number } = {
    requestMs: FORWARD_REQUEST_MS,
    forwardAnswerMs: FORWARD_ANSWER_MS,
    factsMs: FACTS_MS,
  },
) {
  const raw = message.raw instanceof ArrayBuffer ? new Uint8Array(message.raw) : message.raw;
  const plan = await mind.inboundMail({
    from: message.from,
    to: message.to,
    raw,
    ...(env.MAIL_FORWARD_TO && { fixedForwardTo: env.MAIL_FORWARD_TO }),
    requestMs: limits.requestMs,
  });
  const { canBeForwarded } = message as ForwardableEmailMessage & { canBeForwarded?: boolean };
  const forwardedBefore = (message.headers.get("x-forwarded-to") ?? "")
    .toLowerCase()
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);
  const fixedTo = env.MAIL_FORWARD_TO?.trim().toLowerCase();
  const pendingFacts: Promise<void>[] = [];
  const record = (fact: PlatformFact, event: string) => {
    const append = mind.appendOrKeep
      ? mind.appendOrKeep(EMAIL_PATH, fact)
      : mind.append(EMAIL_PATH, [fact]);
    pendingFacts.push(
      Promise.resolve()
        .then(() => append)
        .catch((appendError: unknown) =>
          console.error({
            event,
            namespace: "boundary",
            ...fact.payload,
            appendError: String(appendError),
          }),
        ),
    );
  };
  const recordFailed = (forwardTo: string, error: string, keyed?: string) =>
    record(
      {
        type: "events.iterate.com/email/forward-failed",
        idempotencyKey: `email/forward-failed:${plan.rawPath}:${forwardTo.trim().toLowerCase()}${keyed ? `:${keyed}` : ""}`,
        payload: {
          to: message.to,
          forwardTo,
          messageId: message.headers.get("message-id"),
          raw: plan.rawPath,
          ...(plan.receivedOffset !== undefined && { received: plan.receivedOffset }),
          error,
        },
      },
      "mail.forward-failed-not-recorded",
    );
  const recordForwarded = (to: string, unanswered?: { answered: false }) =>
    record(
      {
        type: "events.iterate.com/email/forwarded",
        idempotencyKey: emailForwardedKey(plan.rawPath, to),
        payload: {
          to,
          raw: plan.rawPath,
          messageId: plan.messageId,
          ...(plan.receivedOffset !== undefined && { received: plan.receivedOffset }),
          ...unanswered,
        },
      },
      "mail.forwarded-not-recorded",
    );

  let fixedError: unknown;
  try {
    for (const entry of plan.rejected)
      recordFailed(
        entry.to,
        `not forwarded: only the mind's config, at /, asks for a forward, and ${entry.origin} asked`,
        `request-${entry.offset}`,
      );
    const deadline = Date.now() + limits.forwardAnswerMs;
    await Promise.all(
      plan.forwardTo.map(async (to) => {
        const lower = to.trim().toLowerCase();
        if (canBeForwarded === false)
          return void recordFailed(
            to,
            "not forwarded: Cloudflare forwards no mail whose sender it did not prove",
          );
        if (forwardedBefore.includes(lower)) return void recordFailed(to, FORWARDED_BEFORE);
        const attempt = (async () => message.forward(to))().then(
          () => ({ ok: true as const }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        const raced = await raceMs(attempt, deadline - Date.now());
        if (!raced.done) return void recordForwarded(to, { answered: false });
        if (raced.value.ok) return void recordForwarded(to);
        const words = String(raced.value.error);
        recordFailed(to, words);
        if (lower === fixedTo && !words.includes(NOT_FORWARDABLE)) fixedError = raced.value.error;
      }),
    );
    if (fixedError) throw fixedError;
  } finally {
    if (pendingFacts.length > 0) await raceMs(Promise.all(pendingFacts), limits.factsMs);
  }
}
