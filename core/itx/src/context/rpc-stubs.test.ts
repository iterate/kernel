// A deploy takes every pager with no close event: a key that a row names and no pager holds at the
// wake has the grace of a dropped pager, so a lender that re-dials in it keeps its rows.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { SessionTeardown } from "../session.ts";
import { lendRpcStubOverPager } from "./rpc-stub-relay.ts";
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
    0 = Object.assign(new EventTarget(), {
      accept() {},
      send() {},
      close: (code: number, reason: string) => this[1].close(code, reason),
    });
    1 = {
      readyState: Number(WebSocket.OPEN),
      send: (data: string) => this[0].dispatchEvent(new MessageEvent("message", { data })),
      record: undefined as unknown,
      serializeAttachment(record: unknown) { this.record = record; },
      deserializeAttachment() { return this.record; },
      close: (code?: number, reason = "") => {
        if (this[1].readyState !== WebSocket.OPEN) return;
        this[1].readyState = WebSocket.CLOSED;
        if (code === undefined) return; // simulate a delayed server close event
        rpcStubs.rpcStubPagerClosed(this[1] as unknown as WebSocket, code);
        this[0].dispatchEvent(new CloseEvent("close", { code, reason }));
      },
    };
  });
  vi.stubGlobal("Response", class {
    static json = Response.json.bind(Response);
    readonly status: number;
    readonly headers: Headers;
    readonly webSocket: unknown;
    constructor(_body: null, init: ResponseInit) {
      this.status = init.status!;
      this.headers = new Headers(init.headers);
      this.webSocket = init.webSocket;
    }
  });
  const registrations = new Map<string, string>();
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
    unsetWhatNamesRpcStub: (rpcStubKey, reason) => {
      registrations.delete(rpcStubKey);
      unsets.push([rpcStubKey, reason]);
    },
    deviceRegistration: (key) => registrations.get(key),
    rpcStubFetch: {} as never,
    appendEvents: (_, { rpcStubKey, registration, redial, device }) => {
      if (device && !redial) registrations.set(rpcStubKey, registration);
      if (device) attaches.push(`${redial ? "redial" : "provide"} ${rpcStubKey}`);
      return device && !redial ? receipt : undefined;
    },
  });
  function upgrade(
    rpcStubKey: string,
    redial = false,
    registration = (redial && registrations.get(rpcStubKey)) || crypto.randomUUID(),
  ) {
    const header = encodeURIComponent(JSON.stringify({
      rpcStubKey, registration, appendEvents: [], device: rpcStubKey.startsWith("itx."), redial,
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
  return { rpcStubs, attach, upgrade, close, attaches, unsets, presence, pagers, registrations };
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
  close(attach(key), 1006);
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

test.each([
  ["same session", "before"],
  ["same session", "after"],
  ["overlapping daemon sessions", "before"],
  ["overlapping daemon sessions", "after"],
])(
  "%s keep the new provider when old recovery finishes %s replacement",
  async (scenario, order) => {
    const { rpcStubs, pagers, attaches, unsets, registrations } = directory();
    const key = "itx.computer0123456789abcdef";
    const old = new SessionTeardown();
    const fresh = scenario === "same session" ? old : new SessionTeardown();
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const tasks: Promise<unknown>[] = [];
    let dials = 0;
    const server = {
      lendRpcStub: rpcStubs.lendRpcStub.bind(rpcStubs),
      async fetch(url: string, init: RequestInit) {
        if (++dials === 2) {
          waiting.resolve();
          await resume.promise;
        }
        const result = rpcStubs.acceptRpcStubPagerWebSocket(new Request(url, init))!;
        return "afterConnect" in result ? result.afterConnect() : result;
      },
    };
    async function provide(session: SessionTeardown, name: string) {
      const handle = await lendRpcStubOverPager(
        () => server as never,
        { dup() { return this; }, health: () => name },
        key, [], (task) => tasks.push(task), { principal: null },
        undefined, undefined, undefined, true,
      );
      session.add(key, handle);
    }
    await provide(old, "old");
    const first = registrations.get(key)!;
    pagers[0]!.close(1006, "transport lost");
    await waiting.promise;
    if (order === "before") {
      resume.resolve();
      await Promise.all(tasks);
      expect(registrations.get(key)).toBe(first);
      expect(await rpcStubs.invokeRpcStub(key, [["health"]], { principal: null })).toBe("old");
    }
    await provide(fresh, "new");
    expect(registrations.get(key)).not.toBe(first);
    resume.resolve();
    await Promise.all(tasks);
    if (old !== fresh) old.disposeAll();
    expect(pagers).toHaveLength(order === "before" ? 3 : 2);
    expect(pagers.at(-1)!.readyState).toBe(WebSocket.OPEN);
    expect(attaches).toEqual([
      `provide ${key}`,
      ...(order === "before" ? [`redial ${key}`] : []),
      `provide ${key}`,
    ]);
    expect(unsets).toEqual([]);
    const dup = vi.fn();
    rpcStubs.lendRpcStub({ rpcStubKey: key, registration: first, stub: { dup } as never });
    expect(dup).not.toHaveBeenCalled();
    expect(await rpcStubs.invokeRpcStub(key, [["health"]], { principal: null })).toBe("new");
    fresh.disposeAll();
  },
);

test("stale recovery neither cancels a replacement's grace nor revives an ended device", () => {
  const { attach, close, upgrade, registrations, attaches, unsets } = directory();
  const key = "itx.computer0123456789abcdef";
  close(attach(key), 1006);
  const first = registrations.get(key)!;
  close(attach(key, true), 1006);
  expect(registrations.get(key)).toBe(first);
  close(attach(key), 1006);
  const second = registrations.get(key)!;
  expect(upgrade(key, true, first)).toHaveProperty("status", 409);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "dropped"]]);
  expect(upgrade(key, true, second)).toHaveProperty("status", 409);
  expect(attaches).toEqual([`provide ${key}`, `redial ${key}`, `provide ${key}`]);
});
