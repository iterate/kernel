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
        startFacetsTheLastIncarnationRan: async () => [],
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
