import { expect, test, vi } from "vitest";
import { codedError } from "iterate/lib";
import { type ClientRpcStub, whileClientAnswers, withRemoteSpan } from "./rpc-stub-relay.ts";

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

// A call and a probe that the client never answers, in fake time, with what the relay logged.
async function unansweredCall(sessionPeer?: Parameters<typeof whileClientAnswers>[3]) {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const never = new Promise<never>(() => {});
    const stub = { itxLivenessProbe: () => never } as unknown as ClientRpcStub;
    const call = whileClientAnswers(stub, "a stub", () => never, sessionPeer).catch(
      (error: unknown) => (error as { code?: string }).code,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    return { code: await call, warnings: warn.mock.calls.map(([row]) => row.event) };
  } finally {
    warn.mockRestore();
    vi.useRealTimers();
  }
}

test("a call that a silent peer of this Worker's own session left unanswered ends the session and warns of nothing", async () => {
  // On 4 Dec 2026 each call to a page that its person had left warned (13 and 16 lines for two
  // sessions on iterate.com): Chrome keeps such a page frozen, with its socket open.
  const startedAt = Date.now();
  const ended: string[] = [];
  const answer = await unansweredCall({
    heardAt: () => startedAt,
    endSilent: (rpcStubKey) => void ended.push(rpcStubKey),
  });
  expect({ ...answer, ended }).toEqual({
    code: "RPC_STUB_OFFLINE",
    warnings: [],
    ended: ["a stub"],
  });
});

test("an unanswered call still warns when the peer's frames come, and when the session ends in another Worker", async () => {
  const ended: string[] = [];
  const framesCome = await unansweredCall({
    heardAt: () => Date.now(),
    endSilent: (rpcStubKey) => void ended.push(rpcStubKey),
  });
  const elsewhere = await unansweredCall();
  const warned = { code: "RPC_STUB_OFFLINE", warnings: ["rpc-stub-client-unanswered"] };
  expect({ framesCome, elsewhere, ended }).toEqual({
    framesCome: warned,
    elsewhere: warned,
    ended: [],
  });
});
