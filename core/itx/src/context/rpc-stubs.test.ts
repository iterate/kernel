// A deploy takes every pager with no close event: a key that a row names and no pager holds at the
// wake has the grace of a dropped pager, so a lender that re-dials in it keeps its rows.
import { RpcStub, RpcTarget } from "capnweb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { defineItxHost } from "../host.ts";
import { IterateContextRpcTarget, type IterateContextNamespace } from "../iterate-context.ts";
import { askerOf } from "../on-behalf-of.ts";
import type { LendEnd } from "iterate/api";
import type { Caller } from "../caller.ts";
import { itxHandleReferenceOf } from "./dispatch.ts";
import { DurableObjectNameCodec } from "./paths.ts";
import { Residency } from "./residency.ts";
import { SessionTeardown } from "../session.ts";
import { lendRpcStubOverPager, whileClientAnswers } from "./rpc-stub-relay.ts";
import {
  RPC_STUB_PAGER_DROP_GRACE_MS,
  RPC_STUB_PAGER_WEBSOCKET_HEADER,
  RPC_STUB_REGISTRATION_HEADER,
  RPC_STUB_END_HEADER,
  RpcStubDirectory,
  appendAtAttach,
  type Registration,
  isRegisteredLend,
} from "./rpc-stubs.ts";

defineItxHost({ firstPartyFacets: {} });
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function directory(
  receipt = Promise.resolve(true),
  onAppend?: (events: Parameters<typeof appendAtAttach>[0]["events"], redial: boolean) => void,
) {
  const faults = { liveSubscription: false };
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
      serializeAttachment(record: unknown) {
        // Only the full record carrying the live row fails, as an unserializable row would.
        if (faults.liveSubscription && (record as { liveSubscription?: unknown }).liveSubscription)
          throw new DOMException("attachment could not be serialized", "DataCloneError");
        this.record = record;
      },
      deserializeAttachment() { return this.record; },
      close: (code?: number, reason = "") => {
        if (this[1].readyState !== WebSocket.OPEN) return;
        this[1].readyState = WebSocket.CLOSED;
        if (code === undefined) return; // simulate a delayed server close event
        rpcStubs.rpcStubPagerClosed(this[1] as unknown as WebSocket, code, reason);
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
  const grants = new Map<string, string>();
  const removed = new Set<string>();
  const registrations = new Map<string, Registration>();
  const lost = new Map<string, Registration>();
  const pagers: WebSocket[] = [];
  const attaches: string[] = [];
  const unsets: [string, LendEnd][] = [];
  const presence: string[] = [];
  const rejected: (string | undefined)[][] = [];
  const onLastBorrowReturned = vi.fn<() => void>();
  const rpcStubs = new RpcStubDirectory({
    onLastBorrowReturned,
    rejectLiveSubscription: (failed, previous) => void rejected.push([failed.name, previous?.name]),
    ctx: {
      acceptWebSocket: (socket) => void pagers.push(socket),
      getWebSockets: () => pagers,
    },
    onPresence: (kind, rpcStubKey) => void presence.push(`${kind} ${rpcStubKey}`),
    unsetWhatNamesRpcStub: (rpcStubKey, reason) => {
      const owner = registrations.get(rpcStubKey);
      if (owner && reason === "lost") lost.set(rpcStubKey, owner);
      registrations.delete(rpcStubKey);
      unsets.push([rpcStubKey, reason]);
    },
    ruleFor: (key) => removed.has(key) ? undefined : ({
      match: ["itx", "example"],
      target: ["itx", "builtins", "rpcStubs", ["get", key]],
      lentBy: grants.get(key),
    }),
    revokeRegistration: (key, reason) => {
      registrations.delete(key);
      unsets.push([key, reason]);
    },
    lostRegistrationFor: key => lost.get(key),
    registrationFor: (key) => registrations.get(key),
    rpcStubFetch: {} as never,
    liveSubscriptionFor: (key) => !key.startsWith("subscription:") || removed.has(key) ? undefined : {
      name: key.slice("subscription:".length),
      row: { target: ["itx", "builtins", "rpcStubs", ["get", key]], configuredAtOffset: 1 },
    },
    appendEvents: (events, lend) => {
      const { rpcStubKey, registration, redial, kind, lenderStamp } = lend;
      if (onAppend) onAppend(events, redial);
      else if (events.some(e => e.type === "events.iterate.com/itx/subscription-configured")) removed.delete(rpcStubKey);
      if (!isRegisteredLend(lend)) return;
      attaches.push(`${redial ? "redial" : "provide"} ${rpcStubKey}`);
      if (redial) return;
      lost.delete(rpcStubKey);
      // The rewrite commits synchronously, before the new registration is persisted.
      if (lend.onlyFrom) {
        removed.delete(rpcStubKey);
        grants.set(rpcStubKey, lend.onlyFrom);
        rpcStubs.endUnboundRegistration(rpcStubKey);
      }
      registrations.set(rpcStubKey, { pager: registration, registration: crypto.randomUUID(), gadget: kind, grant: lenderStamp?.grant });
      return kind ? receipt : undefined;
    },
  });
  function upgrade(
    rpcStubKey: string,
    redial = false,
    registration = (redial && registrations.get(rpcStubKey)?.pager) || crypto.randomUUID(),
    { kind, grant, appendEvents = [] }: { kind?: string; grant?: string; appendEvents?: unknown[] } =
      rpcStubKey.startsWith("itx.") ? { kind: "custom" } : {},
  ) {
    const header = encodeURIComponent(JSON.stringify({
      rpcStubKey, registration, kind, appendEvents, redial,
      ...(grant && { onlyFrom: grant, lenderStamp: { principal: null, grant } }),
    }));
    return rpcStubs.acceptRpcStubPagerWebSocket(
      new Request("https://context.test", {
        headers: { [RPC_STUB_PAGER_WEBSOCKET_HEADER]: header },
      }),
    )!;
  }
  function plain(key: string, grant: string, pager?: string) {
    const reply = upgrade(key, pager !== undefined, pager, { grant });
    if ("afterConnect" in reply) throw Error("plain registrations must be synchronous");
    return reply;
  }
  async function attach(rpcStubKey: string, redial = false) {
    const result = upgrade(rpcStubKey, redial);
    const reply = "afterConnect" in result ? await result.afterConnect() : result;
    expect(reply.status).toBe(101);
    return pagers.at(-1)!;
  }
  function close(socket: WebSocket, code: number) {
    socket.close();
    rpcStubs.rpcStubPagerClosed(socket, code);
  }
  const pins = { pinCallStarted: vi.fn(), pinCallEnded: vi.fn() };
  const bind = (key: string, id = registrations.get(key)?.registration ?? "") =>
    rpcStubs.bind(key, id, { principal: null }, pins);
  return { rpcStubs, onLastBorrowReturned, attach, upgrade, close, attaches, unsets, presence, pagers, registrations, bind, pins, grants, plain, removed, faults, rejected };
}

test.each(["close", "replace", "drop", "expiry", "failure"])("releasing the last borrowed stub on %s cancels its idle timer", async how => {
  const { attach, close, registrations, rpcStubs, onLastBorrowReturned, unsets } = directory();
  const residency = new Residency({
    name: "/",
    rpcStubs,
    facetHost: {
      snapshot: () => ({ facetWorkInFlight: 0, liveFacetNames: [] }),
      resetUnclaimedLoadedFacets: vi.fn(), startFacetsTheLastIncarnationRan: vi.fn(),
      hasPinnedFacet: () => false,
    },
    scriptRunsInFlight: () => 0,
    reconcileAlarm: vi.fn(),
    inboundCallsHeldChanged: vi.fn(),
  });
  onLastBorrowReturned.mockImplementation(() => residency.checkBorrowedRpcStubs());
  const keys = ["itx.first", "itx.second"];
  const dispose = vi.fn();
  const sockets = [];
  for (const key of keys) {
    sockets.push(await attach(key));
    rpcStubs.lendRpcStub({
      rpcStubKey: key, registration: registrations.get(key)!.pager,
      stub: { invoke: async () => { throw Error("Network connection lost"); }, [Symbol.dispose]: dispose } as never,
    });
    residency.checkBorrowedRpcStubs();
  }
  expect(vi.getTimerCount()).toBe(1);
  close(sockets[0]!, 1000);
  expect(onLastBorrowReturned).not.toHaveBeenCalled();
  expect(residency.busy()).toBe(true);
  if (how === "replace") await attach(keys[1]!);
  else if (how === "expiry") vi.advanceTimersByTime(30_000);
  else if (how === "failure")
    await expect(rpcStubs.invokeRpcStub(keys[1]!, [["read"]], { principal: null })).rejects.toThrow("offline");
  else close(sockets[1]!, how === "drop" ? 1006 : 1000);
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(rpcStubs.hasBorrowedRpcStubs()).toBe(false);
  expect(residency.busy()).toBe(false);
  expect(onLastBorrowReturned).toHaveBeenCalledOnce();
  if (how === "drop") {
    // The reconnect grace still protects the registration after the stub is gone.
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
    expect(unsets).toContainEqual([keys[1], "lost"]);
  }
  expect(vi.getTimerCount()).toBe(0);
});

test("the short loan is only for subscriptions, and a callback can be paged again", async () => {
  const { attach, close, rpcStubs, unsets } = directory();
  const key = "subscription:updates";
  const callback = await attach(key);
  const named = await attach("itx.display");
  const dispose = vi.fn();
  const lend = (socket: WebSocket, rpcStubKey: string) => {
    const { registration } = socket.deserializeAttachment();
    rpcStubs.lendRpcStub({
      rpcStubKey, registration,
      stub: { invoke: async () => "answered", [Symbol.dispose]: dispose } as never,
    });
  };
  expect(rpcStubs.onlySubscriptionStubsBorrowed()).toBe(false);
  lend(callback, key);
  expect(rpcStubs.onlySubscriptionStubsBorrowed()).toBe(true);
  lend(named, "itx.display");
  expect(rpcStubs.onlySubscriptionStubsBorrowed()).toBe(false);
  close(named, 1000);
  expect(rpcStubs.onlySubscriptionStubsBorrowed()).toBe(true);
  rpcStubs.returnBorrowedRpcStubs();
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(callback.readyState).toBe(WebSocket.OPEN);
  lend(callback, key);
  await expect(rpcStubs.invokeRpcStub(key, [["update"]], { principal: null })).resolves.toBe("answered");
  expect(unsets).not.toContainEqual([key, expect.anything()]);
  close(callback, 1000);
  expect(dispose).toHaveBeenCalledTimes(3);
});

test("a key lost at a wake keeps its rows when its lender re-dials within the drop's grace", async () => {
  const { rpcStubs, attach, unsets, presence } = directory();
  rpcStubs.rpcStubPagerLost("subscription:page-a");
  expect(presence).toEqual(["detached subscription:page-a"]);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  await attach("subscription:page-a", true);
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

test("a fresh gadget lend replaces the same key without a late end from the prior pager", async () => {
  const { attach, close, attaches, unsets, presence } = directory();
  const key = "itx.computer0123456789abcdef";
  const first = await attach(key);
  const second = await attach(key);
  close(second, 1006);
  close(first, 1000);
  expect(unsets).toEqual([]);
  expect(presence).toEqual([`attached ${key}`, `detached ${key}`]);
  const current = await attach(key, true);
  expect(attaches).toEqual([`provide ${key}`, `provide ${key}`, `redial ${key}`]);
  close(current, 1000);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "closed"]]);
});

