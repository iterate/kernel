import assert from "node:assert/strict";
import { test } from "node:test";
import { failedTraceOf, tailed, TRACE_FAILED, type FailedTrace } from "./tail.ts";

const QUEUE = "iterate-example-com-cloudflare-events";
const options = { queueName: QUEUE, id: () => "one" };

/** A trace as Cloudflare hands it to `tail`: a request answered 200, with no line. */
const trace = (over: Record<string, unknown> = {}) =>
  ({
    scriptName: "iterate-example-com-mind",
    entrypoint: "Mind",
    outcome: "ok",
    eventTimestamp: 1_700_000_000_000,
    event: {
      request: {
        method: "GET",
        url: "https://example.com/page?token=hidden#part",
        headers: { "cf-ray": "ray-1" },
      },
      response: { status: 200 },
    },
    logs: [],
    exceptions: [],
    ...over,
  }) as unknown as TraceItem;

const fetchOf = (status: number) => ({
  request: { method: "POST", url: "https://example.com/api", headers: {} },
  response: { status },
});

void test("a trace that went well is no failed trace, whatever it logged below an error", () => {
  assert.equal(failedTraceOf(trace(), options), null);
  const logs = [
    { level: "log", message: ["served"] },
    { level: "warn", message: [{ event: "facet.slow-start" }] },
  ];
  assert.equal(failedTraceOf(trace({ logs }), options), null);
  assert.equal(failedTraceOf(trace({ event: fetchOf(404) }), options), null);
  // the client went away: not the Worker's fault
  assert.equal(failedTraceOf(trace({ outcome: "canceled" }), options), null);
  assert.equal(failedTraceOf(trace({ outcome: "responseStreamDisconnected" }), options), null);
});

void test("an exception makes a failed trace: the request without its query, and the exception without its stack", () => {
  const exceptions = [
    { name: "TypeError", message: "x is not a function", stack: "at y", timestamp: 1 },
  ];
  assert.deepEqual(failedTraceOf(trace({ outcome: "exception", exceptions }), options), {
    type: TRACE_FAILED,
    id: "one",
    scriptName: "iterate-example-com-mind",
    entrypoint: "Mind",
    outcome: "exception",
    eventTimestamp: 1_700_000_000_000,
    method: "GET",
    url: "https://example.com/page",
    requestId: "ray-1",
    status: 200,
    exceptions: [{ name: "TypeError", message: "x is not a function" }],
    logs: [],
    omitted: 0,
  });
});

void test("each of these alone makes a failed trace: a 5xx answer, an error line, a platform-failure warning, a fault outcome", () => {
  assert.equal(failedTraceOf(trace({ event: fetchOf(500) }), options)?.status, 500);
  const error = failedTraceOf(
    trace({
      logs: [
        { level: "log", message: ["fine"] },
        { level: "error", message: ["it broke", { code: 3 }] },
      ],
    }),
    options,
  );
  // exact: the lines that are no failure stay out
  assert.deepEqual(error?.logs, [{ level: "error", message: 'it broke {"code":3}' }]);
  const healed = failedTraceOf(
    trace({
      logs: [{ level: "warn", message: [{ event: "facet.platform-failure-retry", tries: 2 }] }],
    }),
    options,
  );
  assert.deepEqual(healed?.logs, [
    { level: "warn", message: '{"event":"facet.platform-failure-retry","tries":2}' },
  ]);
  for (const outcome of ["exceededCpu", "exceededMemory", "loadShed", "unknown"])
    assert.equal(failedTraceOf(trace({ outcome }), options)?.outcome, outcome);
  // a call of an entrypoint names its method, and has no request
  const rpc = failedTraceOf(
    trace({ outcome: "exception", event: { rpcMethod: "append" } }),
    options,
  );
  assert.equal(rpc?.rpcMethod, "append");
  assert.equal(rpc?.url, undefined);
});

void test("a failed trace is cut short: ten lines, five hundred characters each, and the count of the rest", () => {
  const logs = Array.from({ length: 14 }, () => ({ level: "error", message: ["e".repeat(600)] }));
  const failed = failedTraceOf(trace({ logs }), options)!;
  assert.equal(failed.logs.length, 10);
  assert.equal(failed.omitted, 4);
  assert.equal(failed.logs[0]!.message, `${"e".repeat(500)}…`);
});

void test("what would feed itself is no failed trace: the queue's own delivery, and a tail's own trace", () => {
  const failing = { outcome: "exception", logs: [{ level: "error", message: ["not recorded"] }] };
  assert.equal(
    failedTraceOf(trace({ ...failing, event: { queue: QUEUE, batchSize: 1 } }), options),
    null,
  );
  assert.equal(failedTraceOf(trace({ ...failing, event: { consumedEvents: [] } }), options), null);
  // another queue's delivery is a trace like any other
  assert.ok(
    failedTraceOf(trace({ ...failing, event: { queue: "another", batchSize: 1 } }), options),
  );
});

void test("the tail sends each failed trace of a batch in one send, each with an id of its own, and nothing for a batch with none", async () => {
  const sent: { body: FailedTrace }[][] = [];
  const deps = {
    queueName: QUEUE,
    queue: {
      sendBatch: async (messages: Iterable<{ body: FailedTrace }>) => void sent.push([...messages]),
    },
    limit: { limit: async () => ({ success: true }) },
  };
  await tailed([trace(), trace()], deps);
  assert.equal(sent.length, 0);
  await tailed([trace({ outcome: "exception" }), trace(), trace({ event: fetchOf(502) })], deps);
  assert.equal(sent.length, 1);
  assert.deepEqual(
    sent[0]!.map(({ body }) => [body.outcome, body.status]),
    [
      ["exception", 200],
      ["ok", 502],
    ],
  );
  assert.notEqual(sent[0]![0]!.body.id, sent[0]![1]!.body.id);
});

void test("a Worker over its limit sends no more, and another Worker's failed trace still goes", async () => {
  const sent: FailedTrace[] = [];
  const counts = new Map<string, number>();
  const deps = {
    queueName: QUEUE,
    queue: {
      sendBatch: async (messages: Iterable<{ body: FailedTrace }>) =>
        void sent.push(...[...messages].map(({ body }) => body)),
    },
    // two of a key, as the binding counts them
    limit: {
      limit: async ({ key }: { key: string }) => {
        counts.set(key, (counts.get(key) || 0) + 1);
        return { success: counts.get(key)! <= 2 };
      },
    },
  };
  const noisy = Array.from({ length: 5 }, () => trace({ outcome: "exception" }));
  await tailed(
    [...noisy, trace({ outcome: "exception", scriptName: "iterate-example-com-auth" })],
    deps,
  );
  assert.deepEqual(
    sent.map((body) => body.scriptName),
    ["iterate-example-com-mind", "iterate-example-com-mind", "iterate-example-com-auth"],
  );
});
