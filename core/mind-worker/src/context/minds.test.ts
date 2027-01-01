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
