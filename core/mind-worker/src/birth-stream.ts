import { errorCode } from "iterate/lib";

type Creation = { status: "requested" | "created" | "failed"; offset: number };
export type BirthStatus = { status: Creation["status"] | "unborn" };
type BirthEvent = { type: string; offset: number };

export type BirthSource = {
  start(): Promise<unknown>;
  creation(): Promise<Creation | null>;
  uiReady(): Promise<boolean>;
  next(afterOffset: number): Promise<BirthEvent>;
};

const CREATED = "events.iterate.com/mind/created";
export const BIRTH_EVENT_TYPES = [CREATED, "events.iterate.com/mind/create-failed"];
const STREAM_MS = 15 * 60_000;

export function birthStatusResponse(
  request: Request,
  source: BirthSource,
  { lastsMs = STREAM_MS, pollMs = 2000 } = {},
): Response {
  if (request.method !== "GET")
    return new Response("Method not allowed\n", { status: 405, headers: { allow: "GET" } });
  const ends = Date.now() + lastsMs;
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const say = (status: BirthStatus) =>
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(status)}\n\n`));
      try {
        await source.start();
        const creation = await source.creation();
        let status: BirthStatus["status"] = creation?.status ?? "unborn";
        const after = creation?.offset ?? 0;
        if (status !== "created") say({ status });
        while (!cancelled && Date.now() < ends && status !== "failed") {
          if (status === "created") {
            if (await source.uiReady()) {
              if (!cancelled) say({ status });
              break;
            }
            await new Promise(resolve => setTimeout(resolve, pollMs));
          } else {
            try {
              const event = await source.next(after);
              status = event.type === CREATED ? "created" : "failed";
              if (status === "failed" && !cancelled) say({ status });
              continue;
            } catch (error) {
              if (errorCode(error) !== "WAIT_TIMEOUT") throw error;
            }
          }
          if (!cancelled) controller.enqueue(encoder.encode(": waiting\n\n"));
        }
        if (!cancelled) controller.close();
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    cancel() { cancelled = true; },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
    },
  });
}
