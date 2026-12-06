import { describe, expect, test, vi } from "vitest";
import { Connections } from "./connections.ts";
import { Residency } from "./residency.ts";

const closable = () => ({ close: vi.fn() });

describe("a kept connection", () => {
  test("outlives the release, and keeps nothing once its socket is closed", async () => {
    const connections = new Connections();
    let keptSocket!: (open: boolean) => void;
    const kept = closable();
    const idle = closable();
    await connections.memoized(["capnweb", "wss://a", { keep: true }], "kept socket", (changed) => {
      keptSocket = changed;
      changed(true);
      return Promise.resolve(kept);
    });
    await connections.memoized(["capnweb", "wss://a"], "socket", () => Promise.resolve(idle));
    expect(connections.holdsOpenSocket()).toBe(true);
    expect(connections.keepsOpenSocket()).toBe(true);

    connections.release();
    await Promise.resolve();
    expect(idle.close).toHaveBeenCalledOnce();
    expect(kept.close).not.toHaveBeenCalled();
    expect(connections.holdsOpenSocket()).toBe(false);
    expect(connections.keepsOpenSocket()).toBe(true);
    // the one kept is still the one a later caller gets
    expect(
      await connections.memoized(["capnweb", "wss://a", { keep: true }], "kept socket", () =>
        Promise.resolve(closable()),
      ),
    ).toBe(kept);

    keptSocket(false);
    expect(connections.keepsOpenSocket()).toBe(false);
  });
});

describe("residency with a kept socket", () => {
  const residencyOver = (connections: Connections) =>
    new Residency({
      name: "/",
      facetHost: {
        snapshot: () => ({ facetWorkInFlight: 0 }) as never,
        resetUnclaimedLoadedFacets: async () => [],
        startFacetsTheLastIncarnationRan: async () => ({ reset: [], startMs: new Map() }),
      },
      rpcStubs: { hasBorrowedRpcStubs: () => false, returnBorrowedRpcStubs: () => undefined },
      connections,
      scriptRunsInFlight: () => 0,
      reconcileAlarm: () => undefined,
      inboundCallsHeldChanged: () => undefined,
    });

  test("is busy while the socket is open, and arms no release for it alone", async () => {
    vi.useFakeTimers();
    try {
      const connections = new Connections();
      let socket!: (open: boolean) => void;
      const kept = closable();
      await connections.memoized(["capnweb", "wss://a", { keep: true }], "kept socket", (changed) => {
        socket = changed;
        changed(true);
        return Promise.resolve(kept);
      });
      const residency = residencyOver(connections);
      residency.pinCallStarted();
      residency.pinCallEnded();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(kept.close).not.toHaveBeenCalled();
      expect(residency.busy()).toBe(true);
      socket(false);
      expect(residency.busy()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

test("a wake's log line names the facets its birth started, the slowest first, and that one's ms", async () => {
  const residency = new Residency({
    name: "/",
    facetHost: {
      snapshot: () => ({ facetWorkInFlight: 0 }) as never,
      resetUnclaimedLoadedFacets: async () => [],
      startFacetsTheLastIncarnationRan: async () => ({
        reset: ["interests"],
        startMs: new Map([
          ["config", 12],
          ["agent", 310],
          ["interests", 40],
        ]),
      }),
    },
    rpcStubs: { hasBorrowedRpcStubs: () => false, returnBorrowedRpcStubs: () => undefined },
    connections: new Connections(),
    scriptRunsInFlight: () => 0,
    reconcileAlarm: () => undefined,
    inboundCallsHeldChanged: () => undefined,
  });
  expect(residency.wakeLogDetail()).toEqual({});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await residency.resetUnclaimedFacetsAtBirth();
  log.mockRestore();
  expect(residency.wakeLogDetail()).toEqual({
    facetsStarted: ["agent", "interests", "config"],
    slowestFacet: "agent",
    slowestFacetMs: 310,
    facetMs: { agent: 310, interests: 40, config: 12 },
  });
  expect(residency.wakeRecordDetail()).toEqual({ facetsReset: ["interests"] });
});
