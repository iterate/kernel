import { expect, test, vi } from "vitest";
import { codedError } from "iterate/lib";
import { unavailableError } from "iterate/platform-retry";
import type { StreamEvent } from "iterate/stream/processor";
import { FacetHandle } from "../context/dispatch.ts";
import { defineItxHost } from "../host.ts";
import type { Subscription } from "./core-processor.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";
import type { SubscriptionCursor } from "./stream.ts";

defineItxHost({ firstPartyFacets: {} });

function setup(pair = false, head = 10) {
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const row = {
    target: ["itx", "builtins", "facets", ["get", "test"], "processEventBatch"],
    configuredAtOffset: 1,
  };
  const metrics = vi.fn();
  const push = vi.fn<ConstructorParameters<typeof SubscriptionDelivery>[0]["pushEventBatchToFacet"]>(
    async () => {},
  );
  const catchUp = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined);
  const subscriptions = pair ? { test: row, sibling: row } : { test: row };
  const delivery = new SubscriptionDelivery({
    stream: {
      path: "/test",
      coreReducedState: { path: "/test", subscriptions, itxExpressionRewriteRules: {} },
      highestDurableOffset: () => head,
      versionEnded: () => false,
      storage: {
        listSubscriptionCursors: () => [],
        listSubscriptionDeliveries: () => [],
        writeSubscriptionCursor() {},
        deleteSubscriptionCursor() {},
        deleteSubscriptionDeliveries() {},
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
  function eventAt(offset: number, value = "content"): StreamEvent {
    return {
      path: "/test",
      type: "test/input",
      offset,
      payload: { value },
      source: { origin: "/test" },
      createdAt: new Date(now).toISOString(),
    };
  }
  function send(offset: number, value = "content") {
    const event = eventAt(offset, value);
    delivery.onCommit([event], offset - 1, offset);
    return JSON.stringify(event).length;
  }
  function holdNextPush() {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    push.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
    });
    return { started: started.promise, release: () => release.resolve() };
  }
  return {
    delivery,
    metrics,
    push,
    catchUp,
    eventAt,
    send,
    holdNextPush,
    row,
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

test("coalesced pending pushes keep caller, in-flight and sibling batches isolated", async () => {
  const { delivery, eventAt, push, done } = setup(true);
  const testReady = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const sibling1 = Promise.withResolvers<void>();
  const sibling2 = Promise.withResolvers<void>();
  push.mockImplementation(async (_facet, events, _range, _cause, info) => {
    if (info.name === "test" && events[0]?.offset === 2) {
      testReady.resolve();
      await finish.promise;
    } else if (info.name === "sibling" && events[0]?.offset === 2) sibling1.resolve();
    else if (info.name === "sibling" && events[0]?.offset === 3) sibling2.resolve();
  });
  const batch1 = [eventAt(2)];
  const batch2 = [eventAt(3)];
  const batch3 = [eventAt(4)];
  delivery.onCommit(batch1, 1, 2);
  await Promise.all([testReady.promise, sibling1.promise]);
  delivery.onCommit(batch2, 2, 3);
  await sibling2.promise;
  delivery.onCommit(batch3, 3, 4);
  const callsFor = (name: string) =>
    push.mock.calls
      .filter(([, , , , info]) => info.name === name)
      .map(([, events, range]) => ({ events, range }));
  expect(callsFor("test")[0]?.events).toEqual([batch1[0]]);
  expect([batch1, batch2, batch3].map((batch) => batch.length)).toEqual([1, 1, 1]);
  finish.resolve();
  await done();
  expect(callsFor("test")).toEqual([
    { events: [batch1[0]], range: { after: 1, through: 2 } },
    { events: [batch2[0], batch3[0]], range: { after: 2, through: 4 } },
  ]);
  expect(callsFor("sibling")).toEqual([
    { events: [batch1[0]], range: { after: 1, through: 2 } },
    { events: [batch2[0]], range: { after: 2, through: 3 } },
    { events: [batch3[0]], range: { after: 3, through: 4 } },
  ]);
});

test.each(["separate", "grouped"] as const)(
  "coalesced budget drops preserve ordering, ranges and reused char count (%s)",
  async (mode) => {
    const { delivery, eventAt, send, holdNextPush, push, done, metrics } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = holdNextPush();
    send(2);
    await held.started;
    const large = [3, 4, 5].map((offset, i) => eventAt(offset, "abc"[i]!.repeat(3 * 1024 * 1024)));
    const keptChars = JSON.stringify(large[1]).length + JSON.stringify(large[2]).length;
    if (mode === "grouped") delivery.onCommit(large, 2, 5);
    else for (const event of large) delivery.onCommit([event], event.offset - 1, event.offset);
    held.release();
    await done();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        event: "delivery.pending-push.dropped",
        name: "test",
        droppedEvents: 1,
        healFromOffset: 3,
      }),
    );
    expect(push).toHaveBeenCalledTimes(2);
    const [, events, range] = push.mock.calls[1]!;
    expect(events.map((e) => e.offset)).toEqual([4, 5]);
    expect(range).toEqual({ after: 3, through: 5 });
    expect(metrics.mock.calls).toEqual([
      [
        "subscription.facet_push_ms",
        [5, 1005, 0, 5, 0, 0, 0, 3, 5, 2, 1, keptChars, 1, -1, -1],
        "test",
      ],
    ]);
  },
);

