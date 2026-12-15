import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { codedError } from "iterate/lib";
import {
  RuleSnapshotCache,
  SNAPSHOT_TTL_MS,
  UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS,
  type RulesSnapshotAnswer,
} from "./rule-snapshots.ts";

function table(version = "first", ttlMs = SNAPSHOT_TTL_MS): RulesSnapshotAnswer {
  return { version, ttlMs, rules: [], routing: { fetchRoutes: {}, ingressTarget: null } };
}

function rpc() {
  const { promise, resolve, reject } = Promise.withResolvers<RulesSnapshotAnswer>();
  const dispose = vi.fn();
  Object.assign(promise, { [Symbol.dispose]: dispose });
  return { promise, resolve, reject, dispose };
}

function fixture(path = "/") {
  const cache = new RuleSnapshotCache();
  const measure = vi.fn();
  const scope = {};
  const calls: ReturnType<typeof rpc>[] = [];
  const read = vi.fn((_version?: string) => {
    const call = rpc();
    calls.push(call);
    return call.promise;
  });
  const behind: Promise<unknown>[] = [];
  const get = (owner = scope) => cache.get(path, owner, read, (p) => behind.push(p), measure);
  return { cache, get, read, measure, behind, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("one root read per scope, a hit spends no RPC or metric, and no timer survives", async () => {
  const { get, calls, measure } = fixture();
  const a = get();
  const b = get();
  await vi.advanceTimersByTimeAsync(349);
  const release = vi.fn();
  calls[0]!.resolve({ ...table(), ...{ [Symbol.dispose]: release } });
  const snapshot = await a;
  expect(await b).toBe(snapshot);
  expect(await get()).toBe(snapshot);
  expect(calls).toHaveLength(1);
  expect(release).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [349, 1, -1, 1], "single");
  expect(vi.getTimerCount()).toBe(0);
});

test("a fresh stub bypasses a stalled call for all waiters without extending the lease", async () => {
  const { cache, get, calls, measure, read } = fixture();
  const at = Date.now();
  cache.put("/", table("held"), at - SNAPSHOT_TTL_MS);
  const a = get();
  const b = get();
  await vi.advanceTimersByTimeAsync(350);
  expect(read.mock.calls).toEqual([["held"], ["held"]]);
  await vi.advanceTimersByTimeAsync(15);
  calls[1]!.resolve({ version: "held" });
  const snapshot = await a;
  expect(await b).toBe(snapshot);
  expect(snapshot).toMatchObject({ readAt: at, expiresAt: at + SNAPSHOT_TTL_MS, rules: [] });
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [365, 2, 15, 1], "hedge");
  expect(calls[0]!.dispose).toHaveBeenCalledTimes(1);
  const release = vi.fn();
  calls[0]!.resolve({ ...table("late"), ...{ [Symbol.dispose]: release } });
  await vi.advanceTimersByTimeAsync(0);
  expect(release).toHaveBeenCalledTimes(1);
  expect(cache.held("/")).toBe(snapshot);
  expect(vi.getTimerCount()).toBe(0);
});

test("the original can win and a cancelled backup cannot retry", async () => {
  const { get, calls, measure } = fixture();
  const answer = get();
  await vi.advanceTimersByTimeAsync(370);
  calls[0]!.resolve(table());
  await answer;
  expect(calls[1]!.dispose).toHaveBeenCalledTimes(1);
  calls[1]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(calls).toHaveLength(2);
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [370, 2, 20, 1], "original");
});

test("a transient failure on either side keeps the other read alive", async () => {
  for (const bad of [0, 1]) {
    const { calls, get } = fixture();
    const answer = get();
    await vi.advanceTimersByTimeAsync(350);
    calls[bad]!.reject(new Error("Network connection lost"));
    await vi.advanceTimersByTimeAsync(5);
    calls[1 - bad]!.resolve(table());
    await expect(answer).resolves.toMatchObject({ version: "first" });
    expect(calls).toHaveLength(2);
  }
});

test("a refusal on either leg fails closed, even after a hedge", async () => {
  for (const leg of [0, 1]) {
    const { calls, get, cache } = fixture();
    const result = get().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(350);
    calls[leg]!.reject(codedError("FORBIDDEN", "denied"));
    expect(await result).toMatchObject({ code: "FORBIDDEN" });
    expect(calls).toHaveLength(2);
    expect(cache.held("/")).toBeUndefined();
    expect(calls[1 - leg]!.dispose).toHaveBeenCalledTimes(1);
  }
});