test.each([false, true])("a replacement that drops gets its own full grace (redial %s)", async (redial) => {
  const { attach, close, rpcStubs, unsets } = directory();
  const key = "itx.computer0123456789abcdef";
  close(await attach(key), 1006);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  close(await attach(key, redial), 1006);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  expect(unsets).toEqual([]);
  expect(rpcStubs.listRpcStubKeys()).toEqual([key]);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([[key, "lost"]]);
  expect(rpcStubs.listRpcStubKeys()).toEqual([]);
});

test("an already-closing pager cannot end a replacement during its grace", async () => {
  const { attach, close, unsets } = directory();
  const key = "itx.computer0123456789abcdef";
  const first = await attach(key);
  first.close();
  close(await attach(key), 1006);
  close(first, 1000);
  expect(unsets).toEqual([]);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "lost"]]);
});

test("only fresh gadget upgrades wait for their platform registration", async () => {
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

test("a protected name redials within grace with its private pager and keeps its public receipt", async () => {
  const { bind, close, pagers, plain, registrations, rpcStubs, unsets } = directory();
  const key = "itx.example";
  const first = plain(key, "owner");
  expect(first.status).toBe(101);
  const { pager, registration } = registrations.get(key)!;
  expect(first.headers.get(RPC_STUB_REGISTRATION_HEADER)).toBe(registration);
  expect(registration).not.toBe(pager);
  using lease = bind(key, registration);
  close(pagers[0]!, 1006);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  expect(() => bind(key, registration)).toThrow("Registration unavailable");
  expect(plain(key, "owner", registration).status).toBe(409);
  expect(plain(key, "other", pager).status).toBe(409);
  const recovered = plain(key, "owner", pager);
  expect(recovered.status).toBe(101);
  expect(recovered.headers.get(RPC_STUB_REGISTRATION_HEADER)).toBe(registration);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([]);
  rpcStubs.lendRpcStub({ rpcStubKey: key, registration: pager, stub: { invoke: () => "recovered" } as never });
  expect(await lease.target.invoke([["read"]])).toBe("recovered");
});

test("a protected pager cannot recover a stored registration with no public receipt", () => {
  const { plain, grants, registrations } = directory();
  const key = "itx.example";
  const pager = crypto.randomUUID();
  grants.set(key, "owner");
  registrations.set(key, { pager, grant: "owner", registration: "" });
  expect(plain(key, "owner", pager).status).toBe(409);
});

test("an invalid recovery cannot extend a protected name's grace", async () => {
  const { bind, close, pagers, plain, registrations, removed, unsets } = directory();
  const key = "itx.example";
  plain(key, "owner");
  const { pager, registration } = registrations.get(key)!;
  using lease = bind(key);
  close(pagers[0]!, 1006);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  expect(plain(key, "owner", registration).status).toBe(409);
  expect(unsets).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([[key, "lost"]]);
  await lease.ended();
  // Automatic expiry removed the rule too.
  removed.add(key);
  const stale = plain(key, "owner", pager);
  expect(stale.status).toBe(409);
  expect(stale.headers.get(RPC_STUB_END_HEADER)).toBe("lost");
});

test.each(["live", "dropped"])("removing a %s protected name revokes its binding and pager", async state => {
  const { bind, close, pagers, plain, registrations, removed, rpcStubs, unsets } = directory();
  const key = "itx.example";
  plain(key, "owner");
  const { pager } = registrations.get(key)!;
  using lease = bind(key);
  if (state === "dropped") close(pagers[0]!, 1006);
  removed.add(key);
  rpcStubs.endUnboundRegistration(key);
  expect(registrations.has(key)).toBe(false);
  expect(pagers[0]!.readyState).toBe(WebSocket.CLOSED);
  await lease.ended();
  removed.delete(key);
  const stale = plain(key, "owner", pager);
  expect(stale.status).toBe(409);
  expect(stale.headers.get(RPC_STUB_END_HEADER)).toBe("revoked");
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "revoked"]]);
});