test.each([
  ["one commit", [[0, 4]]],
  ["two pairs", [[0, 2], [2, 4]]],
  ["four separate", [[0, 1], [1, 2], [2, 3], [3, 4]]],
] as const)(
  "shared pending character budget trims identical subscribers consistently (%s)",
  async (_, slices) => {
    const { delivery, eventAt, push, done } = setup(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Five copies fit in the 8MiB cap and six do not. Equal-byte ties evict the earlier
    // subscription ("test") before "sibling" in delivery-map order.
    const body = "x".repeat(1_500_000);
    const all = [2, 3, 4, 5].map((offset) => eventAt(offset, body));
    for (const [start, end] of slices) {
      delivery.onCommit(all.slice(start, end), all[start]!.offset - 1, all[end - 1]!.offset);
    }
    await done();
    expect(push).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    const expected = [
      { name: "test", kept: all.slice(2), after: 3, droppedEvents: 2 },
      { name: "sibling", kept: all.slice(1), after: 2, droppedEvents: 1 },
    ];
    for (const { name, kept, after, droppedEvents } of expected) {
      const [, events, range] = push.mock.calls.find(([, , , , info]) => info.name === name)!;
      expect(events.map((e) => e.offset)).toEqual(kept.map((e) => e.offset));
      for (let i = 0; i < kept.length; i++) expect(events[i]).toBe(kept[i]);
      expect(range).toEqual({ after, through: 5 });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "delivery.pending-push.dropped",
          name,
          droppedEvents,
          healFromOffset: after,
        }),
      );
    }
  },
);

test("repeated pending trims preserve dense order, event identity and drop count", async () => {
  const { delivery, eventAt, send, holdNextPush, push, done } = setup(false, 30);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const held = holdNextPush();
  const body = "x".repeat(1_000_000);
  const sent = Array.from({ length: 20 }, (_, i) => eventAt(3 + i, body));
  send(2);
  await held.started;
  for (const event of sent) delivery.onCommit([event], event.offset - 1, event.offset);
  held.release();
  await done();
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      event: "delivery.pending-push.dropped",
      name: "test",
      droppedEvents: 12,
      healFromOffset: 14,
    }),
  );
  const [, delivered, range] = push.mock.calls[1]!;
  expect(delivered).toHaveLength(8);
  for (let i = 0; i < 8; i++) expect(delivered[i]).toBe(sent[12 + i]);
  expect(range).toEqual({ after: 14, through: 22 });
});

test("measures a shared incoming event once across two pending subscribers", async () => {
  const { delivery, eventAt, done } = setup(true);
  const shared = eventAt(3);
  delivery.onCommit([eventAt(2)], 1, 2);
  const stringify = vi.spyOn(JSON, "stringify");
  delivery.onCommit([shared], 2, 3);
  await done();
  expect(stringify.mock.calls.filter(([value]) => value === shared)).toHaveLength(1);
});

test.each(["separate", "grouped"] as const)(
  "filtered non-matches keep consistent pending ranges without waking or editing in-flight pushes (%s)",
  async (mode) => {
    const { delivery, eventAt, holdNextPush, push, done, row } = setup();
    (row as Subscription).consumes = ["test/input"];
    const held = holdNextPush();
    const skipped = (offset: number): StreamEvent => ({ ...eventAt(offset), type: "test/other" });
    const first = [skipped(2), eventAt(3), skipped(4)];
    if (mode === "grouped") delivery.onCommit(first, 1, 4);
    else {
      delivery.onCommit([first[0]!], 1, 2);
      expect(delivery.cursor("test")).toBeUndefined();
      delivery.onCommit([first[1]!], 2, 3);
      delivery.onCommit([first[2]!], 3, 4);
    }
    await held.started;
    const next = [skipped(5), eventAt(6), skipped(7)];
    if (mode === "grouped") delivery.onCommit(next, 4, 7);
    else for (const event of next) delivery.onCommit([event], event.offset - 1, event.offset);
    held.release();
    await done();
    expect(push).toHaveBeenCalledTimes(2);
    expect(
      push.mock.calls.map(([, events, range]) => ({
        offsets: events.map((e) => e.offset),
        range,
      })),
    ).toEqual([
      { offsets: [3], range: { after: 1, through: 4 } },
      { offsets: [6], range: { after: 4, through: 7 } },
    ]);
  },
);