test("one unhedged retry survives a deploy reset affecting both legs", async () => {
  const { calls, get, measure } = fixture();
  const result = get();
  await vi.advanceTimersByTimeAsync(350);
  for (const call of calls) call.reject(new Error("reset because its code was updated"));
  await vi.advanceTimersByTimeAsync(500);
  expect(calls).toHaveLength(3);
  calls[2]!.resolve(table());
  expect((await result).version).toBe("first");
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [850, 3, 500, 1], "retry",
  );
});

test("an overload on either failed leg prevents a retry", async () => {
  for (const leg of [0, 1]) {
    const { calls, get } = fixture();
    const result = get().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(350);
    calls[leg]!.reject(new Error("object is overloaded"));
    calls[1 - leg]!.reject(new Error("Network connection lost"));
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toHaveLength(2);
    expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  }
});

test("independent scopes never share live RPCs and a cold burst gets one extra call", async () => {
  const { get, calls } = fixture();
  const answers = Array.from({ length: 8 }, () => get({}));
  expect(calls).toHaveLength(8);
  await vi.advanceTimersByTimeAsync(350);
  expect(calls).toHaveLength(9);
  calls[8]!.resolve(table());
  await vi.advanceTimersByTimeAsync(350);
  const snapshots = await Promise.all(answers);
  expect(new Set(snapshots).size).toBe(1);
  expect(calls).toHaveLength(9);
  for (const call of calls.slice(0, 8)) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a delayed read can reuse a newly completed snapshot without renewing its lease", async () => {
  const { get, calls, measure } = fixture();
  const a = get();
  const b = get({});
  await vi.advanceTimersByTimeAsync(100);
  calls[1]!.resolve(table("newer"));
  const snapshot = await b;
  await vi.advanceTimersByTimeAsync(250);
  expect(await a).toBe(snapshot);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.dispose).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenLastCalledWith("rule_snapshot.root_ms", [350, 1, -1, 1], "reused");
});

test("no hedge on overload, ordinary retry, or a non-root context", async () => {
  const overloaded = fixture();
  const failed = overloaded.get().catch((e: unknown) => e);
  overloaded.calls[0]!.reject(new Error("object is overloaded"));
  expect(await failed).toMatchObject({ code: "UNAVAILABLE" });
  expect(overloaded.calls).toHaveLength(1);

  const retry = fixture();
  const retrying = retry.get();
  retry.calls[0]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(500);
  expect(retry.calls).toHaveLength(2);
  retry.calls[1]!.resolve(table());
  await retrying;

  const other = fixture("/elsewhere");
  const reading = other.get();
  await vi.advanceTimersByTimeAsync(700);
  expect(other.calls).toHaveLength(1);
  other.calls[0]!.resolve(table());
  await reading;
  expect(other.measure).not.toHaveBeenCalled();
});

test("background renewal hedges once and never replaces a newer table", async () => {
  const { cache, behind, get, calls, measure } = fixture();
  cache.put("/", table(), Date.now() - SNAPSHOT_TTL_MS / 2);
  expect((await get()).version).toBe("first");
  expect((await get({})).version).toBe("first");
  expect(behind).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(350);
  cache.put("/", table("new"), Date.now());
  calls[1]!.resolve(table("old"));
  await Promise.all(behind);
  expect(cache.held("/")?.version).toBe("new");
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [350, 2, 0, 0], "hedge");
});

test("a short lease that expired in transit forces a reread", async () => {
  const { calls, get } = fixture();
  const reading = get();
  await vi.advanceTimersByTimeAsync(UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS);
  calls[1]!.resolve(table("unpublished", UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS));
  await vi.advanceTimersByTimeAsync(0);
  calls[2]!.resolve(table("published"));
  expect((await reading).version).toBe("published");
});

test("a double stall closes both calls at the deadline and never doubles the rereads", async () => {
  const { calls, get, measure, cache } = fixture();
  const result = get().catch((e: unknown) => e);
  const joined = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS * 3);
  expect(await joined).toMatchObject({ code: "UNAVAILABLE" });
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(4);
  for (const call of calls) {
    expect(call.dispose).toHaveBeenCalledTimes(1);
    call.resolve(table());
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(cache.held("/")).toBeUndefined();
  expect(measure).toHaveBeenCalledTimes(3);
  expect(measure).toHaveBeenNthCalledWith(
    1,
    "rule_snapshot.root_ms",
    [SNAPSHOT_TTL_MS, 2, SNAPSHOT_TTL_MS - 350, 1],
    "deadline",
  );
  expect(vi.getTimerCount()).toBe(0);
});
