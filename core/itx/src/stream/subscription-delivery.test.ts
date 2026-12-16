import { expect, test, vi } from "vitest";
import { codedError } from "iterate/lib";
import { unavailableError } from "iterate/platform-retry";
import type { StreamEvent } from "iterate/stream/processor";
import { FacetHandle } from "../context/dispatch.ts";
import { defineItxHost } from "../host.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";

defineItxHost({ firstPartyFacets: {} });

function setup(pair = false) {
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const row = {
    target: ["itx", "builtins", "facets", ["get", "test"], "processEventBatch"],
    configuredAtOffset: 1,
  };
  const metrics = vi.fn();
  const push = vi.fn(async () => {});
  const catchUp = vi.fn(async () => {});
  const subscriptions = pair ? { test: row, sibling: row } : { test: row };
  const delivery = new SubscriptionDelivery({
    stream: {
      path: "/test",
      coreReducedState: { path: "/test", subscriptions, itxExpressionRewriteRules: {} },
      highestDurableOffset: () => 10,
      versionEnded: () => false,
      storage: {
        listSubscriptionCursors: () => [],
        listSubscriptionDeliveries: () => [],
        writeSubscriptionCursor() {},
        deleteSubscriptionCursor() {},
      },
      read: () => ({ events: [] }),
    } as never,
    evaluateItxExpression: async () => {
      now += 5;
      return { value: new FacetHandle(() => {}), validUntil: 0, routedTo: "" };
    },
    pushEventBatchToFacet: push,
    catchUpFacetFromLog: catchUp,
    metrics,
    reconcileAlarm() {},
    runAsDelivery: (_, work) => work(),
    appendCopy: async () => {},
    abortIncarnation() {},
  });
  function send(offset: number, value = "content") {
    const event: StreamEvent = {
      path: "/test",
      type: "test/input",
      offset,
      payload: { value },
      source: { origin: "/test" },
      createdAt: new Date(now).toISOString(),
    };
    delivery.onCommit([event], offset - 1, offset);
    return JSON.stringify(event).length;
  }
  return {
    delivery,
    metrics,
    push,
    catchUp,
    send,
    done: () => delivery.deliveriesQueuedFor("test"),
    advance(ms: number) {
      now += ms;
    },
  };
}

test("separates a slow call from the next coalesced batch's queue time", async () => {
  const { send, push, advance, done, metrics } = setup();
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  push.mockImplementationOnce(async () => {
    ready.resolve();
    await finish.promise;
  });
  const first = send(2);
  await ready.promise;
  const second = send(3);
  advance(800);
  const third = send(4);
  advance(20);
  finish.resolve();
  await done();
  expect(push).toHaveBeenCalledTimes(2);
  expect(metrics.mock.calls).toEqual([
    [
      "subscription.facet_push_ms",
      [825, 1000, 0, 5, 0, 820, 0, 1, 2, 1, 0, first, 1, -1, -1],
      "test",
    ],
    [
      "subscription.facet_push_ms",
      [825, 1005, 820, 5, 0, 0, 0, 2, 4, 2, 0, second + third, 1, -1, -1],
      "test",
    ],
  ]);
});

test("a fast push is silent, a refusal and its alarm are visible even when fast", async () => {
  const { delivery, send, push, advance, done, metrics, catchUp } = setup();
  send(2);
  await done();
  expect(metrics).not.toHaveBeenCalled();
  push.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  const size = send(3);
  await done();
  expect(delivery.cursor("test")?.facetCatchUpOwed).toBe(true);
  advance(1500);
  await delivery.deliverEveryCursorSubscription();
  expect(catchUp).toHaveBeenCalledOnce();
  expect(delivery.cursor("test")).toBeUndefined();
  expect(metrics.mock.calls).toEqual([
    ["subscription.facet_push_ms", [5, 1005, 0, 5, 0, 0, 1, 2, 3, 1, 0, size, 1, -1, -1], "test"],
    ["subscription.facet_catch_up_ms", [5, 2510, 5, 0, 0, 1, 2, 1], "test"],
  ]);
});