test("a durable facet leaves trailing ephemeral offsets available for reuse after restart", async () => {
  const first = setup(false, 432);
  first.send(432);
  for (const offset of [433, 434])
    first.delivery.onCommit([{ ...first.eventAt(offset), ephemeral: true }], offset - 1, offset);
  await first.done();
  const checkpoint = first.push.mock.calls[0]![2].through;
  const restarted = setup(false, 434);
  const wake = { ...restarted.eventAt(433), type: "events.iterate.com/itx/woken" };
  restarted.delivery.onCommit([wake], 432, 433);
  restarted.send(434);
  await restarted.done();
  const received = restarted.push.mock.calls[0]![1].filter(event => event.offset > checkpoint);
  expect(received.map(event => event.offset)).toEqual([433, 434]);
});

test("leading ephemerals preserve the initial gap and reach explicit subscribers", async () => {
  for (const subscribed of [false, true]) {
    const { delivery, row, eventAt, send, done, push } = setup(false, 4);
    if (subscribed) (row as Subscription).consumes = ["test/input"];
    for (const offset of [2, 3])
      delivery.onCommit([{ ...eventAt(offset), ephemeral: true }], offset - 1, offset);
    send(4);
    await done();
    const [, events, range] = push.mock.calls[0]!;
    expect(range).toEqual({ after: 1, through: 4 });
    expect(events.map(event => event.offset)).toEqual(subscribed ? [2, 3, 4] : [4]);
  }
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
  expect(
    push.mock.calls.map(([, events, , , info]) => [info.name, events.map((e) => e.offset)]),
  ).toEqual([
    ["test", [2]],
    ["sibling", [2]],
  ]);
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
  }, true);
  advance(2_500);
  await delivery.deliverEveryCursorSubscription();
  expect(catchUp).toHaveBeenLastCalledWith(expect.any(FacetHandle), undefined, undefined, true);
  expect(delivery.cursor("test")).toBeUndefined();
});

test("a failed facet writing during catch-up cannot restart its retry budget", async () => {
  const { delivery, push, catchUp, send, done, advance } = setup(false, 17);
  const busy = unavailableError("overloaded", "busy");
  push.mockRejectedValue(busy);
  let head = 2;
  catchUp.mockImplementation(async () => {
    send(++head);
    throw busy;
  });
  send(head);
  await done();
  for (let attempt = 1; attempt <= 16; attempt++) {
    advance(60 * 60_000);
    await delivery.deliverEveryCursorSubscription();
    await done();
    if (attempt < 15) expect(delivery.cursor("test")).toMatchObject({ confirmedOffset: 1, attempt });
  }
  expect(catchUp).toHaveBeenCalledTimes(15);
  expect(delivery.cursor("test")).toBeUndefined();
});

test("advancing pages keep the debt without spending the consecutive failure limit", async () => {
  const { delivery, push, catchUp, send, done, advance, metrics } = setup(false, 500);
  push.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  send(2);
  await done();
  for (let i = 1; i <= 20; i++) {
    catchUp.mockResolvedValueOnce({ moreThrough: 2 + i });
    advance(1_500);
    await delivery.deliverEveryCursorSubscription();
    expect(delivery.cursor("test")).toMatchObject({
      facetCatchUpOwed: true, attempt: 0, confirmedOffset: 1, facetProgressThrough: 2 + i,
    });
    expect(catchUp.mock.calls[i - 1]?.[3]).toBe(true);
    if (i > 1) expect(catchUp.mock.calls[i - 1]?.[2]).toBeUndefined();
    await delivery.deliverEveryCursorSubscription();
    expect(catchUp).toHaveBeenCalledTimes(i);
  }
  expect(metrics.mock.calls.filter(([key]) => key === "subscription.facet_progress")).toHaveLength(20);
  advance(1_500);
  await delivery.deliverEveryCursorSubscription();
  expect(delivery.cursor("test")).toBeUndefined();
});

