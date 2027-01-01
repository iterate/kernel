import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { untilBodyEnds } from "./answer-body.ts";
import { UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS } from "./facet-host.ts";
import { Residency } from "./residency.ts";

function fixture(name: string) {
  const reconcileAlarm = vi.fn();
  const inboundCallsHeldChanged = vi.fn();
  const reset = vi.fn(async () => []);
  const hasBorrowedRpcStubs = vi.fn(() => false);
  const rpcStubs = {
    hasBorrowedRpcStubs,
    onlySubscriptionStubsBorrowed: vi.fn(() => false),
    returnBorrowedRpcStubs: vi.fn(() => { hasBorrowedRpcStubs.mockReturnValue(false); }),
  };
  const residency = new Residency({
    name,
    facetHost: {
      snapshot: () => ({ facetWorkInFlight: 0, liveFacetNames: [] }),
      resetUnclaimedLoadedFacets: reset,
      startFacetsTheLastIncarnationRan: vi.fn(),
      hasPinnedFacet: () => false,
    },
    rpcStubs,
    scriptRunsInFlight: () => 0,
    reconcileAlarm,
    inboundCallsHeldChanged,
  });
  return { residency, rpcStubs, reconcileAlarm, inboundCallsHeldChanged, reset };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test.each(["/", "/agents/test"])("rule reads leave %s free to hibernate", (name) => {
  const { residency, reconcileAlarm, inboundCallsHeldChanged } = fixture(name);
  for (let i = 0; i < 24; i++) {
    residency.snapshotRead();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(28_000);
  }
  expect(residency.holdsResident()).toBe(false);
  expect(residency.busy()).toBe(false);
  expect(residency.deadlines()).toEqual({ unclaimedFacetSweep: null });
  expect(reconcileAlarm).not.toHaveBeenCalled();
  expect(inboundCallsHeldChanged).not.toHaveBeenCalled();
});

test("a root read postpones an existing facet sweep without keeping a timer", async () => {
  const { residency, reset } = fixture("/");
  const window = UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS;
  residency.armUnclaimedFacetSweep();
  vi.advanceTimersByTime(window / 2);
  residency.snapshotRead();
  const next = Date.now() + window;
  vi.advanceTimersByTime(window / 2);
  await residency.alarmPassStarted(Date.now());
  expect(reset).not.toHaveBeenCalled();
  expect(residency.deadlines()).toEqual({ unclaimedFacetSweep: next });
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(window / 2);
  await residency.alarmPassStarted(Date.now());
  expect(reset).toHaveBeenCalledOnce();
  expect(residency.deadlines()).toEqual({ unclaimedFacetSweep: null });
});

function withBorrowedStub() {
  const { residency, rpcStubs } = fixture("/");
  residency.pinCallStarted("rpc-stub");
  rpcStubs.hasBorrowedRpcStubs.mockReturnValue(true);
  residency.pinCallEnded();
  return { residency, ...rpcStubs };
}

test("a burst of subscription deliveries shares a short loan, then leaves no timer", () => {
  const { residency, rpcStubs } = fixture("/room");
  rpcStubs.hasBorrowedRpcStubs.mockReturnValue(true);
  rpcStubs.onlySubscriptionStubsBorrowed.mockReturnValue(true);
  for (let i = 0; i < 5; i++) {
    residency.pinCallStarted("rpc-stub");
    residency.pinCallEnded();
    vi.advanceTimersByTime(800);
  }
  residency.pinCallStarted();
  residency.pinCallEnded();
  vi.advanceTimersByTime(199);
  expect(rpcStubs.returnBorrowedRpcStubs).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(rpcStubs.returnBorrowedRpcStubs).toHaveBeenCalledOnce();
  expect(residency.busy()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test("a direct call during the subscription grace gets its full loan", () => {
  const { residency, rpcStubs } = fixture("/room");
  rpcStubs.hasBorrowedRpcStubs.mockReturnValue(true);
  rpcStubs.onlySubscriptionStubsBorrowed.mockReturnValue(true);
  residency.checkBorrowedRpcStubs();
  vi.advanceTimersByTime(500);
  residency.pinCallStarted("rpc-stub");
  rpcStubs.onlySubscriptionStubsBorrowed.mockReturnValue(false);
  vi.advanceTimersByTime(1_000);
  residency.pinCallEnded();
  vi.advanceTimersByTime(29_999);
  expect(rpcStubs.returnBorrowedRpcStubs).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(rpcStubs.returnBorrowedRpcStubs).toHaveBeenCalledOnce();
});

test("a subscription timer cannot return a stub during an open response", async () => {
  const { residency, rpcStubs } = fixture("/room");
  rpcStubs.hasBorrowedRpcStubs.mockReturnValue(true);
  rpcStubs.onlySubscriptionStubsBorrowed.mockReturnValue(true);
  residency.checkBorrowedRpcStubs();
  residency.pinCallStarted();
  const response = untilBodyEnds(new Response("body"), () => residency.pinCallEnded()) as Response;
  vi.advanceTimersByTime(5_000);
  expect(rpcStubs.returnBorrowedRpcStubs).not.toHaveBeenCalled();
  expect(await response.text()).toBe("body");
  expect(rpcStubs.returnBorrowedRpcStubs).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

test("unrelated traffic cannot renew a borrowed stub's lease", () => {
  const { residency, returnBorrowedRpcStubs } = withBorrowedStub();
  for (let i = 0; i < 240; i++) {
    residency.pinCallStarted();
    residency.pinCallEnded();
    vi.advanceTimersByTime(250);
    if (i === 118) expect(returnBorrowedRpcStubs).not.toHaveBeenCalled();
    if (i === 119) expect(returnBorrowedRpcStubs).toHaveBeenCalledOnce();
  }
  expect(returnBorrowedRpcStubs).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(residency.busy()).toBe(false);
});

test("expiry during a response waits for the body and the last overlapping call", async () => {
  const { residency, returnBorrowedRpcStubs } = withBorrowedStub();
  vi.advanceTimersByTime(25_000);
  residency.pinCallStarted();
  const response = untilBodyEnds(new Response("body"), () => residency.pinCallEnded()) as Response;
  residency.pinCallStarted();
  vi.advanceTimersByTime(10_000);
  expect(returnBorrowedRpcStubs).not.toHaveBeenCalled();
  residency.pinCallEnded();
  expect(returnBorrowedRpcStubs).not.toHaveBeenCalled();
  expect(await response.text()).toBe("body");
  expect(returnBorrowedRpcStubs).toHaveBeenCalledOnce();
  expect(residency.busy()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test.each([25_000, 35_000])("genuine use after %i ms renews the grace period", (delay) => {
  const { residency, returnBorrowedRpcStubs } = withBorrowedStub();
  residency.pinCallStarted();
  vi.advanceTimersByTime(delay);
  residency.pinCallStarted("rpc-stub");
  residency.pinCallEnded();
  vi.advanceTimersByTime(35_000);
  residency.pinCallEnded();
  vi.advanceTimersByTime(29_999);
  expect(returnBorrowedRpcStubs).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(returnBorrowedRpcStubs).toHaveBeenCalledOnce();
});

test("a late page reply after the caller left is still released", () => {
  const { residency, rpcStubs } = fixture("/");
  rpcStubs.hasBorrowedRpcStubs.mockReturnValue(true);
  residency.checkBorrowedRpcStubs();
  vi.advanceTimersByTime(30_000);
  expect(rpcStubs.returnBorrowedRpcStubs).toHaveBeenCalledOnce();
  expect(residency.busy()).toBe(false);
});

test("a stub returned by the directory leaves no idle timer after the next call", () => {
  const { residency, hasBorrowedRpcStubs, returnBorrowedRpcStubs } = withBorrowedStub();
  residency.pinCallStarted();
  hasBorrowedRpcStubs.mockReturnValue(false);
  residency.pinCallEnded();
  expect(returnBorrowedRpcStubs).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  expect(residency.busy()).toBe(false);
});

test("an unrelated active call does not retain an empty loan timer", () => {
  const { residency, hasBorrowedRpcStubs, returnBorrowedRpcStubs } = withBorrowedStub();
  residency.pinCallStarted();
  hasBorrowedRpcStubs.mockReturnValue(false);
  residency.checkBorrowedRpcStubs();
  expect(vi.getTimerCount()).toBe(0);
  expect(residency.busy()).toBe(true);
  residency.pinCallEnded();
  expect(residency.busy()).toBe(false);
  expect(returnBorrowedRpcStubs).not.toHaveBeenCalled();
});

test("an unread body can still be read later and releases the original RPC then", async () => {
  const dispose = vi.fn(), ended = vi.fn();
  const source = Object.assign(new Response("answer"), { [Symbol.dispose]: dispose });
  const res = untilBodyEnds(source, ended) as Response;
  vi.advanceTimersByTime(61_000);
  expect(ended).toHaveBeenCalledWith("unread");
  expect(dispose).not.toHaveBeenCalled();
  expect(await res.text()).toBe("answer");
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(ended).toHaveBeenCalledTimes(1);
});

test("workerd releasing an unclaimed answer cancels the source and clears its timer", async () => {
  const dispose = vi.fn(), ended = vi.fn(), cancel = vi.fn();
  const stream = new ReadableStream<Uint8Array>({ cancel });
  const res = untilBodyEnds(Object.assign(new Response(stream), { [Symbol.dispose]: dispose }), ended) as Disposable;
  res[Symbol.dispose]();
  res[Symbol.dispose]();
  await vi.advanceTimersByTimeAsync(61_000);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(ended).toHaveBeenCalledExactlyOnceWith("cancelled");
  expect(vi.getTimerCount()).toBe(0);
});

test("releasing the answer cannot take a stream away from its reader", async () => {
  const ended = vi.fn();
  const res = untilBodyEnds(new Response("slow"), ended) as Response & Disposable;
  const reader = res.body!.getReader();
  res[Symbol.dispose]();
  await vi.advanceTimersByTimeAsync(61_000);
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("slow");
  expect((await reader.read()).done).toBe(true);
  expect(ended).toHaveBeenCalledExactlyOnceWith("unread");
});

test("a waiting reader keeps a slow stream, cancellation finishes before disposal", async () => {
  const dispose = vi.fn(), ended = vi.fn();
  const done = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>({ cancel: () => done.promise });
  const res = untilBodyEnds(Object.assign(stream, { [Symbol.dispose]: dispose }), ended) as ReadableStream;
  const reader = res.getReader();
  const waiting = reader.read();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(ended).not.toHaveBeenCalled();
  const cancel = reader.cancel();
  expect((await waiting).done).toBe(true);
  expect(dispose).not.toHaveBeenCalled();
  done.resolve();
  await cancel;
  expect(ended).toHaveBeenCalledWith("cancelled");
  expect(ended).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledTimes(1);
});
