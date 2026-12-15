import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Residency } from "./residency.ts";

function fixture(name: string) {
  const reconcileAlarm = vi.fn();
  const inboundCallsHeldChanged = vi.fn();
  const residency = new Residency({
    name,
    facetHost: {
      snapshot: vi.fn(),
      resetUnclaimedLoadedFacets: vi.fn(),
      startFacetsTheLastIncarnationRan: vi.fn(),
      hasPinnedFacet: () => false,
    },
    rpcStubs: { hasBorrowedRpcStubs: () => false, returnBorrowedRpcStubs: vi.fn() },
    scriptRunsInFlight: () => 0,
    reconcileAlarm,
    inboundCallsHeldChanged,
  });
  return { residency, reconcileAlarm, inboundCallsHeldChanged };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("one root timer spans bursts and expires one minute after the last read", () => {
  const { residency, reconcileAlarm, inboundCallsHeldChanged } = fixture("/");
  residency.inboundCallInOneTurn();
  expect(vi.getTimerCount()).toBe(0);
  residency.snapshotRead();
  vi.advanceTimersByTime(28_000);
  for (let i = 0; i < 24; i++) residency.snapshotRead();
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(47_000);
  expect(vi.getTimerCount()).toBe(1);
  residency.snapshotRead();
  vi.advanceTimersByTime(59_999);
  expect(vi.getTimerCount()).toBe(1);
  expect(residency.holdsResident()).toBe(false);
  expect(residency.deadlines()).toEqual({ unclaimedFacetSweep: null });
  vi.advanceTimersByTime(1);
  expect(vi.getTimerCount()).toBe(0);
  expect(reconcileAlarm).not.toHaveBeenCalled();
  expect(inboundCallsHeldChanged).not.toHaveBeenCalled();
  residency.snapshotRead();
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(60_000);
  expect(vi.getTimerCount()).toBe(0);
});

test("other objects still go idle after a snapshot read", () => {
  const { residency } = fixture("/agents/test");
  residency.snapshotRead();
  expect(vi.getTimerCount()).toBe(0);
});