test.each([3, 2, 0, 1.5, 11, null, "5"])("an invalid or repeated progress mark %s cannot clear or refresh a claim", async mark => {
  const { delivery, push, catchUp, send, done, advance } = setup();
  push.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  send(2);
  await done();
  catchUp.mockResolvedValueOnce({ moreThrough: 3 });
  advance(1_500);
  await delivery.deliverEveryCursorSubscription();
  catchUp.mockResolvedValueOnce({ moreThrough: mark });
  advance(1_500);
  await delivery.deliverEveryCursorSubscription();
  expect(delivery.cursor("test")).toMatchObject({
    facetCatchUpOwed: true, confirmedOffset: 1, attempt: 1, facetProgressThrough: 3,
  });
});

test("a row replaced during checkpointing cannot inherit an old continuation", async () => {
  const { delivery, push, catchUp, send, done, advance, row } = setup();
  push.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  send(2);
  await done();
  const paused = Promise.withResolvers<unknown>();
  const ready = Promise.withResolvers<void>();
  catchUp.mockImplementationOnce(async () => { ready.resolve(); return paused.promise; });
  advance(1_500);
  const attempt = delivery.deliverEveryCursorSubscription();
  await ready.promise;
  row.configuredAtOffset = 9;
  // Remove the durable obligation as the replacement would.
  delivery.onCommit([{
    path: "/test", type: "events.iterate.com/itx/subscription-configured", offset: 9,
    payload: { name: "test", target: row.target }, source: { origin: "/test" },
    createdAt: new Date().toISOString(),
  }], 8, 9);
  paused.resolve({ moreThrough: 7 });
  await attempt;
  // The newly installed row has its own push covering offset 9.
  expect(delivery.cursor("test")?.facetProgressThrough).toBeUndefined();
  await done();
  expect(delivery.cursor("test")).toBeUndefined();
});

function restartFixture() {
  const stored = new Map<string, SubscriptionCursor>();
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const row: Subscription & { consumes: string[] } = {
    target: ["itx", "builtins", "facets", ["get", "test"], "processEventBatch"],
    consumes: ["test/script-requested"], configuredAtOffset: 1,
  };
  const subscriptions: Record<string, Subscription> = { test: row };
  const state = { path: "/test", subscriptions, itxExpressionRewriteRules: {} };
  const stream = {
    path: "/test", coreReducedState: state,
    highestDurableOffset: () => 500, versionEnded: () => false,
    read: () => ({ events: [] }),
    storage: {
      listSubscriptionCursors: () => [...stored.entries()],
      listSubscriptionDeliveries: () => [],
      writeSubscriptionCursor(name: string, data: SubscriptionCursor) {
        stored.set(name, structuredClone(data));
      },
      deleteSubscriptionCursor(name: string) { stored.delete(name); },
      deleteSubscriptionDeliveries() {},
    },
  };
  const start = () => {
    const push = vi.fn(async () => {});
    const recover = vi.fn(async (): Promise<unknown> => undefined);
    const metrics = vi.fn();
    const reconcile = vi.fn();
    const delivery = new SubscriptionDelivery({
      stream: stream as never,
      evaluateItxExpression: async () => ({ value: new FacetHandle(() => {}), validUntil: 0, routedTo: "" }),
      pushEventBatchToFacet: push, catchUpFacetFromLog: recover, metrics, reconcileAlarm: reconcile,
      runAsDelivery: (_, work) => work(),
      appendCopy: async () => {}, abortIncarnation() {},
    });
    const send = (offset: number, type = "test/script-requested", ephemeral = false) =>
      delivery.onCommit([{
        path: "/test", type, offset, payload: {}, source: { origin: "/test" },
        createdAt: new Date().toISOString(), ...(ephemeral && { ephemeral: true }),
      }], offset - 1, offset);
    return { delivery, send, push, recover, metrics, reconcile, done: () => delivery.deliveriesQueuedFor("test") };
  };
  return { start, stored, row, stream, advance(ms: number) { now += ms; } };
}

function unsubscribe(offset: number, ifConfiguredAtOffset: number, name = "test"): StreamEvent {
  return {
    path: "/test", type: "events.iterate.com/itx/subscription-configured", offset,
    payload: { name, target: null, ifConfiguredAtOffset },
    source: { origin: "/test" }, createdAt: new Date().toISOString(),
  };
}

