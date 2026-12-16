import { expect, test, vi } from "vitest";
import { IterateContextRpcTarget, type IterateContextNamespace } from "../iterate-context.ts";
import { SessionTeardown } from "../session.ts";
import { DurableObjectNameCodec } from "./paths.ts";

function fetchThroughRpc(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  const namespace = {
    getByName: () => ({ fetch: async () => new Response(body, { headers }) }),
  } as unknown as IterateContextNamespace;
  const itx = new IterateContextRpcTarget(
    namespace, DurableObjectNameCodec.address("/"), new SessionTeardown(), () => {},
    { principal: null },
  );
  return itx.invoke(["itx", "fetch"], new Request("https://example.org/")) as Promise<Response>;
}

test.each([undefined, "text/event-stream"])("fetch delivers the first chunk before EOF (%s)", async type => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { source = c; } });
  const first = new TextEncoder().encode("data: first\n\n");
  source.enqueue(first);
  const pending = fetchThroughRpc(body, type ? { "content-type": type } : {});
  // No second chunk until the caller has consumed the first.
  let ready = false;
  const reading = pending.then(async response => {
    const reader = response.body!.getReader();
    const result = await reader.read();
    ready = true;
    return { reader, result };
  });
  await new Promise<void>(resolve => setImmediate(resolve));
  const delivered = ready;
  const second = new TextEncoder().encode("data: second\n\n");
  source.enqueue(second);
  source.close();
  const { reader, result } = await reading;
  expect(delivered).toBe(true);
  expect(result.value).toEqual(first);
  expect((await reader.read()).value).toEqual(second);
  expect((await reader.read()).done).toBe(true);
});

test("cancelling an untyped fetch releases the upstream reader", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new Uint8Array(1)); },
    cancel,
  });
  const response = await fetchThroughRpc(body);
  await response.body!.cancel("stop");
  expect(cancel).toHaveBeenCalledWith("stop");
  expect(body.locked).toBe(false);
});

test.each<Record<string, string>>([{ "content-length": "2" }, { "content-type": "application/json" }])(
  "small ordinary responses still drain before RPC returns (%o)",
  async headers => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([123]));
        c.enqueue(new Uint8Array([125]));
        c.close();
      },
    });
    const response = await fetchThroughRpc(body, headers);
    expect(body.locked).toBe(false);
    expect(await response.text()).toBe("{}");
  },
);
