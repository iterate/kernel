import { expect, test, vi } from "vitest";
import { cloudflareEvents } from "./cloudflare-events.ts";
import { traceRows } from "./trace-events.ts";

const message = () => ({
  type: "iterate.trace-failed",
  id: "one",
  scriptName: "iterate-example-com-mind",
  entrypoint: "Mind",
  outcome: "exception",
  eventTimestamp: 1_700_000_000_000,
  method: "GET",
  url: "https://example.com/page",
  status: 500,
  exceptions: [{ name: "TypeError", message: "x is not a function" }],
  logs: [{ level: "error", message: "it broke" }],
  omitted: 0,
});

test("a failed trace becomes `runtime/trace-failed` on /exceptions/runtime, keyed by its id, and the mind takes it once", async () => {
  const append = vi.fn(async () => {});
  const ack = vi.fn();
  const batch = {
    queue: "events",
    messages: [{ id: "m", attempts: 1, body: message(), ack, retry: vi.fn() }],
  } as unknown as MessageBatch;
  await cloudflareEvents(batch, { append }, traceRows);
  const { type: _type, id: _id, ...payload } = message();
  // exact: the message's own type and id are not the event's payload
  expect(append.mock.calls).toEqual([
    [
      "/exceptions/runtime",
      [
        {
          type: "events.iterate.com/runtime/trace-failed",
          idempotencyKey: "runtime/trace-failed:one",
          payload,
        },
      ],
    ],
  ]);
  expect(ack).toHaveBeenCalledTimes(1);
});

test("a message that is no failed trace makes no event", () => {
  expect(traceRows["iterate.trace-failed"]!({ ...message(), id: "" })).toBeNull();
  expect(traceRows["iterate.trace-failed"]!({ type: "iterate.trace-failed" })).toBeNull();
});
