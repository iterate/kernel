import { expect, test } from "vitest";
import { codedError } from "iterate/lib";
import { withRemoteSpan } from "./rpc-stub-relay.ts";

// What the relay asks of the runtime's span, kept so a test reads it back.
function fakeTracing() {
  const spans: {
    name: string;
    attributes: Record<string, unknown>;
    recordedExceptions: unknown[];
  }[] = [];
  const tracing = {
    enterSpan<T>(name: string, callback: (span: Span) => T): T {
      const kept: (typeof spans)[number] = { name, attributes: {}, recordedExceptions: [] };
      spans.push(kept);
      const span = {
        spanContext: () => ({ traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }),
        setAttributes(attributes: Record<string, unknown>) {
          Object.assign(kept.attributes, attributes);
          return span;
        },
        recordException(exception: unknown) {
          kept.recordedExceptions.push(exception);
        },
      };
      return callback(span as unknown as Span);
    },
  } as Pick<Tracing, "enterSpan">;
  return { tracing, spans };
}

test("a lent stub's call that fails is told to its caller alone: the span records no exception", async () => {
  // On 4 Dec 2026 the span recorded each failure as an exception, which Cloudflare writes as an
  // error log line: every push to a closed tab became one ("the lent rpc stub went offline (its
  // client session broke) mid-invoke", "its client stopped answering", "internal error; …").
  const { tracing, spans } = fakeTracing();
  const offline = codedError("RPC_STUB_OFFLINE", "the lent rpc stub went offline mid-invoke");
  const thrown = new Error("the client's own method threw");
  for (const error of [offline, thrown]) {
    await expect(
      withRemoteSpan(
        "rpc",
        "subscription:sub-1",
        ["onEvents"],
        () => Promise.reject(error),
        tracing,
      ),
    ).rejects.toBe(error);
  }
  expect(spans.map((span) => span.recordedExceptions)).toEqual([[], []]);
  expect(spans[0]?.attributes).toMatchObject({
    "iterate.remote_outcome": "offline",
    "iterate.remote_error_code": "RPC_STUB_OFFLINE",
  });
  expect(spans[1]?.attributes).toMatchObject({ "iterate.remote_outcome": "error" });
});

test("a lent stub's call that answers keeps its span: the actor, the call, and the traceparent it hands on", async () => {
  const { tracing, spans } = fakeTracing();
  const answer = await withRemoteSpan(
    "rpc",
    "itx.clients.laptop",
    ["run"],
    async (traceparent) => traceparent,
    tracing,
  );
  expect(answer).toBe(`00-${"a".repeat(32)}-${"b".repeat(16)}-01`);
  expect(spans).toEqual([
    {
      name: "itx.remote rpc",
      attributes: {
        "iterate.remote_actor": "itx.clients.laptop",
        "iterate.remote_kind": "rpc",
        "iterate.remote_op": "run",
        "iterate.remote_outcome": "ok",
      },
      recordedExceptions: [],
    },
  ]);
});

test("with no tracing in the runtime the call runs as it is", async () => {
  expect(
    await withRemoteSpan("fetch", "k", [], async (tp, span) => [tp, span], undefined),
  ).toEqual([undefined, undefined]);
});