test.each(["plain", "custom"])("removing a %s rule on wake revokes the stored registration without a socket", kind => {
  const { grants, registrations, removed, rpcStubs, unsets, upgrade } = directory();
  const key = "itx.example";
  const owner = { grant: "owner", ...(kind === "custom" && { kind }) };
  const pager = crypto.randomUUID();
  // A fresh directory after eviction has only durable registrations. There was no close event.
  registrations.set(key, { grant: owner.grant, gadget: owner.kind, pager, registration: crypto.randomUUID() });
  grants.set(key, owner.grant);
  removed.add(key);
  rpcStubs.endUnboundRegistration(key);
  expect(registrations.has(key)).toBe(false);
  expect(unsets).toEqual([[key, "revoked"]]);
  removed.delete(key);
  expect(upgrade(key, true, pager, owner)).toHaveProperty("status", 409);
});

test("a protected name and a gadget replace one another without reusing registrations", async () => {
  const { bind, plain, registrations, upgrade } = directory();
  const key = "itx.example";
  const owner = { grant: "same", kind: "custom" };
  plain(key, owner.grant);
  const first = registrations.get(key)!;
  using original = bind(key);
  const result = upgrade(key, false, undefined, owner);
  if (!("afterConnect" in result)) throw Error("missing gadget registration wait");
  expect(await result.afterConnect()).toHaveProperty("status", 101);
  await original.ended();
  const gadget = registrations.get(key)!;
  using middle = bind(key);
  const stale = plain(key, owner.grant, first.pager);
  expect(stale.status).toBe(409);
  expect(stale.headers.get(RPC_STUB_END_HEADER)).toBe("replaced");
  expect(plain(key, owner.grant).status).toBe(101);
  await middle.ended();
  expect(upgrade(key, true, gadget.pager, owner)).toHaveProperty("status", 409);
  expect(() => bind(key, first.registration)).toThrow("Registration unavailable");
  expect(() => bind(key, gadget.registration)).toThrow("Registration unavailable");
  bind(key)[Symbol.dispose]();
});

test("a new grant cannot call the previous grant's cached target during synchronous rule replacement", async () => {
  const { bind, pagers, plain, registrations, rpcStubs, unsets } = directory();
  const key = "itx.example";
  plain(key, "first");
  const old = registrations.get(key)!;
  const dispose = vi.fn();
  const invoke = vi.fn(async () => "first");
  rpcStubs.lendRpcStub({
    rpcStubKey: key, registration: old.pager, stub: { invoke, [Symbol.dispose]: dispose } as never,
  });
  using previous = bind(key);
  expect(await previous.target.invoke([["read"]])).toBe("first");
  const close = vi.spyOn(pagers[0]!, "close");
  expect(plain(key, "second").status).toBe(101);
  expect(close).toHaveBeenCalledWith(1000, "replaced");
  expect(unsets).toEqual([[key, "replaced"]]);
  expect(dispose).toHaveBeenCalledOnce();
  const page = vi.spyOn(pagers.at(-1)!, "send");
  using next = bind(key);
  // Make the call before the new lender answers its page. Lending first would mask a stale cache.
  const pending = next.target.invoke([["read"]]);
  expect(page).toHaveBeenCalledWith(JSON.stringify({ type: "page" }));
  rpcStubs.lendRpcStub({ rpcStubKey: key, registration: old.pager, stub: { invoke } as never });
  rpcStubs.lendRpcStub({
    rpcStubKey: key, registration: registrations.get(key)!.pager, stub: { invoke: async () => "second" } as never,
  });
  expect(await pending).toBe("second");
  expect(invoke).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  await previous.ended();
});