test("a stale unsubscribe cannot cancel a replacement's pending input across a restart", async () => {
  const { start, stored, advance, row } = restartFixture();
  row.configuredAtOffset = 12;
  const live = start();
  live.push.mockImplementationOnce(() => new Promise(() => {}));
  live.send(13);
  const saved = stored.get("test");
  expect(saved).toMatchObject({ confirmedOffset: 12, facetCatchUpOwed: true });
  live.delivery.onCommit([unsubscribe(14, 10)], 13, 14);
  expect(stored.get("test")).toEqual(saved);
  expect(live.delivery.cursor("test")).toEqual(saved);
  const restored = start();
  expect(restored.delivery.deadlines()).toHaveLength(1);
  advance(1500);
  await restored.delivery.deliverEveryCursorSubscription();
  expect(live.recover).not.toHaveBeenCalled();
  expect(restored.recover).toHaveBeenCalledOnce();
  expect(stored.size).toBe(0);
});

test("a delayed durable unsubscribe leaves a replacement live callback attached", () => {
  const { start } = restartFixture();
  const live = start();
  const old = unsubscribe(14, 10, "feed");
  live.delivery.restoreLiveSubscriptions([{
    name: "feed",
    row: {
      target: ["itx", "builtins", "rpcStubs", ["get", "replacement"]],
      configuredAtOffset: 12, consumes: ["test/tick"],
    },
  }]);
  live.delivery.onCommit([old], 13, 14);
  expect(live.delivery.liveSubscriptions().get("feed")?.configuredAtOffset).toBe(12);
});

test("ephemeral live callback events cannot shadow a durable row or drop its delivery record", async () => {
  const { start, stored } = restartFixture();
  const live = start();
  const began = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  live.push.mockImplementationOnce(() => { began.resolve(); return finish.promise; });
  live.send(13);
  await began.promise;
  const saved = stored.get("test");
  live.delivery.onCommit([{
    ...unsubscribe(14, 14), ephemeral: true,
    payload: { name: "test", target: ["itx", "builtins", "rpcStubs", ["get", "subscription:test"]] },
  }], 13, 14);
  expect(live.delivery.liveSubscriptions().has("test")).toBe(false);
  expect(live.delivery.cursor("test")).toEqual(saved);
  live.delivery.onCommit([{ ...unsubscribe(15, 14), ephemeral: true }], 14, 15);
  expect(live.delivery.cursor("test")).toEqual(saved);
  finish.resolve();
  await live.done();
  expect(stored.size).toBe(0);
});

test("a stale unsubscribe is observable without starting a second catch-up", async () => {
  const { start, row } = restartFixture();
  row.configuredAtOffset = 12;
  const stale = unsubscribe(14, 10);
  row.consumes.push(stale.type);
  const live = start();
  live.delivery.onCommit([stale], 13, 14);
  await live.done();
  expect(live.push).toHaveBeenCalledOnce();
  expect(live.recover).not.toHaveBeenCalled();
});

test("only the removal that takes effect clears a halted fan-out's delivery records", () => {
  const { start, stored, stream } = restartFixture();
  const { subscriptions } = stream.coreReducedState;
  subscriptions.test = {
    configuredAtOffset: 12, ordered: false, target: ["itx", ["cd", "/sink"]],
    halted: { afterOffset: 13, attempts: 3 },
  };
  stored.set("test", { confirmedOffset: 13, attempt: 3 });
  const clear = vi.spyOn(stream.storage, "deleteSubscriptionDeliveries");
  const { delivery } = start();
  delivery.onCommit([unsubscribe(14, 10)], 13, 14);
  expect(clear).not.toHaveBeenCalled();
  expect(stored.get("test")).toMatchObject({ confirmedOffset: 13, attempt: 3 });
  // The core reducer removed the row on the matching conditional unsubscribe.
  delete subscriptions.test;
  delivery.onCommit([unsubscribe(15, 12)], 14, 15);
  expect(clear).toHaveBeenCalledExactlyOnceWith("test");
  expect(stored.size).toBe(0);
});

test("a restart before the first push recovers a filtered request without a snapshot or another append", async () => {
  const { start, stored, advance } = restartFixture();
  const first = start();
  first.push.mockImplementationOnce(() => new Promise(() => {}));
  first.send(319);
  expect(first.push).not.toHaveBeenCalled();
  expect(stored.get("test")).toMatchObject({ confirmedOffset: 318, attempt: 0, facetCatchUpOwed: true });
  expect(first.reconcile).toHaveBeenCalled();
  const restored = start();
  restored.delivery.pushWakeAtHead();
  expect(restored.delivery.deadlines()).toHaveLength(1);
  advance(1500);
  await restored.delivery.deliverEveryCursorSubscription();
  expect(restored.recover).toHaveBeenCalledOnce();
  expect(restored.push).not.toHaveBeenCalled();
  expect(stored.size).toBe(0);
  const next = start();
  advance(5000);
  await next.delivery.deliverEveryCursorSubscription();
  expect(next.recover).not.toHaveBeenCalled();
});

