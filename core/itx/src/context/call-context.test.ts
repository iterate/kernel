import { InvokeHandle, type ItxExpressionInput } from "iterate/expression";
import { expect, test, vi } from "vitest";
import type { Caller } from "../caller.ts";
import { callContext } from "./built-ins.ts";

test("an approved act's text goes with the one call, and not with a call of the handle that the call answered", async () => {
  const callers: Caller[] = [];
  const there = {
    fetch: async () => new Response(),
    invoke: async (expression: ItxExpressionInput, _args?: unknown[], caller?: Caller) => {
      callers.push(caller!);
      // the context answers a handle as its expression, and the caller's side makes the handle
      return callers.length === 1 ? { $itxHandleExpression: [...expression, "handle"] } : "sent";
    },
  };
  const handle = await callContext(
    () => there,
    ["itx", "agents", ["get", "/agents/one"]],
    [],
    { principal: null, approvedAct: "the act's text", path: "/agents/caller" },
    "/agents",
  );
  if (!(handle instanceof InvokeHandle)) throw new Error("the answer is no handle");

  expect(await handle.invoke([["send", "hello"]])).toBe("sent");
  expect(callers).toEqual([
    { principal: null, approvedAct: "the act's text", path: "/agents/caller" },
    { principal: null, path: "/agents/caller" },
  ]);
});

test("a request that goes to a context carries a body that this side reads itself", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  // a body that is cut off as workerd cuts one off: this side's own pipe ends it, where workerd's
  // pump into the context would fail the invocation
  const message = "Can't read from request stream after response has been sent.";
  let reads = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        if (reads === 1) controller.enqueue(new TextEncoder().encode('{"a":1}'));
        else controller.error(new TypeError(message));
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("https://shop.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    duplex: "half",
  } as RequestInit);
  const there = {
    fetch: async (sent: Request) =>
      new Response(`${sent.headers.get("content-type")} ${await sent.text()}`),
    invoke: async () => undefined,
  };
  const answer = await callContext(
    () => there,
    ["itx", "facets", ["get", "shop"], "fetch"],
    [request],
    { principal: null },
    "/apps/shop",
  );
  expect(await (answer as Response).text()).toBe('application/json {"a":1}');
  expect(info).toHaveBeenCalledWith({
    event: "request-body-unread",
    where: "fetch of /apps/shop",
    afterAnswer: true,
    message,
  });
  info.mockRestore();
});