test.each(["grace", "expired", "new", "new dropped", "new expired", "new recalled", "revoked", "released", "concurrent"])(
  "same-session provide after %s only renews the exact lost registration",
  async scenario => {
    const { rpcStubs, registrations, pagers, removed } = directory();
    const key = "itx.clients.boardABCD";
    const caller = { principal: { actor: "owner" }, grant: "same" };
    let loseRedial = false;
    const namespace = {
      getByName: () => ({
        async fetch(url: string, init: RequestInit) {
          if (loseRedial) return Response.json({}, { status: 409 });
          const reply = rpcStubs.acceptRpcStubPagerWebSocket(new Request(url, init))!;
          return "afterConnect" in reply ? reply.afterConnect() : reply;
        },
      }),
    } as unknown as IterateContextNamespace;
    const session = () => new IterateContextRpcTarget(
      namespace, DurableObjectNameCodec.address("/"), new SessionTeardown(), () => {}, caller,
    );
    const old = session();
    const options = { onlyFromItself: true, ...(scenario !== "new dropped" && { gadget: "esp" }) } as const;
    const provider = { dup() { return this; } };
    const lend = (root: IterateContextRpcTarget) => root.provide(key, provider, options);
    const first = await lend(old);
    if (scenario !== "released") {
      loseRedial = true;
      pagers[0]!.close(4000, "transport failed");
      await expect(first.lendEnded()).resolves.toBe("lost");
      loseRedial = false;
    }
    if (scenario !== "new") first[Symbol.dispose]();
    if (scenario.startsWith("new") || scenario === "released") {
      const replacement = await lend(session());
      if (scenario === "new recalled") {
        replacement[Symbol.dispose]();
        removed.add(key);
      }
    }
    if (scenario === "new dropped" || scenario === "new expired") pagers.at(-1)!.close(1006);
    if (scenario.endsWith("expired")) {
      vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
      removed.add(key);
    }
    if (scenario === "revoked") {
      removed.add(key);
      rpcStubs.endUnboundRegistration(key);
    }
    const before = registrations.get(key);
    if (scenario === "concurrent") {
      const [next, duplicate] = await Promise.allSettled([lend(old), lend(old)]);
      expect(next.status).toBe("fulfilled");
      expect(duplicate).toMatchObject({ status: "rejected", reason: { code: "FORBIDDEN" } });
      expect(pagers).toHaveLength(2);
    } else if (scenario.startsWith("new") || scenario === "revoked") {
      await expect(lend(old)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(lend(old)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(registrations.get(key)).toBe(before);
      if (scenario === "new") expect(pagers[1]!.readyState).toBe(WebSocket.OPEN);
    } else {
      using next = await lend(old);
      expect(next.registration).toBeTruthy();
      expect(next.registration).not.toBe(first.registration);
      expect(next.registration).not.toBe(before?.registration);
    }
  },
);

function gadgetSessions() {
  const state = directory();
  const { rpcStubs, grants } = state;
  const key = "itx.clients.boardABCD";
  const path = "/gadgets/live/clients.boardABCD";
  const caller = { principal: { actor: "owner" }, grant: "same" };
  grants.set(key, caller.grant);
  const seen: Caller[] = [];
  async function accept(request: Request) {
    const reply = rpcStubs.acceptRpcStubPagerWebSocket(request)!;
    return "afterConnect" in reply ? reply.afterConnect() : reply;
  }
  const fetchPager = vi.fn(accept);
  const namespace = {
    getByName: () => ({
      fetch: (url: string, init: RequestInit) => fetchPager(new Request(url, init)),
      async invokeSafe(steps: unknown[], _args: unknown, who: Caller) {
        if (steps.length === 3)
          return { ok: true, data: itxHandleReferenceOf(["itx", "facets", ["get", "gadget"]]) };
        seen.push(who);
        return { ok: true, data: null };
      },
    }),
  } as unknown as IterateContextNamespace;
  const session = () => new IterateContextRpcTarget(
    namespace, DurableObjectNameCodec.address("/"), new SessionTeardown(), () => {}, caller,
  );
  const old = session(), fresh = session();
  const provider = { dup() { return this; } };
  const options = { gadget: "esp", onlyFromItself: true, registration: "fake" } as const;
  const lend = (root: IterateContextRpcTarget) => root.provide(key, provider, options);
  const claim = async (root: IterateContextRpcTarget, context = path) => {
    const facet = await root.cd(context).invoke(["itx", "facets", ["get", "gadget"]]) as {
      attachPaired(input: unknown): Promise<void>;
    };
    await facet.attachPaired({ registration: "fake" });
    return askerOf(seen.at(-1)!, context + "#gadget.attachPaired", context);
  };
  return { state, key, path, caller, seen, old, fresh, provider, lend, claim, accept, fetchPager };
}

test("an in-flight renewal cannot displace a newer session on the same grant", async () => {
  const { state, key, old, fresh, lend, claim, accept, fetchPager } = gadgetSessions();
  const { pagers, attaches, registrations } = state;
  const first = await lend(old);
  expect((await claim(old))?.registration).toBe(first.registration);
  fetchPager.mockResolvedValueOnce(Response.json({}, { status: 409 }));
  pagers[0]!.close(4000, "transport failed");
  await expect(first.lendEnded()).resolves.toBe("lost");
  first[Symbol.dispose]();

  // Hold the already constructed renewal request. The next session can attach first.
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  fetchPager.mockImplementationOnce(async request => {
    waiting.resolve();
    await resume.promise;
    return accept(request);
  });
  const delayed = lend(old);
  await waiting.promise;
  using replacement = await lend(fresh);
  const current = registrations.get(key)!;
  expect(replacement.registration).toBeTruthy();
  expect(replacement.registration).not.toBe(first.registration);
  expect(current.registration).toBe(replacement.registration);

  resume.resolve();
  await expect(delayed).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(lend(old)).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(registrations.get(key)).toBe(current);
  expect(attaches).toEqual([`provide ${key}`, `provide ${key}`]);
  expect(pagers).toHaveLength(2);
  expect(pagers[1]!.readyState).toBe(WebSocket.OPEN);
  expect((await claim(old))?.registration).toBeUndefined();
  expect((await claim(fresh))?.registration).toBe(replacement.registration);
});

test("only the lending session stamps the public registration of the exact gadget facet", async () => {
  const { state, key, path, caller, seen, old, fresh, provider, lend, claim } = gadgetSessions();
  const { rpcStubs, registrations } = state;
  // A plain named object can be bound exactly, without stamping scoped gadget calls.
  {
    using ordinary = await old.provide(key, provider, { onlyFromItself: true });
    expect(ordinary.registration).toBeTruthy();
    using binding = rpcStubs.bind(key, ordinary.registration!, caller, { pinCallStarted() {}, pinCallEnded() {} });
    expect((await claim(old))?.registration).toBeUndefined();
  }
  expect((await claim(old))?.registration).toBeUndefined();
  const a = await lend(old);
  const first = registrations.get(key)!;
  expect(a.registration).toBe(first.registration);
  const delayed = await claim(old);
  expect(delayed?.registration).toBe(first.registration);
  expect(JSON.stringify(delayed)).not.toContain(first.pager);
  expect(askerOf(seen.at(-1)!, "other", path + "/nested")?.registration).toBeUndefined();
  expect(askerOf(seen.at(-1)!, "worker")?.registration).toBeUndefined();
  expect((await claim(old, path + "/nested"))?.registration).toBeUndefined();
  expect((await claim(fresh))?.registration).toBeUndefined();
  expect(askerOf({ principal: null, onBehalfOf: delayed }, "forwarded", path)?.registration).toBeUndefined();
  const b = await lend(fresh);
  const second = registrations.get(key)!;
  expect(b.registration).toBe(second.registration);
  expect(a.registration).toBe(first.registration);
  expect(delayed?.registration).not.toBe(second.registration);
  expect((await claim(old))?.registration).toBeUndefined();
  a[Symbol.dispose]();
  expect((await claim(fresh))?.registration).toBe(second.registration);
  const c = await lend(fresh);
  b[Symbol.dispose]();
  expect((await claim(fresh))?.registration).toBe(registrations.get(key)!.registration);
  c[Symbol.dispose]();
  expect((await claim(fresh))?.registration).toBeUndefined();
});

test("failed registration retires only the socket that still holds the name", async () => {
  const { upgrade, rpcStubs, unsets } = directory(Promise.resolve(false));
  const key = "itx.computer0123456789abcdef";
  const old = upgrade(key);
  const current = upgrade(key);
  if (!("afterConnect" in old) || !("afterConnect" in current)) throw Error("expected gadget");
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
        undefined, undefined, undefined, "custom",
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
    rpcStubs.lendRpcStub({ rpcStubKey: key, registration: first.pager, stub: { dup } as never });
    expect(dup).not.toHaveBeenCalled();
    expect(await rpcStubs.invokeRpcStub(key, [["health"]], { principal: null })).toBe("new");
    fresh.disposeAll();
  },
);

test("stale recovery neither cancels a replacement's grace nor revives an ended gadget", async () => {
  const { attach, close, upgrade, registrations, attaches, unsets } = directory();
  const key = "itx.computer0123456789abcdef";
  close(await attach(key), 1006);
  const first = registrations.get(key)!;
  close(await attach(key, true), 1006);
  expect(registrations.get(key)).toBe(first);
  close(await attach(key), 1006);
  const second = registrations.get(key)!;
  expect(upgrade(key, true, first.pager)).toHaveProperty("status", 409);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "lost"]]);
  expect(upgrade(key, true, second.pager)).toHaveProperty("status", 409);
  expect(attaches).toEqual([`provide ${key}`, `redial ${key}`, `provide ${key}`]);
});