test("an earlier answer must not clear the durable reservation for a coalesced push", async () => {
  const { start, stored, advance } = restartFixture();
  const current = start();
  const answer = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  current.push.mockImplementationOnce(async () => { first.resolve(); await answer.promise; });
  current.push.mockImplementationOnce(async () => { second.resolve(); await new Promise(() => {}); });
  current.send(319);
  await first.promise;
  current.send(362);
  current.send(403);
  answer.resolve();
  await second.promise;
  expect(stored.get("test")?.facetCatchUpOwed).toBe(true);
  const restored = start();
  advance(1500);
  await restored.delivery.deliverEveryCursorSubscription();
  expect(restored.recover).toHaveBeenCalledOnce();
  expect(stored.size).toBe(0);
});

for (const when of ["early", "due"] as const) {
  test(`the ${when} alarm leaves an in-flight push to its owner`, async () => {
    const { start, advance, stored } = restartFixture();
    const live = start();
    live.reconcile.mockImplementation(() => live.delivery.deadlines());
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    live.push.mockImplementationOnce(() => {
      began.resolve();
      return release.promise;
    });
    live.send(319);
    await began.promise;
    const saved = stored.get("test");
    advance(when === "early" ? 100 : 1500);
    try {
      const pass = live.delivery.deliverEveryCursorSubscription().then(() => "finished");
      expect(await Promise.race([pass, new Promise((resolve) =>
        setTimeout(() => resolve("blocked"), 100))])).toBe("finished");
      const [next] = live.delivery.deadlines();
      expect(next!.at).toBeGreaterThan(Date.now());
      if (when === "early") expect(next!.at).toBe(saved?.nextAttemptAtMs);
      expect(stored.get("test")).toEqual(saved);
      expect(live.push).toHaveBeenCalledOnce();
      expect(live.recover).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await live.done();
    }
    expect(live.delivery.deadlines()).toEqual([]);
    expect(live.recover).not.toHaveBeenCalled();
    expect(stored.size).toBe(0);
  });
}

test("a busy check cannot move the stored deadline, consume a retry or delay recovery on restart", async () => {
  const { start, advance, stored } = restartFixture();
  stored.set("test", {
    confirmedOffset: 318, attempt: 2, nextAttemptAtMs: 1500, facetCatchUpOwed: true,
  });
  const live = start();
  const began = Promise.withResolvers<void>();
  live.push.mockImplementationOnce(() => {
    began.resolve();
    return new Promise(() => {});
  });
  live.send(320);
  await began.promise;
  const original = stored.get("test");
  advance(1500);
  await live.delivery.deliverEveryCursorSubscription();
  const [deferred] = live.delivery.deadlines();
  expect(deferred!.at).toBeGreaterThan(Date.now());
  expect(deferred!.attempt).toBe(2);
  expect(live.reconcile).toHaveBeenCalledWith(deferred!.at);
  await live.delivery.deliverEveryCursorSubscription();
  expect(live.delivery.deadlines()).toEqual([deferred]);
  expect(live.metrics).toHaveBeenCalledOnce();
  expect(live.metrics).toHaveBeenCalledWith("subscription.push_busy_ms",
    [1000, deferred!.at - Date.now(), 1, 318, 2], "test");
  expect(stored.get("test")).toEqual(original);
  expect(live.recover).not.toHaveBeenCalled();

  // Simulate losing the incarnation before the next check.
  const next = start();
  expect(next.delivery.deadlines()).toEqual([{ name: "test", at: 1500, attempt: 2 }]);
  await next.delivery.deliverEveryCursorSubscription();
  expect(next.recover).toHaveBeenCalledOnce();
  expect(stored.size).toBe(0);
});

test("a failed push returns an overdue row to the alarm immediately", async () => {
  const { start, advance, stored } = restartFixture();
  const live = start();
  const answer = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  live.push.mockImplementationOnce(() => {
    began.resolve();
    return answer.promise;
  });
  live.send(319);
  await began.promise;
  const due = live.delivery.deadlines();
  advance(1500);
  await live.delivery.deliverEveryCursorSubscription();
  expect(live.delivery.deadlines()[0]!.at).toBeGreaterThan(Date.now());
  live.reconcile.mockClear();
  answer.reject(unavailableError("overloaded", "busy"));
  await live.done();
  expect(live.reconcile).toHaveBeenCalled();
  expect(live.delivery.deadlines()).toEqual(due);
  await live.delivery.deliverEveryCursorSubscription();
  expect(live.recover).toHaveBeenCalledOnce();
  expect(stored.size).toBe(0);
});

