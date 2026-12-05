// birth-stream.ts — WHERE A MIND'S BIRTH STANDS, AS IT CHANGES, at `/.iterate/birth` on each of its
// hosts (iterate/mind-ingress `BIRTH_STATUS_PATH`), for whoever asks: a deploy that holds no
// credential of the new mind follows its birth here and asks nothing again. Read-only, and it says
// no more than the page of a mind with no site says already.
import { errorCode } from "iterate/lib";

type Creation = { status: "requested" | "created" | "failed"; offset: number; error?: string };
export type BirthStatus = { status: Creation["status"] | "unborn"; error?: string };
type BirthEvent = { type: string; offset: number; payload?: unknown };

export type BirthSource = {
  /** Reads the root, which starts the birth as the first request to a page of the mind does. */
  start(): Promise<unknown>;
  creation(): Promise<Creation | null>;
  /** The next `mind/created` or `mind/create-failed` after `afterOffset`; WAIT_TIMEOUT when none. */
  next(afterOffset: number): Promise<BirthEvent>;
};

const CREATED = "events.iterate.com/mind/created";
export const BIRTH_EVENT_TYPES = [CREATED, "events.iterate.com/mind/create-failed"];
/** A stream ends after this; a reader that still waits asks again. */
const STREAM_MS = 15 * 60_000;

export function birthStatusResponse(
  request: Request,
  source: BirthSource,
  { lastsMs = STREAM_MS } = {},
): Response {
  if (request.method !== "GET")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET" } });
  const ends = Date.now() + lastsMs;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const say = (status: BirthStatus) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(status)}\n\n`));
      try {
        await source.start();
        const creation = await source.creation();
        say(creation ? statusOf(creation) : { status: "unborn" });
        let after = creation?.offset ?? 0;
        let created = creation?.status === "created";
        while (!created && Date.now() < ends) {
          let event: BirthEvent;
          try {
            event = await source.next(after);
          } catch (error) {
            if (errorCode(error) !== "WAIT_TIMEOUT") throw error;
            controller.enqueue(encoder.encode(": waiting\n\n"));
            continue;
          }
          after = event.offset;
          created = event.type === CREATED;
          say(
            created
              ? { status: "created" }
              : { status: "failed", error: String((event.payload as { error?: unknown })?.error) },
          );
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}

const statusOf = ({ status, error }: Creation): BirthStatus =>
  status === "created" ? { status } : { status, ...(error && { error }) };
