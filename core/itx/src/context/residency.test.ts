import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS } from "./facet-host.ts";
import { Residency } from "./residency.ts";

function fixture(name: string) {
  const reconcileAlarm = vi.fn();
  const inboundCallsHeldChanged = vi.fn();
  const reset = vi.fn(async () => []);
  const residency = new Residency({
    name,
    facetHost: {
      snapshot: () => ({ facetWorkInFlight: 0, liveFacetNames: [] }),
      resetUnclaimedLoadedFacets: reset,
      startFacetsTheLastIncarnationRan: vi.fn(),
      hasPinnedFacet: () => false,
    },
    rpcStubs: { hasBorrowedRpcStubs: () => false, returnBorrowedRpcStubs: vi.fn() },
    scriptRunsInFlight: () => 0,
    reconcileAlarm,
    inboundCallsHeldChanged,
  });
  return { residency, reconcileAlarm, inboundCallsHeldChanged, reset };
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
