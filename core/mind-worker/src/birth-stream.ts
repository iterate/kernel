import { errorCode } from "iterate/lib";

type Creation = { status: "requested" | "created" | "failed"; offset: number };
export type BirthStatus = { status: Creation["status"] | "unborn" };
type BirthEvent = { type: string; offset: number };

export type BirthSource = {
  start(): Promise<unknown>;
  creation(): Promise<Creation | null>;
  next(afterOffset: number): Promise<BirthEvent>;
};

const CREATED = "events.iterate.com/mind/created";
export const BIRTH_EVENT_TYPES = [CREATED, "events.iterate.com/mind/create-failed"];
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
        say({ status: creation?.status ?? "unborn" });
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
          say({ status: created ? "created" : "failed" });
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