test("a blocked coalesced push keeps one check with the original receipt until the last batch", async () => {
  const { start, advance, stored } = restartFixture();
  const live = start();
  const a = Promise.withResolvers<void>();
  const b = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  live.push.mockImplementationOnce(() => { first.resolve(); return a.promise; });
  live.push.mockImplementationOnce(() => { second.resolve(); return b.promise; });
  live.send(319);
  await first.promise;
  advance(1500);
  live.send(362);
  live.send(403);
  await live.delivery.deliverEveryCursorSubscription();
  a.resolve();
  await second.promise;
  expect(live.delivery.deadlines()[0]!.at).toBeGreaterThan(Date.now());
  advance(1500);
  await live.delivery.deliverEveryCursorSubscription();
  expect(stored.get("test")).toMatchObject({ confirmedOffset: 318, attempt: 0 });
  expect(live.recover).not.toHaveBeenCalled();
  b.resolve();
  await live.done();
  expect(live.push).toHaveBeenCalledTimes(2);
  expect(live.delivery.deadlines()).toEqual([]);
  expect(stored.size).toBe(0);
});

test("one busy check serves all overdue rows without spending their attempts", async () => {
  const { start, row, stream, stored, advance } = restartFixture();
  for (let n = 1; n < 16; n++) stream.coreReducedState.subscriptions["row" + n] = { ...row };
  const live = start();
  const release = Promise.withResolvers<void>();
  live.push.mockImplementation(() => release.promise);
  live.send(319);
  advance(1500);
  // A push can still be enqueued when an alarm finds it due.
  await live.delivery.deliverEveryCursorSubscription();
  for (let i = 0; i < 3; i++) {
    const d = live.delivery.deadlines();
    expect(d).toHaveLength(16);
    expect(new Set(d.map(r => r.at)).size).toBe(1);
    expect(d.every(r => r.at > Date.now() && r.attempt === 0)).toBe(true);
    advance(1500);
    await live.delivery.deliverEveryCursorSubscription();
  }
  expect(live.recover).not.toHaveBeenCalled();
  expect(live.push).toHaveBeenCalledTimes(16);
  release.resolve();
  await live.done();
  expect(stored.size).toBe(0);
});

test("a retired owner's return cannot settle or defer a replacement", async () => {
  const { start, row, stream, stored, advance } = restartFixture();
  const live = start();
  const stale = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  live.push.mockImplementationOnce(() => { began.resolve(); return stale.promise; });
  live.send(319);
  await began.promise;
  const old = live.done();
  advance(1500);
  await live.delivery.deliverEveryCursorSubscription();
  const replacement = { ...row, configuredAtOffset: 320 };
  stream.coreReducedState.subscriptions.test = replacement;
  live.delivery.onCommit([{
    ...unsubscribe(320, 1),
    payload: { name: "test", target: replacement.target, consumes: replacement.consumes },
  }], 319, 320);
  await live.done();
  live.push.mockRejectedValueOnce(unavailableError("overloaded", "busy"));
  live.send(321);
  await live.done();
  const saved = stored.get("test");
  expect(saved).toMatchObject({ confirmedOffset: 320, attempt: 0 });
  stale.resolve();
  await old;
  expect(stored.get("test")).toEqual(saved);
  expect(live.delivery.deadlines()[0]!.at).toBe(saved!.nextAttemptAtMs);
  advance(1500);
  await live.delivery.deliverEveryCursorSubscription();
  expect(stored.size).toBe(0);
});

test("a slow alarm retry remains exclusive across later alarms and retains a fallback wake", async () => {
  const { start, stored, advance } = restartFixture();
  stored.set("test", { confirmedOffset: 318, attempt: 0, nextAttemptAtMs: 999, facetCatchUpOwed: true });
  const live = start();
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  live.recover.mockImplementationOnce(() => { started.resolve(); return answer.promise; });
  const first = live.delivery.deliverEveryCursorSubscription();
  expect(live.reconcile).toHaveBeenCalledWith(expect.any(Number));
  expect(live.reconcile.mock.calls[0]![0]).toBeGreaterThan(Date.now());
  await started.promise;
  advance(2600);
  await live.delivery.deliverEveryCursorSubscription();
  expect(live.delivery.deadlines()[0]!.at).toBeGreaterThan(Date.now());
  expect(stored.get("test")?.attempt).toBe(1);
  expect(live.recover).toHaveBeenCalledOnce();
  answer.resolve();
  await first;
  expect(live.delivery.deadlines()).toEqual([]);
  expect(stored.size).toBe(0);
});

