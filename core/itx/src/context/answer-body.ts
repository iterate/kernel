import { releaseRpcSessions } from "iterate/lib";

export const ANSWER_BODY_UNREAD_AFTER_MS = 60_000;

export type BodyEnd = "closed" | "errored" | "cancelled" | "unread";

export function untilBodyEnds(
  answer: unknown,
  ended: (how: BodyEnd | null) => void,
  unreadAfterMs = ANSWER_BODY_UNREAD_AFTER_MS,
): unknown {
  if (answer instanceof Response && answer.body)
    return new Response(watched(answer.body, answer, ended, unreadAfterMs), answer);
  if (answer instanceof ReadableStream) return watched(answer, answer, ended, unreadAfterMs);
  ended(null);
  return answer;
}

function watched(
  body: ReadableStream<Uint8Array>,
  owner: Response | ReadableStream<Uint8Array>,
  ended: (how: BodyEnd) => void,
  unreadAfterMs: number,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let over = false;
  let cancelling = false;
  let unread: ReturnType<typeof setTimeout> | undefined;
  const end = (how: BodyEnd) => {
    clearTimeout(unread);
    // The wrapper replaced the original answer. Its RPC remains live until
    // a terminal read or completed cancellation, even if a reader was late.
    if (!cancelling && how !== "unread") releaseRpcSessions([owner]);
    if (over) return;
    over = true;
    ended(how);
  };
  const nobodyAsks = () => {
    unread = setTimeout(() => end("unread"), unreadAfterMs);
  };
  nobodyAsks();
  return new ReadableStream(
    {
      type: "bytes",
      async pull(controller) {
        clearTimeout(unread);
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          do next = await reader.read();
          while (!next.done && next.value.byteLength === 0);
        } catch (error) {
          end("errored");
          throw error;
        }
        if (cancelling) return;
        if (next.done) {
          end("closed");
          controller.close();
          return;
        }
        controller.enqueue(next.value);
        if (!over) nobodyAsks();
      },
      async cancel(reason) {
        cancelling = true;
        end("cancelled");
        try {
          await reader.cancel(reason);
        } finally {
          releaseRpcSessions([owner]);
        }
      },
    },
    { highWaterMark: 0 },
  );
}
