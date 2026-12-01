// In-memory live-callback subscriptions: zero SQLite writes on subscribe/unsubscribe, live push
// delivery, ephemeral attach/detach notifications for durable subscribers (e.g. call.ts),
// hibernation restoration from WebSocket attachments, and newVersion() capstone delivery.
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import { FacetHandle, RpcStubHandle } from "../context/dispatch.ts";
import { defineItxHost } from "../host.ts";
import { normalizeControlEvent, type Subscription } from "./core-processor.ts";
import { Stream } from "./stream.ts";
import { SubscriptionDelivery } from "./subscription-delivery.ts";

defineItxHost({ firstPartyFacets: {} });

test("ephemeral live-callback subscribe and unsubscribe write zero rows to SQLite and still deliver events", async () => {
  const db = new DatabaseSync(":memory:");
  let sqlWrites = 0;
  let delivery: SubscriptionDelivery | undefined;
  const stream = new Stream({
    storage: countingStorageOf(db, () => void sqlWrites++) as never,
    path: "/rooms/one",
    onCommit: (freshEvents, afterOffset, throughOffset) => {
      delivery?.onCommit(freshEvents, afterOffset, throughOffset);
    },
  });
  stream.appendWakeRecord({ cause: "call" });

  const pushedToLive: { name: string; events: StreamEvent[] }[] = [];
  const pushedToFacet: StreamEvent[] = [];
  delivery = makeDelivery(stream, {
    onRpcStub: (name, events) => pushedToLive.push({ name, events }),
    onFacet: (events) => pushedToFacet.push(...events),
  });

  // Set up a durable facet that explicitly consumes `subscription-configured` (like call.ts).
  stream.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: {
          name: "call",
          target: "itx.builtins.facets.get('call').processEventBatch",
          consumes: ["events.iterate.com/itx/subscription-configured"],
        },
      },
      "/rooms/one",
    ),
  );
  await delivery.deliveriesQueuedFor("call");
  pushedToFacet.length = 0;

  // Baseline SQLite state before live-callback subscribe.
  const durableHeadBefore = stream.highestDurableOffset();
  sqlWrites = 0;

  // 1. Live-callback subscribe (ephemeral) -> zero SQLite writes!
  stream.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        ephemeral: true,
        payload: {
          name: "sub-live",
          target: ["itx", "builtins", "rpcStubs", ["get", "subscription:sub-live"]],
          consumes: ["events.iterate.com/chat/message"],
        },
        source: {
          origin: "/rooms/one",
          principal: { actor: "user_1", email: "a@example.com" },
          via: { appPage: "dash.example.com" },
        },
      },
      "/rooms/one",
    ),
  );
  await delivery.deliveriesQueuedFor("call");

  expect(sqlWrites).toBe(0);
  expect(stream.highestDurableOffset()).toBe(durableHeadBefore);
  expect(stream.coreReducedState.subscriptions["sub-live"]).toBeUndefined();
  expect(delivery.liveSubscriptions().get("sub-live")).toMatchObject({
    target: ["itx", "builtins", "rpcStubs", ["get", "subscription:sub-live"]],
    consumes: ["events.iterate.com/chat/message"],
    heldBy: {
      principal: { actor: "user_1", email: "a@example.com" },
      via: { appPage: "dash.example.com" },
    },
  });
  // Durable facet consuming `subscription-configured` received the ephemeral attach!
  expect(pushedToFacet.map((e) => [e.type, e.ephemeral, e.payload])).toEqual([
    [
      "events.iterate.com/itx/subscription-configured",
      true,
      expect.objectContaining({ name: "sub-live" }),
    ],
  ]);

  // 2. Durable and ephemeral matching events are delivered to the live callback.
  stream.append({
    type: "events.iterate.com/chat/message",
    payload: { text: "hello" },
  });
  stream.append({
    type: "events.iterate.com/chat/message",
    ephemeral: true,
    payload: { text: "typing" },
  });
  stream.append({
    type: "events.iterate.com/other/ignored",
    payload: {},
  });
  await flushDeliveries();

  expect(pushedToLive.flatMap((p) => p.events.map((e) => e.payload))).toEqual([
    { text: "hello" },
    { text: "typing" },
  ]);

  // 3. `liveCallbacks()` includes the in-memory live subscription (for `itx.newVersion()`).
  const callbacks = await delivery.liveCallbacks();
  expect(callbacks).toHaveLength(1);

  // 4. Unsubscribe (ephemeral target: null) -> zero SQLite writes!
  pushedToFacet.length = 0;
  pushedToLive.length = 0;
  const durableHeadBeforeUnset = stream.highestDurableOffset();
  sqlWrites = 0;

  stream.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        ephemeral: true,
        payload: { name: "sub-live", target: null },
      },
      "/rooms/one",
    ),
  );
  await delivery.deliveriesQueuedFor("call");

  expect(sqlWrites).toBe(0);
  expect(stream.highestDurableOffset()).toBe(durableHeadBeforeUnset);
  expect(delivery.liveSubscriptions().has("sub-live")).toBe(false);
  // Durable facet consuming `subscription-configured` received the ephemeral detach!
  expect(pushedToFacet.map((e) => [e.type, e.ephemeral, e.payload])).toEqual([
    ["events.iterate.com/itx/subscription-configured", true, { name: "sub-live", target: null }],
  ]);

  // Further events are no longer delivered to the unsubscribed live callback.
  stream.append({
    type: "events.iterate.com/chat/message",
    payload: { text: "after-unsubscribe" },
  });
  await flushDeliveries();
  expect(pushedToLive).toEqual([]);
});