test("a clean push clears its reservation without an extra call or a slow-push metric", async () => {
  const { start, advance, stored } = restartFixture();
  const live = start();
  live.send(2);
  expect(stored.size).toBe(1);
  await live.done();
  expect(stored.size).toBe(0);
  expect(live.delivery.deadlines()).toEqual([]);
  expect(live.metrics).not.toHaveBeenCalled();
  advance(1500);
  await live.delivery.deliverEveryCursorSubscription();
  expect(live.recover).not.toHaveBeenCalled();
  expect(live.push).toHaveBeenCalledOnce();
});

test("a filtered-out event, a transient event and a lent callback never acquire a durable reservation", async () => {
  const { start, row, stored } = restartFixture();
  const current = start();
  current.send(2, "unrelated");
  current.send(3, "test/script-requested", true);
  expect(stored.size).toBe(0);
  await current.done();
  row.target[2] = "rpcStubs";
  current.send(4);
  expect(stored.size).toBe(0);
  expect(current.reconcile).not.toHaveBeenCalled();
  await current.done();
});

test("bounded catch-up checkpoints survive a second reset and preserve the original obligation", async () => {
  const { start, stored, advance } = restartFixture();
  const first = start();
  first.push.mockImplementationOnce(() => new Promise(() => {}));
  first.send(319);
  advance(1500);
  const next = start();
  next.recover.mockResolvedValueOnce({ moreThrough: 300 });
  await next.delivery.deliverEveryCursorSubscription();
  expect(stored.get("test")).toMatchObject({ confirmedOffset: 318, attempt: 0, facetProgressThrough: 300 });
  const again = start();
  advance(1500);
  again.recover.mockResolvedValueOnce({ moreThrough: 300 });
  await again.delivery.deliverEveryCursorSubscription();
  expect(stored.get("test")).toMatchObject({ confirmedOffset: 318, attempt: 1, facetProgressThrough: 300 });
  advance(2500);
  await again.delivery.deliverEveryCursorSubscription();
  expect(stored.size).toBe(0);
});

const WAKE = "events.iterate.com/itx/woken";
for (const empty of [true, false]) {
  test(`a due read owns the ${empty ? "empty" : "durable"} wake across restart`, async () => {
    const { start, stored, advance, row } = restartFixture();
    row.consumes.push(WAKE);
    const first = start();
    first.push.mockImplementationOnce(() => new Promise(() => {}));
    first.send(319);
    advance(1500);
    const restored = start();
    if (empty) restored.delivery.pushWakeAtHead();
    else restored.send(500, WAKE);
    await restored.done();
    expect(restored.push).not.toHaveBeenCalled();
    expect(stored.get("test")).toMatchObject({ confirmedOffset: 318, attempt: 0 });
    restored.recover.mockResolvedValueOnce({ moreThrough: 400 });
    await restored.delivery.deliverEveryCursorSubscription();
    expect(restored.recover).toHaveBeenCalledOnce();
    expect(stored.get("test")).toMatchObject({ confirmedOffset: 318, facetProgressThrough: 400 });
    advance(1500);
    await restored.delivery.deliverEveryCursorSubscription();
    expect(stored.size).toBe(0);
  });
}

test("a real input coalesced with an owed wake still reaches the push target", async () => {
  const { start, stored, advance, row } = restartFixture();
  row.consumes.push(WAKE);
  const first = start();
  first.push.mockImplementationOnce(() => new Promise(() => {}));
  first.send(319);
  advance(1500);
  const restored = start();
  restored.send(499, WAKE);
  restored.send(500);
  await restored.done();
  expect(restored.push).toHaveBeenCalledOnce();
  expect(restored.push).toHaveBeenCalledWith(expect.any(FacetHandle),
    [expect.objectContaining({ offset: 499 }), expect.objectContaining({ offset: 500 })],
    { after: 498, through: 500 }, expect.anything(), expect.anything());
  expect(stored.size).toBe(0);
});

test("wake pushes still run without debt and during future backoff", async () => {
  const { start, row } = restartFixture();
  row.consumes.push(WAKE);
  const first = start();
  first.delivery.pushWakeAtHead();
  await first.done();
  expect(first.push).toHaveBeenCalledOnce();
  first.push.mockImplementationOnce(() => new Promise(() => {}));
  first.send(501);
  const restored = start();
  restored.send(502, WAKE);
  await restored.done();
  expect(restored.push).toHaveBeenCalledOnce();
});
