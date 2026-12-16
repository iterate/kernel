// A deploy takes every pager with no close event: a key that a row names and no pager holds at the
// wake has the grace of a dropped pager, so a lender that re-dials in it keeps its rows.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  RPC_STUB_PAGER_DROP_GRACE_MS,
  RPC_STUB_PAGER_WEBSOCKET_HEADER,
  RpcStubDirectory,
  type LendEndReason,
} from "./rpc-stubs.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function directory(receipt = Promise.resolve(true)) {
  // Node has no hibernatable sockets or status 101 response.
  vi.stubGlobal("WebSocketPair", class {
    0 = {};
    1 = {
      readyState: Number(WebSocket.OPEN),
      record: undefined as unknown,
      serializeAttachment(record: unknown) { this.record = record; },
      deserializeAttachment() { return this.record; },
      close() { this.readyState = WebSocket.CLOSED; },
    };
  });
  vi.stubGlobal("Response", class {
    static json = Response.json.bind(Response);
    readonly status: number;
    constructor(_body: null, init: ResponseInit) {
      this.status = init.status!;
    }
  });
  const pagers: WebSocket[] = [];
  const attaches: string[] = [];
  const unsets: [string, LendEndReason][] = [];
  const presence: string[] = [];
  const rpcStubs = new RpcStubDirectory({
    ctx: {
      acceptWebSocket: (socket) => void pagers.push(socket),
      getWebSockets: () => pagers,
    },
    onPresence: (kind, rpcStubKey) => void presence.push(`${kind} ${rpcStubKey}`),
    unsetWhatNamesRpcStub: (rpcStubKey, reason) => void unsets.push([rpcStubKey, reason]),
    rpcStubFetch: {} as never,
    appendEvents: (_, { rpcStubKey, redial, device }) => {
      if (device) attaches.push(`${redial ? "redial" : "provide"} ${rpcStubKey}`);
      return device && !redial ? receipt : undefined;
    },
  });
  function upgrade(rpcStubKey: string, redial = false) {
    const header = encodeURIComponent(JSON.stringify({
      rpcStubKey, appendEvents: [], device: rpcStubKey.startsWith("itx."), redial,
    }));
    return rpcStubs.acceptRpcStubPagerWebSocket(
      new Request("https://context.test", {
        headers: { [RPC_STUB_PAGER_WEBSOCKET_HEADER]: header },
      }),
    )!;
  }
  function attach(rpcStubKey: string, redial = false) {
    upgrade(rpcStubKey, redial);
    return pagers.at(-1)!;
  }
  function close(socket: WebSocket, code: number) {
    socket.close();
    rpcStubs.rpcStubPagerClosed(socket, code);
  }
  return { rpcStubs, attach, upgrade, close, attaches, unsets, presence };
}

test("a key lost at a wake keeps its rows when its lender re-dials within the drop's grace", () => {
  const { rpcStubs, attach, unsets, presence } = directory();
  rpcStubs.rpcStubPagerLost("subscription:page-a");
  expect(presence).toEqual(["detached subscription:page-a"]);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  attach("subscription:page-a", true);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([]);
});

test("a key lost at a wake that nobody re-dials is un-set when the drop's grace ends", () => {
  const { rpcStubs, unsets } = directory();
  rpcStubs.rpcStubPagerLost("subscription:page-a");
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  expect(unsets).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([["subscription:page-a", "lost"]]);
});

test("a key in a drop's grace is listed as held, so a census at the wake leaves it to its lender", () => {
  const { rpcStubs } = directory();
  rpcStubs.rpcStubPagerLost("subscription:page-a");
  expect(rpcStubs.listRpcStubKeys()).toEqual(["subscription:page-a"]);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(rpcStubs.listRpcStubKeys()).toEqual([]);
});

test("a fresh device lend replaces the same key without a late end from the prior pager", () => {
  const { attach, close, attaches, unsets, presence } = directory();
  const key = "itx.computer0123456789abcdef";
  const first = attach(key);
  const second = attach(key);
  close(second, 1006);
  close(first, 1000);
  expect(unsets).toEqual([]);
  expect(presence).toEqual([`attached ${key}`, `detached ${key}`]);
  const current = attach(key, true);
  expect(attaches).toEqual([`provide ${key}`, `provide ${key}`, `redial ${key}`]);
  close(current, 1000);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "closed"]]);
});

test.each([false, true])("a replacement that drops gets its own full grace (redial %s)", (redial) => {
  const { attach, close, rpcStubs, unsets } = directory();
  const key = "itx.computer0123456789abcdef";
  rpcStubs.rpcStubPagerLost(key);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  close(attach(key, redial), 1006);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  expect(unsets).toEqual([]);
  expect(rpcStubs.listRpcStubKeys()).toEqual([key]);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([[key, "dropped"]]);
  expect(rpcStubs.listRpcStubKeys()).toEqual([]);
});

test("an already-closing pager cannot end a replacement during its grace", () => {
  const { attach, close, unsets } = directory();
  const key = "itx.computer0123456789abcdef";
  const first = attach(key);
  first.close();
  close(attach(key), 1006);
  close(first, 1000);
  expect(unsets).toEqual([]);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "dropped"]]);
});

test("only fresh device upgrades wait for their platform registration", async () => {
  const receipt = Promise.withResolvers<boolean>();
  const { upgrade } = directory(receipt.promise);
  const key = "itx.computer0123456789abcdef";
  const fresh = upgrade(key);
  if (!("afterConnect" in fresh)) throw Error("missing registration wait");
  const done = vi.fn();
  const response = fresh.afterConnect().then(done);
  await Promise.resolve();
  expect(done).not.toHaveBeenCalled();
  expect(upgrade("subscription:other")).not.toHaveProperty("afterConnect");
  receipt.resolve(true);
  await response;
  expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 101 }));
  expect(upgrade(key, true)).not.toHaveProperty("afterConnect");
});

test("failed registration retires only the socket that still holds the name", async () => {
  const { upgrade, rpcStubs, unsets } = directory(Promise.resolve(false));
  const key = "itx.computer0123456789abcdef";
  const old = upgrade(key);
  const current = upgrade(key);
  if (!("afterConnect" in old) || !("afterConnect" in current)) throw Error("expected device");
  expect((await old.afterConnect()).status).toBe(409);
  expect(unsets).toEqual([]);
  expect(rpcStubs.listRpcStubKeys()).toEqual([key]);
  expect((await current.afterConnect()).status).toBe(503);
  expect(unsets).toEqual([[key, "closed"]]);
  expect(rpcStubs.listRpcStubKeys()).toEqual([]);
});
