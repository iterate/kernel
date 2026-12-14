import type { MindTarget } from "iterate/workers";
import * as v from "valibot";

const Typed = v.object({ type: v.string() });

export type CloudflareEventRow = (
  body: unknown,
) => { path: string; event: Parameters<MindTarget["append"]>[1][number] } | null;

export async function cloudflareEvents(
  batch: MessageBatch,
  mind: Pick<MindTarget, "append">,
  rows: Record<string, CloudflareEventRow>,
) {
  for (const message of batch.messages) {
    const { body } = message;
    const type = v.parse(v.fallback(v.optional(Typed), undefined), body)?.type;
    try {
      const made = type && Object.hasOwn(rows, type) ? rows[type]!(body) : null;
      if (made) await mind.append(made.path, [made.event]);
      message.ack();
    } catch (error) {
      console.error({
        event: "cloudflare-event.not-recorded",
        namespace: "boundary",
        message: "the mind did not take a Cloudflare event: the queue retries it",
        queue: batch.queue,
        type,
        queueMessageId: message.id,
        attempts: message.attempts,
        error: String(error),
      });
      message.retry();
    }
  }
}