test("a binding survives redial but never pages a replacement for an outstanding call", async () => {
  const { bind, attach, close, registrations, upgrade, rpcStubs, pins } = directory();
  const key = "itx.example";
  const socket = await attach(key);
  const first = registrations.get(key)!;
  expect(upgrade(key, true, first.registration)).toHaveProperty("status", 409);
  expect(() => bind(key, first.pager)).toThrow("Registration unavailable");
  using lease = bind(key);
  const ended = vi.fn();
  void lease.ended().then(ended);
  close(socket, 1006);
  await attach(key, true);
  await Promise.resolve();
  expect(ended).not.toHaveBeenCalled();
  const waiting = lease.target.invoke([["retain"]]);
  await attach(key);
  await lease.ended();
  await expect(waiting).rejects.toThrow("Registration ended");
  const invoke = vi.fn(async () => "new");
  rpcStubs.lendRpcStub({ rpcStubKey: key, registration: registrations.get(key)!.pager, stub: { invoke } as never });
  await expect(lease.target.invoke([["retain"]])).rejects.toThrow("Registration ended");
  expect(invoke).not.toHaveBeenCalled();
  expect(() => bind(key, first.registration)).toThrow("Registration unavailable");
  using next = bind(key);
  expect(await next.target.invoke([["health"]])).toBe("new");
  expect(invoke).toHaveBeenCalledOnce();
  expect(pins.pinCallEnded.mock.calls).toHaveLength(pins.pinCallStarted.mock.calls.length);
});

test.each(["close", "replace", "drop", "dispose"])("binding wakes a blocked factory on %s and disposes late replies", async how => {
  const { bind, attach, close, registrations, rpcStubs } = directory();
  const key = "itx.example";
  const socket = await attach(key);
  const factory = Promise.withResolvers<unknown>();
  const invoke = vi.fn(() => factory.promise);
  rpcStubs.lendRpcStub({ rpcStubKey: key, registration: registrations.get(key)!.pager, stub: { invoke } as never });
  using lease = bind(key);
  const pending = lease.target.invoke([[how === "replace" ? "retainScreen" : "retain"]]);
  expect(invoke).toHaveBeenCalledOnce();
  if (how === "close") close(socket, 1000);
  if (how === "replace") await attach(key);
  if (how === "drop") {
    close(socket, 1006);
    vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  }
  if (how === "dispose") await lease.close();
  await lease.ended();
  await expect(pending).rejects.toThrow("Registration ended");
  const disposed = vi.fn();
  const handle = { [Symbol.dispose]: disposed };
  if (how === "replace") factory.resolve({ screen: handle, ordered: true });
  else if (how === "dispose") factory.resolve({ gadget: handle, [Symbol.dispose]: disposed });
  else factory.resolve({ gadget: handle });
  await factory.promise;
  await Promise.resolve();
  expect(disposed).toHaveBeenCalledOnce();
});

test("only committed live registrations bind, revoking only the binding whose rule changed", async () => {
  const { bind, grants, upgrade, pagers, close, registrations, rpcStubs } = directory();
  const key = "itx.example";
  const open = upgrade(key);
  expect(() => bind(key)).toThrow("Registration unavailable");
  if (!("afterConnect" in open)) throw Error("missing registration wait");
  expect(await open.afterConnect()).toHaveProperty("status", 101);
  const registration = registrations.get(key)!.registration;
  using lease = bind(key);
  const ended = vi.fn();
  void lease.ended().then(ended);
  const waiting = lease.target.invoke([["retain"]]);
  grants.set("itx.other", "elsewhere");
  rpcStubs.endUnboundRegistration("itx.other");
  await Promise.resolve();
  expect(ended).not.toHaveBeenCalled();
  bind(key, registration)[Symbol.dispose]();
  close(pagers[0]!, 1006);
  await expect(waiting).rejects.toThrow();
  expect(() => bind(key, registration)).toThrow("Registration unavailable");
  expect(upgrade(key, true)).toHaveProperty("status", 101);
  bind(key, registration)[Symbol.dispose]();
  const pending = lease.target.invoke([["retain"]]);
  grants.set(key, "another");
  rpcStubs.endUnboundRegistration(key);
  await lease.ended();
  await expect(pending).rejects.toThrow("Registration ended");
  expect(registrations.has(key)).toBe(false);
  expect(() => bind(key, registration)).toThrow("Registration unavailable");
  expect(upgrade(key, true)).toHaveProperty("status", 409);
  expect(upgrade("itx.other", false, undefined, { kind: "bad actor" })).toHaveProperty("status", 400);
});

