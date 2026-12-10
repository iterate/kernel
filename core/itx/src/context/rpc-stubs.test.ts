// A deploy takes every pager with no close event: a key that a row names and no pager holds at the
// wake has the grace of a dropped pager, so a lender that re-dials in it keeps its rows.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { RPC_STUB_PAGER_DROP_GRACE_MS, RpcStubDirectory, type LendEndReason } from "./rpc-stubs.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function directory() {
  const pagers: { rpcStubKey: string }[] = [];
  const unsets: [string, LendEndReason][] = [];
  const presence: string[] = [];
  const rpcStubs = new RpcStubDirectory({
    ctx: {
      acceptWebSocket: () => {},
      getWebSockets: () =>
        pagers.map(
          (record) =>
            ({ readyState: WebSocket.OPEN, deserializeAttachment: () => record }) as never,
        ),
    },
    onPresence: (kind, rpcStubKey) => void presence.push(`${kind} ${rpcStubKey}`),
    unsetWhatNamesRpcStub: (rpcStubKey, reason) => void unsets.push([rpcStubKey, reason]),
    rpcStubFetch: {} as never,
    appendEvents: () => {},
  });
  return { rpcStubs, pagers, unsets, presence };
}

test("a key lost at a wake keeps its rows when its lender re-dials within the drop's grace", () => {
  const { rpcStubs, pagers, unsets, presence } = directory();
  rpcStubs.rpcStubPagerLost("subscription:page-a");
  expect(presence).toEqual(["detached subscription:page-a"]);
  vi.advanceTimersByTime(RPC_STUB_PAGER_DROP_GRACE_MS - 1);
  pagers.push({ rpcStubKey: "subscription:page-a" });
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
