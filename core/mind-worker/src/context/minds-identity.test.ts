import { sha256Hex, type ItxHostRootContext } from "core-itx";
import { expect, test, vi } from "vitest";
import { mindsRoot } from "./minds.ts";

async function sendTo(host: string, page: () => Promise<Response>) {
  const events = [{ path: "/inbox", offset: 1, type: "example.com/note", payload: {} }];
  const delivery = await sha256Hex(JSON.stringify(events));
  const context = {
    caller: () => ({ delivery }),
    context: () => ({ invoke: page }),
  } as unknown as ItxHostRootContext;
  const peer = mindsRoot(context, {
    mind: "one.example",
    mindId: "a".repeat(64),
    boundary: () => { throw new Error("unexpected delivery"); },
  }).get(host);
  return peer.invoke([["deliverEvents", events]]);
}

test.each([200, 204, 503])("a failed identity check releases its RPC reply (%i)", async (status) => {
  const release = vi.fn();
  const answer = Object.assign(new Response(status === 204 ? null : "invalid", { status }), {
    [Symbol.dispose]: release,
  });
  await expect(sendTo(`reader-${status}.example`, async () => answer)).rejects.toThrow("no identity");
  if (answer.body) expect(answer.bodyUsed).toBe(true);
  expect(release).toHaveBeenCalledOnce();
});

test("an identity page arriving after the deadline is cancelled before its RPC is released", async () => {
  vi.useFakeTimers();
  try {
    const order: string[] = [];
    const reply = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const reading = expect(sendTo("late-reader.example", () => {
      started.resolve();
      return reply.promise;
    })).rejects.toThrow("no identity");
    await started.promise;
    await vi.advanceTimersByTimeAsync(5_001);
    await reading;
    const body = new ReadableStream({ cancel() { order.push("cancel"); } });
    reply.resolve(Object.assign(new Response(body), {
      [Symbol.dispose]() { order.push("release"); },
    }));
    await vi.advanceTimersByTimeAsync(1);
    expect(order).toEqual(["cancel", "release"]);
  } finally {
    vi.useRealTimers();
  }
});