test("a binding crosses an RPC call as a live target, and close ends only its own calls", async () => {
  const { bind, attach, registrations, rpcStubs } = directory();
  const key = "itx.example";
  await attach(key);
  const invoke = vi.fn(async () => "this registration");
  rpcStubs.lendRpcStub({ rpcStubKey: key, registration: registrations.get(key)!.pager, stub: { invoke } as never });
  using first = new RpcStub(bind(key));
  using other = bind(key);
  const host = first.target as unknown as { health(): Promise<string> };
  expect(await host.health()).toBe("this registration");
  const done = first.ended();
  await first.close();
  await done;
  await expect(Promise.resolve(host.health())).rejects.toThrow("Registration ended");
  expect(await other.target.invoke([["health"]])).toBe("this registration");
  expect(invoke).toHaveBeenCalledTimes(2);
});

test("a retained target streams without re-entering the directory or pinning each call", async () => {
  const { bind, attach, registrations, rpcStubs, pins } = directory();
  const key = "itx.example";
  await attach(key);
  const disposed = vi.fn();
  class Stream extends RpcTarget {
    read(index: number) { return index; }
    [Symbol.dispose]() { disposed(); }
  }
  const invoke = vi.fn(async () => ({ gadget: new Stream() }));
  rpcStubs.lendRpcStub({ rpcStubKey: key, registration: registrations.get(key)!.pager, stub: { invoke } as never });
  using lease = new RpcStub(bind(key));
  const host = lease.target as unknown as { retain(): Promise<{ gadget: RpcStub<Stream> }> };
  const { gadget } = await host.retain();
  for (let i = 0; i < 64; ++i) expect(await gadget.read(i)).toBe(i);
  expect(invoke).toHaveBeenCalledOnce();
  expect(pins.pinCallStarted).toHaveBeenCalledExactlyOnceWith("rpc-stub");
  expect(pins.pinCallEnded).toHaveBeenCalledOnce();
  const done = lease.ended();
  gadget[Symbol.dispose]();
  await lease.close();
  await done;
  expect(disposed).toHaveBeenCalledOnce();
});


test.each(["live", "dropped"])("a revoked %s gadget cannot revive when the same rule returns", async state => {
  const { bind, grants, upgrade, close, pagers, registrations, unsets, rpcStubs } = directory();
  const key = "itx.example";
  const result = upgrade(key);
  if (!("afterConnect" in result)) throw Error("missing registration wait");
  await result.afterConnect();
  const { pager, registration } = registrations.get(key)!;
  const socket = pagers[0]!;
  const shutdown = vi.spyOn(socket, "close");
  if (state === "dropped") close(socket, 1006);
  grants.set(key, "other");
  rpcStubs.endUnboundRegistration(key);
  if (state === "live") expect(shutdown).toHaveBeenCalledWith(1000, "revoked");
  grants.delete(key);
  expect(registrations.has(key)).toBe(false);
  expect(upgrade(key, true, pager)).toHaveProperty("status", 409);
  expect(() => bind(key, registration)).toThrow("Registration unavailable");
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  expect(unsets).toEqual([[key, "revoked"]]);
});

test.each(["revoked", "replaced", "closed", "recalled", "disconnected", "lost"])(
  "the relay reports %s once and releases its owned stub even if the socket closes late",
  async reason => {
    const { rpcStubs, grants, pagers, attach, unsets } = directory();
    const key = "itx.example";
    let dials = 0;
    const server = {
      async fetch(url: string, init: RequestInit) {
        if (dials++) return Response.json({}, { status: 409 });
        const result = rpcStubs.acceptRpcStubPagerWebSocket(new Request(url, init))!;
        return "afterConnect" in result ? result.afterConnect() : result;
      },
    };
    const dispose = vi.fn();
    const handle = await lendRpcStubOverPager(
      () => server as never, { dup() { return this; }, [Symbol.dispose]: dispose }, key, [], () => {}, { principal: null },
      undefined, undefined, undefined, "custom",
    );
    const pager = pagers[0]!;
    if (reason === "revoked") {
      grants.set(key, "other");
      rpcStubs.endUnboundRegistration(key);
    } else if (reason === "replaced") await attach(key);
    else if (reason === "recalled") handle.dispose();
    else if (reason === "disconnected") handle.drop();
    else if (reason === "lost") pager.close(4000, "transport failed");
    else pager.close(1000, "arbitrary words");
    await expect(handle.lendEnded).resolves.toBe(reason);
    expect(handle.registration).toBeUndefined();
    handle.dispose();
    await expect(handle.lendEnded).resolves.toBe(reason);
    expect(dispose).toHaveBeenCalledOnce();
    expect(dials).toBe(reason === "lost" ? 2 : 1);
    if (reason === "lost" || reason === "disconnected") expect(unsets).toEqual([]);
    vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
    // A fresh pager on the same grant keeps the app online.
    expect(unsets).toEqual(reason === "replaced" ? [] : [[key, reason]]);
  },
);

test("retired pager requests cannot register or recover a gadget", async () => {
  const { rpcStubs, registrations, attaches, pagers, upgrade } = directory();
  const key = "itx.example";
  const pager = crypto.randomUUID();
  const dial = (fields: object) => rpcStubs.acceptRpcStubPagerWebSocket(
    new Request("https://context.test", {
      headers: { [RPC_STUB_PAGER_WEBSOCKET_HEADER]: encodeURIComponent(JSON.stringify({
        rpcStubKey: key, registration: pager, appendEvents: [], redial: true, ...fields,
      })) },
    }),
  );
  expect(dial({ renewFrom: pager })).toHaveProperty("status", 400);
  expect(dial({ redial: false, renewFrom: "" })).toHaveProperty("status", 400);
  expect(dial({ device: true })).toHaveProperty("status", 400);
  expect(dial({ device: true, redial: false })).toHaveProperty("status", 400);
  expect(dial({ kind: "custom" })).toHaveProperty("status", 409);
  expect(attaches).toEqual([]);
  expect(pagers).toEqual([]);
  const fresh = upgrade(key);
  if (!("afterConnect" in fresh)) throw Error("missing registration wait");
  expect((await fresh.afterConnect()).status).toBe(101);
  const current = registrations.get(key)!;
  expect(current.pager).not.toBe(pager);
  expect(dial({ registration: current.pager })).toHaveProperty("status", 409);
  expect(dial({ kind: "custom" })).toHaveProperty("status", 409);
  expect(dial({ registration: current.pager, kind: "ios" })).toHaveProperty("status", 409);
  expect(dial({ registration: current.pager, kind: "custom", lenderStamp: {
    principal: null, grant: "other",
  } })).toHaveProperty("status", 409);
  expect(attaches).toEqual([`provide ${key}`]);
  expect(pagers).toHaveLength(1);
  expect(pagers[0]!.readyState).toBe(WebSocket.OPEN);
});