test("restoreLiveSubscriptions restores delivery after DO hibernation with zero SQLite writes", async () => {
  const db = new DatabaseSync(":memory:");
  let sqlWrites = 0;
  let delivery: SubscriptionDelivery | undefined;
  const stream = new Stream({
    storage: countingStorageOf(db, () => void sqlWrites++) as never,
    path: "/rooms/one",
    onCommit: (freshEvents, afterOffset, throughOffset) => {
      delivery?.onCommit(freshEvents, afterOffset, throughOffset);
    },
  });
  stream.appendWakeRecord({ cause: "call" });

  const pushed: StreamEvent[] = [];
  delivery = makeDelivery(stream, {
    onRpcStub: (_name, events) => pushed.push(...events),
  });

  sqlWrites = 0;
  const restoredRow: Subscription = {
    target: ["itx", "builtins", "rpcStubs", ["get", "subscription:sub-hibernated"]],
    consumes: ["events.iterate.com/chat/message"],
    configuredAtOffset: 99,
  };
  delivery.restoreLiveSubscriptions([{ name: "sub-hibernated", row: restoredRow }]);
  expect(sqlWrites).toBe(0);

  stream.append({
    type: "events.iterate.com/chat/message",
    ephemeral: true,
    payload: { text: "after-wake" },
  });
  await flushDeliveries();

  expect(sqlWrites).toBe(0);
  expect(pushed.map((e) => e.payload)).toEqual([{ text: "after-wake" }]);
});

test("normalizeControlEvent refuses ephemeral subscription-configured for non-live-callback targets", () => {
  expect(() =>
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        ephemeral: true,
        payload: {
          name: "proc",
          target: "itx.builtins.facets.get('proc').processEventBatch",
        },
      },
      "/rooms/one",
    ),
  ).toThrow("only live-callback subscriptions may be ephemeral");
});

function makeDelivery(
  stream: Stream,
  handlers: {
    onRpcStub?: (name: string, events: StreamEvent[]) => void;
    onFacet?: (events: StreamEvent[]) => void;
  },
) {
  return new SubscriptionDelivery({
    stream,
    evaluateItxExpression: async (expression) => {
      const spelled = JSON.stringify(expression);
      const value = spelled.includes("rpcStubs")
        ? new RpcStubHandle((steps) => {
            const first = steps[0];
            if (Array.isArray(first)) handlers.onRpcStub?.(spelled, first[1] as StreamEvent[]);
          })
        : spelled.includes("facets")
          ? new FacetHandle(() => {})
          : {};
      return { value, validUntil: Infinity, routedTo: spelled };
    },
    refuseHeldVerb: async () => {},
    pushEventBatchToFacet: async (_handle, events) => {
      handlers.onFacet?.(events);
    },
    catchUpFacetFromLog: async () => {},
    reconcileAlarm: () => {},
    runAsDelivery: (_events, call) => call(),
    appendCopy: async () => {},
    abortIncarnation: () => {},
    metrics: () => {},
  });
}

async function flushDeliveries() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function countingStorageOf(db: DatabaseSync, onWrite: () => void) {
  return {
    sql: {
      exec(query: string, ...params: unknown[]) {
        const statement = db.prepare(query);
        const isRead = /^\s*(select|with|pragma)/i.test(query);
        if (!isRead) onWrite();
        const rows = isRead
          ? (statement.all(...(params as never[])) as Record<string, unknown>[])
          : (statement.run(...(params as never[])), []);
        return {
          toArray: () => rows,
          one: () => rows[0],
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN");
      try {
        const out = closure();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
