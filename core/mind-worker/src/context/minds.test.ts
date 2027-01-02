import { sha256Hex, type ItxHostRootContext } from "core-itx";
import { expect, test, vi } from "vitest";
import { mindsRoot } from "./minds.ts";

vi.mock("iterate/mind-identity-log", () => ({
  publishedMindOf: async () => ({ expected: "b".repeat(64) }),
}));

test("a subscription addressed to a mind stays there when its hostname changes hands", async () => {
  const events = [{ path: "/inbox", offset: 1, type: "example.com/note", payload: { id: 1 } }];
  const delivery = await sha256Hex(JSON.stringify(events));
  const send = vi.fn(async () => new Response("ok"));
  const context = {
    caller: () => ({ delivery }),
    context: () => ({ invoke: send }),
  } as unknown as ItxHostRootContext;
  const signForMind = vi.fn(async () => ({}));
  const peer = mindsRoot(context, {
    mind: "one.example",
    mindId: "a".repeat(64),
    boundary: () => ({ signForMind }) as never,
  }).get("two.example");
  const deliver = (id: string) =>
    peer.invoke([["at", "/notes", id], ["deliverEvents", events]]);
  await expect(deliver("c".repeat(64))).rejects.toThrow("different recipient");
  expect(signForMind).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  await deliver("b".repeat(64));
  expect(signForMind).toHaveBeenCalledWith(expect.objectContaining({ mind: "b".repeat(64), path: "/notes" }));
  expect(send).toHaveBeenCalledOnce();
});

test.each(["ok", "rejected", "read failure"])("releases the delivery reply after %s", async (outcome) => {
  const events = [{ path: "/notes", offset: 1, type: "example.com/note", payload: {} }];
  const delivery = await sha256Hex(JSON.stringify(events));
  const sequence: string[] = [];
  const body = new ReadableStream({
    pull(controller) {
      sequence.push("read");
      if (outcome === "read failure") return controller.error(new Error("broken body"));
      controller.enqueue(new TextEncoder().encode("ack"));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const response = Object.assign(new Response(body, { status: outcome === "rejected" ? 503 : 200 }), {
    [Symbol.dispose]() { sequence.push("release"); },
  });
  const context = {
    caller: () => ({ delivery }),
    context: () => ({ invoke: async () => response }),
  } as unknown as ItxHostRootContext;
  const peer = mindsRoot(context, {
    mind: "one.example",
    mindId: "a".repeat(64),
    boundary: () => ({ signForMind: async () => ({}) }) as never,
  }).get("two.example");
  const sent = peer.invoke([["deliverEvents", events]]);
  if (outcome === "ok") await sent;
  else await expect(sent).rejects.toThrow(outcome === "rejected" ? /503.*ack/ : "broken body");
  expect(sequence).toEqual(["read", "release"]);
});