test("a registered relay requires a public receipt before exposing the object", async () => {
  const close = vi.fn();
  const server = {
    fetch: async () => ({
      status: 101, headers: new Headers(),
      webSocket: { accept() {}, close },
    }),
  };
  const dispose = vi.fn();
  await expect(lendRpcStubOverPager(
    () => server as never, { dup() { return this; }, [Symbol.dispose]: dispose },
    "itx.example", [], () => {}, { principal: null }, undefined, undefined, undefined, "custom",
  )).rejects.toThrow("invalid registration receipt");
  expect(close).toHaveBeenCalledWith(1000, "invalid registration receipt");
  expect(dispose).toHaveBeenCalledOnce();
});

const feedKey = "subscription:feed";
const feedConfigured = {
  type: "events.iterate.com/itx/subscription-configured",
  ephemeral: true,
  payload: { name: "feed", target: ["itx", "builtins", "rpcStubs", ["get", feedKey]] },
};

test("subscription pagers without inline events require a live row", async () => {
  const { rpcStubs, attach, upgrade, close, pagers, presence, removed } = directory();
  const key = feedKey;
  removed.add(key);
  for (const redial of [false, true]) {
    const reply = upgrade(key, redial);
    expect(reply).toHaveProperty("status", 409);
    expect("headers" in reply && reply.headers.get(RPC_STUB_END_HEADER)).toBeNull();
  }
  expect(pagers).toEqual([]);
  expect(presence).toEqual([]);
  expect(upgrade(key, false, undefined, { appendEvents: [feedConfigured] })).toHaveProperty("status", 101);
  expect(rpcStubs.liveSubscriptions().map(s => s.name)).toEqual(["feed"]);
  close(pagers.at(-1)!, 1006);
  await attach(key, true);
  expect(rpcStubs.liveSubscriptions().map(s => s.name)).toEqual(["feed"]);
});

test("inline subscription redial fails closed when a durable subscription owns the name", () => {
  const durable: Parameters<typeof appendAtAttach>[0]["rows"]["subscriptions"] = {};
  const { rpcStubs, upgrade, pagers, presence, unsets, removed } = directory(undefined, (events, redial) =>
    appendAtAttach({
      events, redial,
      rows: { itxExpressionRewriteRules: {}, subscriptions: durable, fetchRoutes: {} },
      liveSubscriptions: new Map(),
      record: { read: () => undefined, end: () => {} },
      append: () => void removed.delete(feedKey),
    }),
  );
  const first = crypto.randomUUID();
  expect(upgrade(feedKey, false, first, { appendEvents: [feedConfigured] })).toHaveProperty("status", 101);
  const original = pagers[0]!;
  const dispose = vi.fn();
  rpcStubs.lendRpcStub({ rpcStubKey: feedKey, registration: first, stub: { invoke: vi.fn(), [Symbol.dispose]: dispose } as never });
  durable.feed = { target: ["itx", "durable"], configuredAtOffset: 5 };
  removed.add(feedKey);
  const reply = upgrade(feedKey, true, first, { appendEvents: [feedConfigured] });
  expect(reply).toHaveProperty("status", 409);
  expect("headers" in reply && reply.headers.get(RPC_STUB_END_HEADER)).toBeNull();
  rpcStubs.rpcStubPagerClosed(pagers[1]!, 1006);
  expect(pagers.filter(ws => ws.readyState === WebSocket.OPEN)).toEqual([original]);
  expect([rpcStubs.hasBorrowedRpcStubs(), dispose.mock.calls.length]).toEqual([true, 0]);
  expect([presence, unsets, durable.feed.target]).toEqual([[`attached ${feedKey}`], [], ["itx", "durable"]]);
});

test.each(["inline", "pre-appended"])("a subscription pager whose live row cannot be stored is refused, first or replacing (%s)", path => {
  const { rpcStubs, upgrade, pagers, presence, unsets, faults, rejected } = directory();
  const appendEvents = path === "inline" ? [feedConfigured] : [];
  const open = () => pagers.filter(ws => ws.readyState === WebSocket.OPEN);
  const refuse = () => {
    const before = pagers.length;
    faults.liveSubscription = true;
    expect(upgrade(feedKey, false, undefined, { appendEvents })).toHaveProperty("status", 409);
    faults.liveSubscription = false;
    // The refused socket's close event may still arrive: it never had a presence to end.
    for (const ws of pagers.slice(before)) rpcStubs.rpcStubPagerClosed(ws, 1006);
    vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS);
  };
  refuse();
  expect([open(), presence, rpcStubs.listRpcStubKeys(), rpcStubs.liveSubscriptions()]).toEqual([[], [], [], []]);
  expect(rejected).toEqual([["feed", undefined]]);
  const first = crypto.randomUUID();
  expect(upgrade(feedKey, false, first, { appendEvents })).toHaveProperty("status", 101);
  const original = pagers.at(-1)!;
  const dispose = vi.fn();
  rpcStubs.lendRpcStub({ rpcStubKey: feedKey, registration: first, stub: { invoke: vi.fn(), [Symbol.dispose]: dispose } as never });
  refuse();
  expect(open().map(ws => ws === original)).toEqual([true]);
  expect(rejected).toEqual([["feed", undefined], ["feed", "feed"]]);
  expect(original.deserializeAttachment()).toMatchObject({ rpcStubKey: feedKey, registration: first, liveSubscription: { name: "feed" } });
  expect(rpcStubs.hasBorrowedRpcStubs()).toBe(true);
  expect(dispose).not.toHaveBeenCalled();
  expect(presence).toEqual([`attached ${feedKey}`]);
  // The next lend that can store its row replaces the original and retires its stub.
  expect(upgrade(feedKey, false, undefined, { appendEvents })).toHaveProperty("status", 101);
  expect(open().map(ws => ws === pagers.at(-1) && ws !== original)).toEqual([true]);
  expect(dispose).toHaveBeenCalledOnce();
  expect(rpcStubs.liveSubscriptions().map(s => s.name)).toEqual(["feed"]);
  expect([presence, unsets]).toEqual([[`attached ${feedKey}`], []]);
});