test("records backpressure separately when a sibling holds the in-flight allocation", async () => {
  const { send, push, advance, done, metrics } = setup(true);
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  push.mockImplementationOnce(async () => {
    ready.resolve();
    await finish.promise;
  });
  // Two copies together exceed the eight MiB budget. The sibling waits
  // after preparing its batch and before entering the target.
  send(2, "x".repeat(4 * 1024 * 1024));
  await ready.promise;
  expect(push).toHaveBeenCalledOnce();
  advance(980);
  finish.resolve();
  await done();
  expect(push).toHaveBeenCalledTimes(2);
  expect(metrics.mock.calls.map(([name, data, label]) => [name, label, data.slice(4, 7)])).toEqual([
    ["subscription.facet_push_ms", "test", [0, 980, 0]],
    ["subscription.facet_push_ms", "sibling", [980, 0, 0]],
  ]);
});

test("a restart marks the interrupted push before immediate log recovery", async () => {
  const { send, push, delivery, catchUp, done, metrics } = setup();
  push.mockRejectedValueOnce(codedError("FACET_ABORTED", "interrupted"));
  send(2);
  await done();
  await done();
  expect(delivery.cursor("test")).toBeUndefined();
  expect(catchUp).toHaveBeenCalledOnce();
  expect(metrics.mock.calls[0]![1][6]).toBe(3);
  expect(metrics.mock.calls[1]).toEqual([
    "subscription.facet_catch_up_ms",
    [5, 1005, 5, 0, 0, 1, 1, 0],
    "test",
  ]);
});

test("a later push reports the obligation it supersedes without waiting for telemetry", async () => {
  const { delivery, send, push, done, metrics } = setup();
  push.mockRejectedValueOnce(null);
  send(2);
  await done();
  expect(delivery.cursor("test")?.confirmedOffset).toBe(1);
  const size = send(3);
  await done();
  expect(delivery.cursor("test")).toBeUndefined();
  expect(metrics.mock.calls).toHaveLength(2);
  expect(metrics.mock.calls[1]).toEqual([
    "subscription.facet_push_ms",
    [5, 1005, 0, 5, 0, 0, 0, 2, 3, 1, 0, size, 1, 1, 0],
    "test",
  ]);
});

test("a timed out push and failed catch-up retain their retry and separate costs", async () => {
  const { delivery, send, push, advance, done, metrics, catchUp } = setup();
  push.mockImplementationOnce(async () => {
    advance(60_000);
    throw codedError("TIMEOUT", "no answer");
  });
  catchUp.mockImplementationOnce(async () => {
    advance(3000);
    throw unavailableError("overloaded", "busy");
  });
  const size = send(2);
  await done();
  await done();
  expect(delivery.cursor("test")?.facetCatchUpOwed).toBe(true);
  expect(metrics.mock.calls).toEqual([
    [
      "subscription.facet_push_ms",
      [60005, 1000, 0, 5, 0, 60000, 2, 1, 2, 1, 0, size, 1, -1, -1],
      "test",
    ],
    ["subscription.facet_catch_up_ms", [3005, 61005, 5, 3000, 1, 1, 1, 0], "test"],
  ]);
});

test("only the first durable alarm offers recovery after a failed push", async () => {
  const { send, push, catchUp, delivery, advance, done } = setup();
  push.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  catchUp.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  send(2);
  await done();
  advance(1_500);
  await delivery.deliverEveryCursorSubscription();
  const expected = { name: "test", configuredAtOffset: 1, after: 1 };
  expect(push).toHaveBeenCalledWith(
    expect.any(FacetHandle),
    expect.any(Array),
    { after: 1, through: 2 },
    expect.anything(),
    expected,
  );
  expect(catchUp).toHaveBeenCalledWith(expect.any(FacetHandle), undefined, {
    ...expected,
    stillOwed: expect.any(Function),
  });
  advance(2_500);
  await delivery.deliverEveryCursorSubscription();
  expect(catchUp).toHaveBeenLastCalledWith(expect.any(FacetHandle), undefined, undefined);
  expect(delivery.cursor("test")).toBeUndefined();
});
