import { expect, test, vi } from "vitest";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { IterateContextRpcTarget, type IterateContextNamespace } from "./iterate-context.ts";
import { SessionTeardown } from "./session.ts";

function fixture(type = "text/event-stream") {
  const teardown = new SessionTeardown();
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response | ReadableStream<Uint8Array>>();
  const release = vi.fn();
  const cancel = vi.fn();
  const namespace = {
    getByName: () => ({
      async invokeSafe() {
        started.resolve();
        return { ok: true, data: await reply.promise, [Symbol.dispose]: release };
      },
    }),
  } as unknown as IterateContextNamespace;
  const target = new IterateContextRpcTarget(
    namespace, DurableObjectNameCodec.address("/"), teardown, () => {}, { principal: null },
  );
  let out!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { out = controller; }, cancel });
  const answer = () => reply.resolve(new Response(body, { headers: { "content-type": type } }));
  const call = target.invoke(["itx", ["run"]]) as Promise<Response>;
  const raw = () => {
    reply.resolve(body);
    return call as unknown as Promise<ReadableStream<Uint8Array>>;
  };
  const write = (text: string) => out.enqueue(new TextEncoder().encode(text));
  return { answer, raw, call, started: started.promise, teardown, write, out, cancel, release };
}

test("a raw stream arriving after the caller left stops at the source", async () => {
  const f = fixture();
  await f.started;
  f.teardown.disposeAll();
  const stream = await f.raw();
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect((await stream.getReader().read()).done).toBe(true);
  expect(f.release).toHaveBeenCalledTimes(1);
});

test("an open raw stream also follows the connection", async () => {
  const f = fixture();
  const reader = (await f.raw()).getReader();
  f.write("go");
  expect((await reader.read()).value).toEqual(new TextEncoder().encode("go"));
  expect(f.release).not.toHaveBeenCalled();
  const next = reader.read();
  f.teardown.disposeAll(true);
  expect((await next).done).toBe(true);
  expect(f.cancel).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(f.release).toHaveBeenCalledTimes(1));
});

test("a complete raw stream doesn't wait for the caller to leave", async () => {
  const f = fixture();
  const reader = (await f.raw()).getReader();
  f.write("go");
  f.out.close();
  expect((await reader.read()).value).toEqual(new TextEncoder().encode("go"));
  expect((await reader.read()).done).toBe(true);
  expect(f.release).toHaveBeenCalledTimes(1);
  f.teardown.disposeAll(true);
  expect(f.cancel).not.toHaveBeenCalled();
});

test.each([false, true])("a reply arriving after its session ends is cancelled (drop %s)", async dropped => {
  const f = fixture();
  await f.started;
  f.teardown.disposeAll(dropped);
  f.answer();
  const late = await f.call;
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect(await late.text()).toBe("");
  expect(f.release).toHaveBeenCalledTimes(1);
});

test("session teardown interrupts a pending read and returns the answer exactly once", async () => {
  const f = fixture();
  f.answer();
  const reader = (await f.call).body!.getReader();
  f.write("first");
  expect((await reader.read()).value).toEqual(new TextEncoder().encode("first"));
  const next = reader.read();
  expect(f.release).not.toHaveBeenCalled();
  f.teardown.disposeAll(true);
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect((await next).done).toBe(true);
  await reader.cancel();
  expect(f.release).toHaveBeenCalledTimes(1);
});

test.each(["text/plain", "text/event-stream"])("a complete %s answer can release its RPC while the client stays", async type => {
  const f = fixture(type);
  f.answer();
  f.write("first");
  f.write("second");
  f.out.close();
  expect(await (await f.call).text()).toBe("firstsecond");
  expect(f.release).toHaveBeenCalledTimes(1);
  f.teardown.disposeAll();
  expect(f.cancel).not.toHaveBeenCalled();
  expect(f.release).toHaveBeenCalledTimes(1);
});

test("explicit cancellation of a live response releases the source and keeps its reason", async () => {
  const f = fixture();
  f.answer();
  await (await f.call).body!.cancel("finished");
  expect(f.cancel).toHaveBeenCalledWith("finished");
  expect(f.release).toHaveBeenCalledTimes(1);
  f.teardown.disposeAll();
  expect(f.cancel).toHaveBeenCalledTimes(1);
});

test("leaving while a text answer is being buffered cancels it", async () => {
  const f = fixture("text/plain");
  f.answer();
  f.write("prefix");
  await vi.waitFor(() => expect(f.out.desiredSize).toBe(1));
  f.teardown.disposeAll(true);
  await f.call;
  expect(f.cancel).toHaveBeenCalledTimes(1);
  expect(f.release).toHaveBeenCalledTimes(1);
});

test("crossing the prefix buffer limit preserves order and defers disposal", async () => {
  const f = fixture("text/plain");
  f.answer();
  const prefix = "x".repeat(70_000);
  f.write(prefix);
  const response = await f.call;
  expect(f.release).not.toHaveBeenCalled();
  f.write("tail");
  f.out.close();
  expect(await response.text()).toBe(prefix + "tail");
  expect(f.release).toHaveBeenCalledTimes(1);
});

test.each(["text/plain", "text/event-stream"])("a broken %s response releases its session and retains its failure", async type => {
  const f = fixture(type);
  f.answer();
  f.out.error(new Error("source failed"));
  await expect(f.call.then(res => res.text())).rejects.toThrow("source failed");
  expect(f.release).toHaveBeenCalledTimes(1);
  f.teardown.disposeAll();
  expect(f.cancel).not.toHaveBeenCalled();
});