test("endSubscriptionPagersNotNamed resolves named keys lazily once per relevant sweep", async () => {
  const { rpcStubs, attach, close } = directory();
  const named = vi.fn(() => new Set<string>());

  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual([]);
  const toolPager = await attach("itx.tool");
  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual([]);
  close(toolPager, 1006);
  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual([]);
  expect(named).toHaveBeenCalledTimes(0);

  await attach("subscription:a");
  await attach("subscription:b");
  close(await attach("subscription:c"), 1006);
  named.mockImplementationOnce(() => new Set(["subscription:a"]));
  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual(["subscription:b"]);
  expect(named).toHaveBeenCalledTimes(1);

  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual(["subscription:a"]);
  expect(named).toHaveBeenCalledTimes(2);
  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual([]);
  expect(named).toHaveBeenCalledTimes(2);

  close(await attach(feedKey), 1006);
  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual([]);
  expect(named).toHaveBeenCalledTimes(3);
  expect(rpcStubs.endSubscriptionPagersNotNamed(named)).toEqual([]);
  expect(named).toHaveBeenCalledTimes(3);
});

test.each(["closed", "lost", "removed"])("a replacement refused in a %s pager's grace restores only a row still held, at the original deadline", state => {
  const { rpcStubs, upgrade, close, pagers, unsets, faults, rejected, removed } = directory();
  if (state === "lost") rpcStubs.rpcStubPagerLost(feedKey);
  else {
    expect(upgrade(feedKey)).toHaveProperty("status", 101);
    close(pagers[0]!, 1006);
  }
  if (state === "removed") {
    removed.add(feedKey);
    expect(rpcStubs.endSubscriptionPagersNotNamed(() => new Set())).toEqual([]);
  }
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  faults.liveSubscription = true;
  expect(upgrade(feedKey, false, undefined, { appendEvents: [feedConfigured] })).toHaveProperty("status", 409);
  faults.liveSubscription = false;
  expect(rejected).toEqual([["feed", state === "removed" ? undefined : "feed"]]);
  expect([unsets, rpcStubs.listRpcStubKeys()]).toEqual([[], [feedKey]]);
  vi.advanceTimersByTime(1);
  expect(unsets).toEqual([[feedKey, "lost"]]);
});

test("a fresh attach refuses another lender's name by key, and a redial restores only the rows that are missing", () => {
  const stub = (key: string) => ["itx", "builtins", "rpcStubs", ["get", key]];
  const rule = (match: string) => ({ type: "events.iterate.com/itx/rewrite-rule-configured", payload: { match, target: stub(match), lentBy: "grant-a" } });
  const feed = (name: string) => ({ type: "events.iterate.com/itx/subscription-configured", ephemeral: true as const, payload: { name, target: stub(`subscription:${name}`) } });
  const append = vi.fn();
  const input: Parameters<typeof appendAtAttach>[0] = {
    events: [rule("itx.printer"), rule("itx.scanner"), feed("durable"), feed("live"), feed("fresh")],
    redial: false,
    onlyFrom: "grant-b",
    rows: {
      itxExpressionRewriteRules: new Proxy(
        { "itx.printer": { match: ["itx", "printer"], target: ["itx", "builtins", "rpcStubs", ["get", "itx.printer"]], lentBy: "grant-a" } },
        { ownKeys: () => { throw new Error("walked the rule table"); } },
      ),
      subscriptions: { durable: { target: ["itx", "feeds"], configuredAtOffset: 3 } },
      fetchRoutes: {},
    },
    liveSubscriptions: new Map([["live", { target: ["itx", "feeds"], configuredAtOffset: 4 }]]),
    record: { read: () => ({ rules: ["itx.scanner"], subscriptions: [], fetchRoutes: [] }), end: vi.fn() },
    append,
  };
  expect(() => appendAtAttach(input)).toThrow(expect.objectContaining({ code: "FORBIDDEN" }));
  appendAtAttach({ ...input, redial: true });
  expect(append.mock.calls).toEqual([[[rule("itx.scanner"), feed("fresh")]]]);
});

test("an idle pager sends nothing and still answers pages", async () => {
  const { rpcStubs, pagers } = directory();
  const key = "subscription:idle";
  const sent = vi.fn();
  const tasks: Promise<unknown>[] = [];
  const server = {
    lendRpcStub: rpcStubs.lendRpcStub.bind(rpcStubs),
    fetch: vi.fn(async (url: string, init: RequestInit) => {
      const result = rpcStubs.acceptRpcStubPagerWebSocket(new Request(url, init))!;
      const reply = "afterConnect" in result ? await result.afterConnect() : result;
      if (reply.webSocket) reply.webSocket.send = sent;
      return reply;
    }),
  };
  const handle = await lendRpcStubOverPager(
    () => server as never,
    { dup() { return this; }, ping: () => "pong" },
    key, [], (task) => tasks.push(task), { principal: null },
  );
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.fetch).toHaveBeenCalledOnce();
    expect(pagers).toHaveLength(1);
    expect(sent).not.toHaveBeenCalled();
    expect(await rpcStubs.invokeRpcStub(key, [["ping"]], { principal: null })).toBe("pong");
    expect(server.fetch).toHaveBeenCalledOnce();
  } finally {
    handle.dispose();
    await Promise.all(tasks);
  }
});

test("a slow RPC checks its peer only once and can still complete", async () => {
  const call = Promise.withResolvers<string>();
  const peer = { dup() { return this; }, itxLivenessProbe: vi.fn(async () => true) };
  const result = whileClientAnswers(peer, "slow", () => call.promise);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(peer.itxLivenessProbe).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  call.resolve("complete");
  expect(await result).toBe("complete");
});

test("one unanswered RPC and probe end a silent peer", async () => {
  const stalled = () => new Promise(() => {});
  const peer = { dup() { return this; }, itxLivenessProbe: vi.fn(stalled) };
  const session = { heardAt: () => 0, endSilent: vi.fn() };
  const result = whileClientAnswers(peer, "slow", stalled, session).catch((error) => error);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await result).toMatchObject({ code: "RPC_STUB_OFFLINE" });
  expect(session.endSilent).toHaveBeenCalledWith("slow");
  expect(peer.itxLivenessProbe).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
