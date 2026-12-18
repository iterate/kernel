import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { codedError } from "iterate/lib";
import * as rootTable from "./root-table.ts";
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
  const timing: number[][] = [];
  const record = (name: string, values: number[], outcome: string) => {
    // Keep the contract assertions for the original five columns.
    measure(name, values.slice(0, 5), outcome);
    timing.push(values.slice(5));
  };
  const scope = {};
  const calls: ReturnType<typeof rpc>[] = [];
  const read = vi.fn((_version?: string) => {
    const call = rpc();
    calls.push(call);
    return call.promise;
  });
  const behind: Promise<unknown>[] = [];
  const get = (owner = scope) => cache.get(path, owner, read, (p) => behind.push(p), record);
  const prefetch = () => cache.prefetchRoot(scope, read, (p) => behind.push(p), record);
  const workerHit = (worker: { at: string; vouched: boolean; validUntil: number }) =>
    cache.renewRootForWorker(worker, scope, read, (p) => behind.push(p), record);
  return { cache, get, prefetch, workerHit, read, measure, timing, behind, calls };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("a delayed write observer runs once across coalescing, hedges and the completed hit", async () => {
  const cache = new RuleSnapshotCache();
  const scope = {};
  const pending = Promise.withResolvers<void>();
  const calls = [rpc(), rpc()];
  const syncWrites = vi.fn(() => pending.promise);
  let sends = 0;
  const read = Object.assign(() => calls[sends++]!.promise, { syncWrites });
  const timing: number[] = [];
  const get = () => cache.get("/", scope, read, undefined, (_, __, ___, ms) => timing.push(ms));
  const results = Promise.all([get(), get()]);
  await vi.advanceTimersByTimeAsync(375);
  expect(sends).toBe(2);
  pending.resolve();
  await vi.advanceTimersByTimeAsync(75);
  calls[1]!.resolve(table());
  await results;
  await get();
  expect(timing).toEqual([375]);
  expect(syncWrites).toHaveBeenCalledTimes(1);
  calls[0]!.resolve(table("stale"));
});

test.each(["pending", "reject", "throw", "absent"])(
  "a %s write observer cannot delay or fail a read",
  async (mode) => {
    const cache = new RuleSnapshotCache();
    const scope = {};
    const pending = Promise.withResolvers<void>();
    const read = Object.assign(async () => table(), mode === "absent" ? {} : {
      syncWrites: () => {
        if (mode === "throw") throw new Error("observer");
        if (mode === "reject") return Promise.reject(new Error("observer"));
        return pending.promise;
      },
    });
    const timing: number[] = [];
    const result = await cache.get("/", scope, read, undefined, (_, __, ___, ms) => timing.push(ms));
    expect(result.version).toBe("first");
    expect(timing).toEqual([mode === "absent" ? -1 : mode === "pending" ? -2 : -3]);
    pending.resolve();
  },
);

test("a busy named worker warms its root table before expiry without renewing the worker", async () => {
  const { cache, workerHit, get, read, behind, calls, timing, measure } = fixture();
  const start = Date.now();
  const worker = Object.freeze({ at: "/", vouched: true, validUntil: start + SNAPSHOT_TTL_MS });
  cache.put("/", table(), start);
  await vi.advanceTimersByTimeAsync(2_749);
  workerHit(worker);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  for (let i = 0; i < 30; i++) workerHit(worker);
  expect(read).toHaveBeenCalledExactlyOnceWith("first");
  expect(behind).toHaveLength(1);
  const held = cache.held("/")!;
  expect(held.expiresAt).toBe(worker.validUntil);
  await vi.advanceTimersByTimeAsync(2_030);
  calls[0].resolve(table("second"));
  await Promise.all(behind);
  expect(measure).toHaveBeenCalledWith("rule_snapshot.root_ms", [2030, 2, 1680, 0, -1], "original");
  expect(timing[0][0]).toBe(6);
  expect(held.expiresAt).toBe(start + 5000);
  expect(worker.validUntil).toBe(start + 5000);
  await vi.advanceTimersByTimeAsync(221);
  expect((await get()).version).toBe("second");
  expect(read).toHaveBeenCalledTimes(2);
  expect(cache.held("/")?.expiresAt).toBe(start + 2750 + 5000);
  calls[1].resolve(table("late"));
  await vi.advanceTimersByTimeAsync(0);
  expect(cache.held("/")?.version).toBe("second");
});

test("worker hits only renew the matching live published root lease", async () => {
  const { cache, workerHit, read, calls, behind, prefetch } = fixture();
  const now = Date.now(), validUntil = now + 900;
  const hit = { at: "/", vouched: true, validUntil };
  workerHit(hit);
  cache.put("/", table(), validUntil - 5000);
  workerHit({ ...hit, at: "/other" });
  workerHit({ ...hit, vouched: false });
  workerHit({ ...hit, validUntil: Infinity });
  workerHit({ ...hit, validUntil: validUntil - 1 });
  workerHit({ ...hit, validUntil: validUntil + 1 });
  await vi.advanceTimersByTimeAsync(900);
  workerHit(hit);
  cache.put("/", table("unpublished", 1_000), Date.now());
  await vi.advanceTimersByTimeAsync(600);
  workerHit({ ...hit, validUntil: now + 1_900 });
  expect(read).not.toHaveBeenCalled();
  const published = { ...hit, validUntil: Date.now() + 5_000 };
  cache.put("/", table("published"), Date.now());
  await vi.advanceTimersByTimeAsync(2_800);
  prefetch();
  workerHit(published);
  expect(read).toHaveBeenCalledExactlyOnceWith("published");
  calls[0].resolve({ version: "published" });
  await Promise.all(behind);
  workerHit(published);
  expect(read).toHaveBeenCalledTimes(1);
});

test.each([1, 10, 1_000, 2_240])(
  "a worker renewal started %i ms before expiry preserves demand's rescue and rejects late replies",
  async (remaining) => {
    const { cache, workerHit, get, calls, behind } = fixture();
    const validUntil = Date.now() + remaining;
    cache.put("/", table(), validUntil - SNAPSHOT_TTL_MS);
    workerHit({ at: "/", vouched: true, validUntil });
    await vi.advanceTimersByTimeAsync(remaining);
    const waits = [get(), get()];
    // A very late start leaves no useful budget for a new lookup after
    // the renewal times out. In that case hedge within the original read.
    const rescueAt = remaining < 500 ? 2_100 : 3_000;
    await vi.advanceTimersByTimeAsync(rescueAt - remaining - 1);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    calls[2].resolve(table("current"));
    for (const found of await Promise.all(waits)) expect(found.version).toBe("current");
    await Promise.all(behind);
    calls[0].resolve(table("late"));
    calls[1].resolve(table("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.held("/")?.version).toBe("current");
    expect(vi.getTimerCount()).toBe(0);
  },
);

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
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [349, 1, -1, 1, 349], "single");
  expect(vi.getTimerCount()).toBe(0);
});

test("record the winning receiver clock without letting it move the lease", async () => {
  const { get, calls, timing } = fixture();
  const started = Date.now();
  const answer = get();
  await vi.advanceTimersByTimeAsync(380);
  const skewed = started + 12_000;
  calls[1]!.resolve({ ...table("current"), handlerAtMs: skewed });
  expect(await answer).toMatchObject({ readAt: started, expiresAt: started + SNAPSHOT_TTL_MS });
  calls[0]!.resolve({ ...table("old"), handlerAtMs: started });
  await vi.advanceTimersByTimeAsync(0);
  expect(timing).toEqual([[1, started, skewed, 0, 2, 350, 2, -1, -1, 0]]);
});

function encoded() {
  const answer = table("packed");
  answer.rules = Array.from({ length: 60 }, (_, i) => ({
    match: ["itx", "tool" + i], target: ["itx", "workers", ["get", { index: i }]],
    description: "A real description can be a few hundred characters. ".repeat(6),
  }));
  return new rootTable.RootTableEncoding().encode(answer);
}

test("a packed root reply is decoded once, measured and renewed conditionally", async () => {
  const { cache, calls, get, timing, read } = fixture();
  const started = Date.now();
  const reply = encoded();
  const packed = reply.packed!;
  const waits = [get(), get()];
  await vi.advanceTimersByTimeAsync(50);
  calls[0].resolve(reply);
  const [a, b] = await Promise.all(waits);
  expect(a).toBe(b);
  expect(a.rules).toHaveLength(60);
  expect(a.expiresAt).toBe(started + SNAPSHOT_TTL_MS);
  expect(timing[0].slice(6)).toEqual([3, packed.bytes, packed.data.length, 0]);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS);
  const conditional = get();
  expect(read).toHaveBeenLastCalledWith("packed");
  calls[1].resolve({ version: "packed" });
  const renewed = await conditional;
  expect(renewed).toBe(cache.held("/"));
  expect(renewed.rules).toBe(a.rules);
  expect(renewed.routing).toBe(a.routing);
  expect(timing[1].slice(6)).toEqual([1, -1, -1, 0]);
});

test("a damaged packed reply never extends the previous rule grant", async () => {
  const { get, cache, calls } = fixture();
  cache.put("/", table(), Date.now() - SNAPSHOT_TTL_MS);
  const previous = cache.held("/");
  const waiting = get();
  const reply = encoded();
  reply.packed!.data[0] = 0;
  calls[0].resolve(reply);
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(2);
  calls[1].resolve(reply);
  await expect(waiting).rejects.toThrow("decode");
  expect(cache.held("/")).toBe(previous);
  expect(vi.getTimerCount()).toBe(0);
  const next = get();
  calls[2].resolve(table("new"));
  expect((await next).version).toBe("new");
});

test.each([0, 360])("a malformed reply at %i ms can only recover from a valid reply under the same budget", async (age) => {
  const { get, cache, calls, timing, read } = fixture();
  const before = Date.now();
  const waiting = get();
  await vi.advanceTimersByTimeAsync(age);
  const reply = encoded();
  reply.packed!.data[0] = 0;
  calls[0].resolve(reply);
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls).toEqual([[undefined], [undefined, true, before]]);
  expect(cache.held("/")).toBeUndefined();
  await vi.advanceTimersByTimeAsync(10);
  calls[1].resolve(table("fresh"));
  expect(await waiting).toMatchObject({
    readAt: before, expiresAt: before + SNAPSHOT_TTL_MS, version: "fresh",
  });
  expect(timing[0].slice(6)).toEqual([2, -1, -1, 1]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a malformed reply cannot consume extra attempts or reset the deadline", async () => {
  const { get, calls, read, measure } = fixture();
  const waiting = get().catch((error: unknown) => error);
  const reply = encoded();
  reply.packed!.data[0] = 0;
  await vi.advanceTimersByTimeAsync(200);
  calls[0].resolve(reply);
  await vi.advanceTimersByTimeAsync(2_800);
  expect(await waiting).toMatchObject({ code: "UNAVAILABLE" });
  expect(read.mock.calls).toEqual([
    [undefined],
    [undefined, true, Date.now() - 3000],
    [undefined, true, undefined],
  ]);
  expect(measure).toHaveBeenCalledWith("rule_snapshot.root_ms", [3000, 3, 900, 1, 3000], "deadline");
  expect(vi.getTimerCount()).toBe(0);
});

test("a packed answer finishing decode at the wait deadline is discarded", async () => {
  const { get, cache, calls, measure } = fixture();
  const started = Date.now();
  const unpack = rootTable.unpackRootTable;
  const waiting = get();
  const decode = vi.spyOn(rootTable, "unpackRootTable").mockImplementationOnce((value) => {
    const answer = unpack(value);
    vi.setSystemTime(started + 3_000);
    return answer;
  });
  try {
    calls[0].resolve(encoded());
    await expect(waiting).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(decode).toHaveBeenCalledOnce();
    expect(cache.held("/")).toBeUndefined();
    expect(measure).toHaveBeenCalledWith("rule_snapshot.root_ms", [3000, 1, -1, 1, 3000], "deadline");
  } finally {
    decode.mockRestore();
  }
});

test("measure a missed check separately from a slow call, even with an older receiver", async () => {
  const { get, cache, calls, timing } = fixture();
  const started = Date.now();
  cache.put("/", table("old"), started - SNAPSHOT_TTL_MS);
  const answer = get();
  vi.setSystemTime(started + 830);
  await vi.advanceTimersByTimeAsync(350);
  calls[0]!.resolve(table("current"));
  expect((await answer).version).toBe("current");
  expect(timing).toEqual([[2, started, -1, 830, 1, 0, 2, -1, -1, 0]]);
});

test.each(["/", "/elsewhere"])(
  "each nested input lock isolates pending reads of %s and shares live leases",
  async (name) => {
    const { cache, get, calls } = fixture(name);
    const ctx = { blockConcurrencyWhile: <T>(work: () => Promise<T>) => work() };
    const measure = vi.fn();
    const other = {};
    const outside = get(ctx);
    const unrelated = get(other);
    await vi.advanceTimersByTimeAsync(1);
    await cache.withInputLock(ctx, measure, async () => {
      const pending = get(ctx);
      await vi.advanceTimersByTimeAsync(1);
      await cache.withInputLock(ctx, measure, async () => {
        const inner = get(ctx);
        const pair = get(ctx);
        const peer = get(other);
        expect(calls).toHaveLength(4);
        calls[3]!.resolve(table("inside"));
        expect(await pair).toBe(await inner);
        calls[1]!.resolve(table("peer"));
        expect(await peer).toBe(await unrelated);
      });
      calls[2]!.resolve(table("middle"));
      expect((await pending).version).toBe("middle");
    });
    calls[0]!.resolve(table("outside"));
    expect((await outside).version).toBe("outside");
    const held = cache.held(name);
    expect(held?.version).toBe("inside");
    expect(await cache.withInputLock(ctx, measure, () => get(ctx))).toBe(held);
    const root = Number(name === "/");
    expect(measure.mock.calls).toEqual([
      ["rule_snapshot.lock_detached", [1, root, root]],
      ["rule_snapshot.lock_detached", [1, root, root]],
    ]);
    expect(calls).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a refusal inside the lock and an expired outer reply leave the next lookup free", async () => {
  const { cache, get, calls, measure } = fixture();
  const ctx = { blockConcurrencyWhile: <T>(work: () => Promise<T>) => work() };
  const outer = get(ctx).catch((error: unknown) => error);
  const refused = await cache.withInputLock(ctx, measure, async () => {
    const inside = get(ctx).catch((error: unknown) => error);
    calls[1]!.reject(codedError("FORBIDDEN", "denied"));
    const result = await inside;
    // The earlier RPC and its timer can only resume after this turn ends.
    vi.setSystemTime(Date.now() + SNAPSHOT_TTL_MS + 1);
    return result;
  });
  expect(refused).toMatchObject({ code: "FORBIDDEN" });
  calls[0]!.resolve(table("expired"));
  expect(await outer).toMatchObject({ code: "UNAVAILABLE" });
  expect(cache.held("/")).toBeUndefined();
  const next = get(ctx);
  calls[2]!.resolve(table("current"));
  expect((await next).version).toBe("current");
  expect(vi.getTimerCount()).toBe(0);
});

test("a fresh stub bypasses a stalled call for all waiters without extending the lease", async () => {
  const { cache, get, calls, measure, read } = fixture();
  const at = Date.now();
  cache.put("/", table("held"), at - SNAPSHOT_TTL_MS);
  const a = get();
  const b = get();
  await vi.advanceTimersByTimeAsync(350);
  expect(read.mock.calls).toEqual([["held"], ["held", true, at]]);
  await vi.advanceTimersByTimeAsync(15);
  calls[1]!.resolve({ version: "held" });
  const snapshot = await a;
  expect(await b).toBe(snapshot);
  expect(snapshot).toMatchObject({ readAt: at, expiresAt: at + SNAPSHOT_TTL_MS, rules: [] });
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [365, 2, 15, 1, 365], "hedge");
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
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [370, 2, 20, 1, 370], "original");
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
    "rule_snapshot.root_ms", [850, 3, 500, 1, 850], "retry",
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
  expect(measure).toHaveBeenLastCalledWith("rule_snapshot.root_ms", [350, 1, -1, 1, 350], "reused");
});

test("no hedge on overload, ordinary retry, or the first 700ms of a non-root read", async () => {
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
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [350, 2, 0, 0, -1], "hedge");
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

test("a hung root gets one three-second budget for all waiters and releases every leg", async () => {
  const { calls, get, measure, cache } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2_800);
  const joined = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(200);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [3_000, 3, 2_650, 1, 3_000], "deadline",
  );
  expect(await joined).toMatchObject({ code: "UNAVAILABLE" });
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(3);
  for (const call of calls) {
    expect(call.dispose).toHaveBeenCalledTimes(1);
    call.resolve(table("late"));
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(cache.held("/")).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
  const next = get();
  calls[3]!.resolve(table("recovered"));
  expect((await next).version).toBe("recovered");
});

test("a completed table can free both stalled legs without sending another RPC", async () => {
  const { calls, get, measure } = fixture();
  const a = get();
  await vi.advanceTimersByTimeAsync(400);
  const b = get({});
  calls[2]!.resolve(table("fresh"));
  const fresh = await b;
  await vi.advanceTimersByTimeAsync(50);
  expect(measure).toHaveBeenLastCalledWith("rule_snapshot.root_ms", [450, 2, 100, 1, 450], "reused");
  expect(await a).toBe(fresh);
  expect(calls).toHaveLength(3);
  expect(calls[0]!.dispose).toHaveBeenCalledTimes(1);
  expect(calls[1]!.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a fresh conditional call can rescue two wedged paths inside the same lease", async () => {
  const { calls, get, measure, cache, read } = fixture();
  const at = Date.now();
  cache.put("/", table("held"), at - SNAPSHOT_TTL_MS);
  const answer = get();
  await vi.advanceTimersByTimeAsync(2_099);
  expect(calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(16);
  expect(read.mock.calls).toEqual([["held"], ["held", true, at], ["held"]]);
  calls[2]!.resolve({ version: "held" });
  expect(await answer).toMatchObject({ version: "held", readAt: at, expiresAt: at + SNAPSHOT_TTL_MS });
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [2_115, 3, 1_765, 1, 2_115], "rescue",
  );
  calls[0]!.reject(new Error("connection lost"));
  calls[1]!.resolve(table("late"));
  await vi.advanceTimersByTimeAsync(0);
  expect(cache.held("/")?.version).toBe("held");
  expect(vi.getTimerCount()).toBe(0);
});

test("an expired short lease cannot give a reread a new wait budget", async () => {
  const { calls, get, measure } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(1_200);
  calls[0]!.resolve(table("unpublished", UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS));
  await vi.advanceTimersByTimeAsync(1_800);
  expect(measure).toHaveBeenLastCalledWith(
    "rule_snapshot.root_ms", [1_800, 1, -1, 1, 3_000], "deadline",
  );
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

test("resetting both stubs near the limit cannot extend the recovery window", async () => {
  const { calls, get, measure } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(1_900);
  for (const call of calls) call.reject(new Error("reset because its code was updated"));
  await vi.advanceTimersByTimeAsync(1_100);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [3_000, 3, 2_650, 1, 3_000], "deadline",
  );
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

test("both waiters can reuse a live answer completed during the final timer interval", async () => {
  const { calls, get, measure } = fixture();
  const a = get().catch((e: unknown) => e);
  const b = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2_990);
  const live = get({});
  calls.at(-1)!.resolve(table("other"));
  const ready = await live;
  await vi.advanceTimersByTimeAsync(10);
  expect(await a).toBe(ready);
  expect(await b).toBe(ready);
  expect(measure).toHaveBeenLastCalledWith("rule_snapshot.root_ms", [3_000, 3, 2_650, 1, 3_000], "reused");
  expect(measure).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("an expired table cannot rescue a stalled read or get a new lease", async () => {
  const { calls, cache, get, measure } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2_990);
  cache.put("/", table("too old", 10), Date.now());
  await vi.advanceTimersByTimeAsync(10);
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(cache.held("/")?.expiresAt).toBe(Date.now());
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [3_000, 3, 2_650, 1, 3_000], "deadline",
  );
  expect(calls).toHaveLength(3);
});

test("a slow cold wake can still beat the last call without changing the lease", async () => {
  const { get, calls, measure } = fixture();
  const at = Date.now();
  const result = get();
  await vi.advanceTimersByTimeAsync(2_990);
  expect(calls).toHaveLength(3);
  calls[0]!.resolve(table("primary"));
  expect(await result).toMatchObject({ version: "primary", expiresAt: at + SNAPSHOT_TTL_MS });
  expect(calls[1]!.dispose).toHaveBeenCalledTimes(1);
  expect(calls[2]!.dispose).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [2_990, 3, 2_640, 1, 2_990], "original",
  );
  expect(vi.getTimerCount()).toBe(0);
});

test("a scheduler pause cannot admit a late answer even when its timer has not run", async () => {
  const { get, calls, cache, measure } = fixture();
  const result = get().catch((e: unknown) => e);
  const now = Date.now;
  const paused = now() + 3_100;
  try {
    Date.now = () => paused;
    calls[0]!.resolve(table());
    expect(await result).toMatchObject({ code: "UNAVAILABLE" });
    expect(cache.held("/")).toBeUndefined();
    expect(measure).toHaveBeenCalledExactlyOnceWith(
      "rule_snapshot.root_ms", [3_100, 1, -1, 1, 3_100], "deadline",
    );
  } finally {
    Date.now = now;
  }
  expect(vi.getTimerCount()).toBe(0);
});

test("a background renewal alone never triggers the last call", async () => {
  const { cache, get, calls, behind, measure } = fixture();
  const at = Date.now();
  cache.put("/", table("old"), at - SNAPSHOT_TTL_MS / 2);
  expect((await get()).version).toBe("old");
  await vi.advanceTimersByTimeAsync(3_000);
  await Promise.all(behind);
  expect(calls).toHaveLength(2);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [3_000, 2, 2_650, 0, -1], "deadline",
  );
  expect(cache.held("/")?.expiresAt).toBe(at + SNAPSHOT_TTL_MS / 2);
  expect(vi.getTimerCount()).toBe(0);
});

test("a reported overload suppresses the last send while the other RPC is stalled", async () => {
  const { calls, get } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(360);
  calls[1]!.reject(new Error("object is overloaded"));
  await vi.advanceTimersByTimeAsync(2_640);
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("a refusal on the last leg fails closed without another attempt", async () => {
  const { calls, cache, get } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2_100);
  calls[2]!.reject(codedError("FORBIDDEN", "denied"));
  expect(await result).toMatchObject({ code: "FORBIDDEN" });
  expect(cache.held("/")).toBeUndefined();
  expect(calls).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

test("48 waiters behind 26 hung RPCs all get the next live answer within one more tick", async () => {
  const { get, calls, measure } = fixture();
  const waiters = Array.from({ length: 24 }, () => {
    const scope = {};
    return [get(scope), get(scope)];
  }).flat();
  expect(calls).toHaveLength(24);
  await vi.advanceTimersByTimeAsync(1_050);
  expect(calls).toHaveLength(27);
  calls[26]!.resolve(table("current"));
  await vi.advanceTimersByTimeAsync(50);
  expect(measure).toHaveBeenCalledTimes(24);
  const snapshots = await Promise.all(waiters);
  expect(new Set(snapshots).size).toBe(1);
  expect(snapshots[0]?.version).toBe("current");
  for (const call of calls.slice(0, 26)) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(calls).toHaveLength(27);
  expect(vi.getTimerCount()).toBe(0);
});

test("a shared outage stays rate limited through the last recovery window", async () => {
  const { get, calls, measure } = fixture();
  const results = Array.from({ length: 24 }, () => get({}).catch((e: unknown) => e));
  await vi.advanceTimersByTimeAsync(3_000);
  // 24 initial reads, one extra per 350ms per isolate, none in the last 500ms.
  expect(calls).toHaveLength(31);
  expect(measure).toHaveBeenCalledTimes(24);
  for (const error of await Promise.all(results)) expect(error).toMatchObject({ code: "UNAVAILABLE" });
  for (const call of calls) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("three failed legs cannot schedule a fourth RPC on a transport error", async () => {
  const { calls, get } = fixture();
  const result = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2_100);
  for (const call of calls) call.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(10);
  expect(calls).toHaveLength(3);
  expect(await result).toMatchObject({ code: "UNAVAILABLE" });
  expect(vi.getTimerCount()).toBe(0);
});

test("a foreground waiter lets a slow renewal finish without sending a third call", async () => {
  const { cache, get, calls, behind, measure } = fixture();
  const at = Date.now();
  cache.put("/", table("old"), at - SNAPSHOT_TTL_MS / 2);
  expect((await get()).version).toBe("old");
  await vi.advanceTimersByTimeAsync(2_500);
  expect(calls).toHaveLength(2);
  const waiting = get();
  await vi.advanceTimersByTimeAsync(384);
  expect(calls).toHaveLength(2);
  calls[0]!.resolve(table("new"));
  expect(await waiting).toMatchObject({ version: "new", expiresAt: at + SNAPSHOT_TTL_MS });
  await Promise.all(behind);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [2_884, 2, 2_534, 1, 384], "original",
  );
  expect(vi.getTimerCount()).toBe(0);
});

test("an early disconnect and a stalled retry can still use the final call", async () => {
  const { get, calls, measure } = fixture();
  const waiting = get();
  calls[0]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(2_099);
  expect(calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(16);
  expect(calls).toHaveLength(3);
  calls[2]!.resolve(table("new"));
  expect((await waiting).version).toBe("new");
  expect(calls[1]!.dispose).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [2_115, 3, 15, 1, 2_115], "rescue",
  );
  expect(vi.getTimerCount()).toBe(0);
});

test("a background stall cannot consume the foreground wait before a caller needs it", async () => {
  const { cache, get, calls, behind, measure } = fixture();
  const at = Date.now();
  cache.put("/", table("old"), at - SNAPSHOT_TTL_MS / 2);
  expect((await get()).version).toBe("old");
  await vi.advanceTimersByTimeAsync(2_500);
  const waiting = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(490);
  const joined = get().catch((e: unknown) => e);
  expect(calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all(behind);
  expect(calls).toHaveLength(3);
  for (const call of calls.slice(0, 2)) expect(call.dispose).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_499);
  calls[2]!.resolve(table("new"));
  expect(await waiting).toMatchObject({ version: "new", readAt: at + 3_000 });
  expect(await joined).toBe(await waiting);
  expect(measure).toHaveBeenNthCalledWith(
    1, "rule_snapshot.root_ms", [3_000, 2, 2_650, 1, 500], "renewal-timeout",
  );
  expect(measure).toHaveBeenLastCalledWith("rule_snapshot.root_ms", [2_499, 1, -1, 1, 2_999], "reread");
  expect(vi.getTimerCount()).toBe(0);
});

test("unused root predictions share two calls and report no foreground wait", async () => {
  const { prefetch, behind, calls, measure, cache } = fixture();
  prefetch();
  prefetch();
  await vi.advanceTimersByTimeAsync(3_000);
  await Promise.all(behind);
  expect(behind).toHaveLength(1);
  expect(calls).toHaveLength(2);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [3_000, 2, 2_650, 0, -1], "deadline",
  );
  for (const call of calls) {
    expect(call.dispose).toHaveBeenCalledTimes(1);
    call.resolve(table("late"));
  }
  await vi.advanceTimersByTimeAsync(1);
  expect(cache.held("/")).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

test("an unused prediction cannot spend the last send on a transport retry", async () => {
  const { prefetch, behind, calls, measure } = fixture();
  prefetch();
  await vi.advanceTimersByTimeAsync(370);
  for (const call of calls) call.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(2);
  await Promise.all(behind);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [370, 2, 20, 0, -1], "error",
  );
  expect(vi.getTimerCount()).toBe(0);
});

test("two late callers can recover from a stuck prediction on one fresh call", async () => {
  const { prefetch, get, behind, calls, measure, cache, timing } = fixture();
  const started = Date.now();
  prefetch();
  await vi.advanceTimersByTimeAsync(2_800);
  const a = get();
  const b = get();
  await vi.advanceTimersByTimeAsync(200);
  await Promise.all(behind);
  expect(calls).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(15);
  calls[2]!.resolve(table("current"));
  expect((await a).version).toBe("current");
  expect(await b).toBe(await a);
  expect(measure.mock.calls).toEqual([
    ["rule_snapshot.root_ms", [3_000, 2, 2_650, 1, 200], "renewal-timeout"],
    ["rule_snapshot.root_ms", [15, 1, -1, 1, 215], "reread"],
  ]);
  expect(timing).toEqual([
    [4, started, -1, 0, 0, -1, 0, -1, -1, 0],
    [5, started + 3_000, -1, 0, 1, 0, 2, -1, -1, 0],
  ]);
  calls[0]!.resolve(table("stale"));
  await vi.advanceTimersByTimeAsync(1);
  expect(cache.held("/")).toBe(await a);
  expect(vi.getTimerCount()).toBe(0);
});

test("prefetch respects live leases, conditional versions and refused replies", async () => {
  const { prefetch, get, behind, read, calls, cache } = fixture();
  cache.put("/", table("known"), Date.now());
  prefetch();
  expect(calls).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS / 2);
  prefetch();
  expect((await get()).version).toBe("known");
  expect(read).toHaveBeenCalledExactlyOnceWith("known");
  calls[0]!.resolve({ version: "known" });
  await Promise.all(behind);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS);
  prefetch();
  const waiting = get().catch((error: unknown) => error);
  expect(read).toHaveBeenLastCalledWith("known");
  calls[1]!.reject(codedError("FORBIDDEN", "denied"));
  expect(await waiting).toMatchObject({ code: "FORBIDDEN" });
  await Promise.all(behind);
  expect(calls).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("a prefetch does not take over a foreground read or extend its deadline", async () => {
  const { get, prefetch, calls, behind, measure } = fixture();
  const demand = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(2_900);
  prefetch();
  expect(behind).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(100);
  expect(await demand).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(3);
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.root_ms", [3_000, 3, 2_650, 1, 3_000], "deadline",
  );
});

test.each([0, 349, 351, 1349, 2101, 3001])(
  "joining a prediction at %i ms never spends two foreground budgets",
  async (age) => {
    const { prefetch, get, calls, behind, measure } = fixture();
    prefetch();
    await vi.advanceTimersByTimeAsync(age);
    const failed = () => get().catch((error: unknown) => error);
    const a = failed();
    const b = failed();
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(behind);
    for (const failure of await Promise.all([a, b]))
      expect(failure).toMatchObject({ code: "UNAVAILABLE" });
    const last = measure.mock.calls.at(-1)!;
    expect(last[2]).toBe("deadline");
    expect(last[1][3]).toBe(1);
    expect(last[1][4]).toBeLessThanOrEqual(3_000);
    expect(calls).toHaveLength(age > 3_000 ? 5 : 3);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a prediction made outside an input lock cannot hold up the two readers inside", async () => {
  const cache = new RuleSnapshotCache();
  const scope = { blockConcurrencyWhile: <T>(work: () => Promise<T>) => work() };
  const outside = rpc();
  const behind: Promise<unknown>[] = [];
  const measure = vi.fn();
  cache.prefetchRoot(scope, () => outside.promise, (p) => behind.push(p));
  await vi.advanceTimersByTimeAsync(10);
  const inside = vi.fn(async () => table("current"));
  await cache.withInputLock(scope, measure, async () => {
    const read = () => cache.get("/", scope, inside);
    expect((await Promise.all([read(), read()])).map((s) => s.version)).toEqual(["current", "current"]);
  });
  outside.resolve(table("old"));
  await Promise.all(behind);
  expect(inside).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.lock_detached", [1, 1, 0]);
  expect(cache.held("/")?.version).toBe("current");
  expect(vi.getTimerCount()).toBe(0);
});

test("a late join on a background stall gets one shared foreground deadline", async () => {
  const { cache, get, calls, behind } = fixture();
  cache.put("/", table("old"), Date.now() - SNAPSHOT_TTL_MS / 2);
  await get();
  await vi.advanceTimersByTimeAsync(2_999);
  const waiting = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(1);
  await Promise.all(behind);
  expect(calls).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(2_998);
  const joined = get().catch((e: unknown) => e);
  expect(calls[2]!.dispose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  for (const failure of await Promise.all([waiting, joined]))
    expect(failure).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(3);
  for (const call of calls) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a joined renewal that has reported overload never makes an extra call", async () => {
  const { cache, get, calls, behind } = fixture();
  cache.put("/", table("old"), Date.now() - SNAPSHOT_TTL_MS / 2);
  await get();
  await vi.advanceTimersByTimeAsync(2_500);
  calls[1]!.reject(new Error("object is overloaded"));
  const waiting = get().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(500);
  await Promise.all(behind);
  expect(calls).toHaveLength(2);
  expect(await waiting).toMatchObject({ code: "UNAVAILABLE" });
  expect(vi.getTimerCount()).toBe(0);
});

test("a late timer and a disconnect cannot spend the last half second on extra calls", async () => {
  const { get, calls } = fixture();
  const waiting = get().catch((e: unknown) => e);
  vi.setSystemTime(Date.now() + 2_200);
  await vi.advanceTimersByTimeAsync(350);
  expect(calls).toHaveLength(1);
  calls[0]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(450);
  expect(calls).toHaveLength(1);
  expect(await waiting).toMatchObject({ code: "UNAVAILABLE" });
  expect(vi.getTimerCount()).toBe(0);
});

test("a single short lease leaves room for an effective retry after a disconnect", async () => {
  const { get, calls, measure } = fixture();
  const waiting = get();
  // The event loop wakes on the first reply before the hedge timer can run.
  vi.setSystemTime(Date.now() + 1_100);
  calls[0]!.resolve(table("short", UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(2);
  const joined = get();
  calls[1]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveLength(3);
  calls[2]!.resolve(table("live"));
  const current = await waiting;
  expect(current.version).toBe("live");
  expect(await joined).toBe(current);
  expect(measure.mock.calls.map(([, row]) => row[1])).toEqual([1, 2]);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["Network connection lost", "reset because its code was updated"])(
  "a late prediction with two failed stubs can spend the remaining foreground send on %s",
  async (reason) => {
    const { get, prefetch, calls, behind, measure, cache } = fixture();
    prefetch();
    await vi.advanceTimersByTimeAsync(2_750);
    expect(calls).toHaveLength(2);
    const pair = Promise.all([get(), get()]).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(50);
    for (const call of [...calls]) call.reject(new Error(reason));
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all(behind);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(14);
    calls[2]!.resolve(table("fresh"));
    const current = await pair;
    expect(current).toMatchObject([{ version: "fresh" }, { version: "fresh" }]);
    expect(cache.held("/")?.version).toBe("fresh");
    expect(measure.mock.calls.map(([, row]) => [row[1], row[4]])).toEqual([[2, 50], [1, 65]]);
    expect(measure.mock.calls.map(([, , outcome]) => outcome)).toEqual(["renewal-disconnect", "reread"]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each([new Error("object is overloaded"), codedError("FORBIDDEN", "refused"), new Error("bad owner")])(
  "a competing disconnect near renewal expiry cannot retry %s",
  async (failure) => {
    const { get, prefetch, calls, behind } = fixture();
    prefetch();
    await vi.advanceTimersByTimeAsync(2_750);
    const wait = get().catch((error: unknown) => error);
    calls[0]!.reject(failure);
    calls[1]!.reject(new Error("Network connection lost"));
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all(behind);
    expect(calls).toHaveLength(2);
    expect(await wait).toBeInstanceOf(Error);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a short unpublished lease and a failed reread share the cold lookup limit", async () => {
  const { get, calls } = fixture();
  const answer = get().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(1_100);
  calls[0]!.resolve(table("short", UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS));
  await vi.advanceTimersByTimeAsync(0);
  expect(calls).toHaveLength(3);
  calls[2]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(1_900);
  expect(calls).toHaveLength(3);
  expect(await answer).toMatchObject({ code: "UNAVAILABLE" });
  expect(vi.getTimerCount()).toBe(0);
});

test.each([false, true])("no fresh read after the last send arrives expired, predicted %s", async (ahead) => {
  const { prefetch, get, calls, behind, cache } = fixture();
  if (ahead) {
    prefetch();
    await vi.advanceTimersByTimeAsync(2_800);
  }
  const answer = get().catch((error: unknown) => error);
  if (ahead) {
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all(behind);
    calls[2]!.reject(new Error("Network connection lost"));
    await vi.advanceTimersByTimeAsync(1_100);
  } else await vi.advanceTimersByTimeAsync(2_160);
  const limit = ahead ? 4 : 3;
  expect(calls).toHaveLength(limit);
  calls[limit - 1]!.resolve(table("short", UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await answer).toMatchObject({ code: "UNAVAILABLE" });
  expect(calls).toHaveLength(limit);
  expect(cache.held("/")!.expiresAt).toBeLessThan(Date.now());
  expect(vi.getTimerCount()).toBe(0);
});

test.each([false, true])("all readers inherit one fresh disconnect retry, offline %s", async (offline) => {
  const { prefetch, get, calls, behind, cache } = fixture();
  prefetch();
  await vi.advanceTimersByTimeAsync(2_750);
  const answered = () => get().then(s => s.version, e => e.code);
  const waiting = Array.from({ length: 24 }, answered);
  await vi.advanceTimersByTimeAsync(240);
  waiting.push(...Array.from({ length: 23 }, answered));
  await vi.advanceTimersByTimeAsync(10);
  await Promise.all(behind);
  expect(calls).toHaveLength(3);
  waiting.push(answered());
  calls[2]!.reject(new Error("Network connection lost"));
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveLength(4);
  if (offline) calls[3]!.reject(new Error("Network connection lost"));
  else calls[3]!.resolve(table("current"));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(await Promise.all(waiting)).toEqual(Array(48).fill(offline ? "UNAVAILABLE" : "current"));
  expect(calls).toHaveLength(4);
  for (const call of calls.slice(0, 2)) call.resolve(table("late"));
  await vi.advanceTimersByTimeAsync(1);
  expect(cache.held("/")?.version).toEqual(offline ? undefined : "current");
  expect(vi.getTimerCount()).toBe(0);
});

function relayFixture() {
  const base = fixture();
  const relay = vi.fn((version: string | undefined, _at: number) => base.read(version));
  Object.assign(base.read, { relay });
  return { ...base, relay };
}

test.each([false, true])(
  "only the existing slow foreground hedge takes the relay, cached=%s",
  async (cached) => {
    const { cache, calls, get, relay, measure } = relayFixture();
    const start = Date.now();
    if (cached) cache.put("/", table("old"), start - SNAPSHOT_TTL_MS);
    const waiting = Promise.all(Array.from({ length: 48 }, () => get()));
    await vi.advanceTimersByTimeAsync(349);
    expect(calls).toHaveLength(1);
    expect(relay).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(relay).toHaveBeenCalledExactlyOnceWith(cached ? "old" : undefined, start);
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(cached ? { version: "old" } : table("new"));
    const answers = await waiting;
    expect(answers.every((x) => x === answers[0])).toBe(true);
    expect(answers[0]).toMatchObject({
      version: cached ? "old" : "new", readAt: start, expiresAt: start + SNAPSHOT_TTL_MS,
    });
    expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.root_ms", [350, 2, 0, 1, 350], "hedge");
    expect(calls[0]!.dispose).toHaveBeenCalledOnce();
    calls[0]!.resolve(table("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await get()).toBe(answers[0]);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a relayed reply cannot extend a short lease or hold the remaining direct send", async () => {
  const { calls, get, relay, measure } = relayFixture();
  const at = Date.now();
  const waiting = get();
  await vi.advanceTimersByTimeAsync(1_010);
  calls[1]!.resolve(table("short", UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS));
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveLength(3);
  calls[2]!.resolve(table("current"));
  expect(await waiting).toMatchObject({ version: "current", readAt: at + 1010 });
  expect(relay).toHaveBeenCalledOnce();
  expect(measure.mock.calls.map(([, , label]) => label)).toEqual(["expired", "reread"]);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["overload", "refused", "disconnected", "no-reply", "late"])(
  "a %s relay preserves the direct send budget and cannot revive the old table",
  async (mode) => {
    const { calls, cache, get, relay } = relayFixture();
    const start = Date.now();
    cache.put("/", table("old"), start - SNAPSHOT_TTL_MS);
    const waiting = get().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(360);
    if (mode === "refused") calls[1]!.reject(codedError("FORBIDDEN", "denied"));
    if (mode === "overload") calls[1]!.reject(new Error("object is overloaded"));
    if (mode === "disconnected") calls[1]!.reject(new Error("Network connection lost"));
    if (mode === "late") calls[0]!.resolve(table("direct"));
    await vi.advanceTimersByTimeAsync(1_740);
    const third = mode === "disconnected" || mode === "no-reply";
    expect(calls).toHaveLength(third ? 3 : 2);
    expect(relay).toHaveBeenCalledExactlyOnceWith("old", start);
    if (mode === "disconnected") calls[2]!.resolve(table("direct"));
    await vi.advanceTimersByTimeAsync(900);
    const won = mode === "disconnected" || mode === "late";
    expect(await waiting).toMatchObject(
      won ? { version: "direct" } : { code: mode === "refused" ? "FORBIDDEN" : "UNAVAILABLE" },
    );
    if (mode === "no-reply" || mode === "late") {
      expect(calls[1]!.dispose).toHaveBeenCalledOnce();
      const done = vi.fn();
      calls[1]!.resolve({ ...table("late"), ...{ [Symbol.dispose]: done } });
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledOnce();
    }
    expect(cache.held("/")?.version).toBe(won ? "direct" : "old");
    if (!won) expect(cache.held("/")?.expiresAt).toBe(start);
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each(["background", "joined", "disconnect", "decode"])(
  "the %s case relays only a hedge with a waiting foreground reader",
  async (mode) => {
    const { calls, cache, get, relay, prefetch, behind } = relayFixture();
    const background = mode === "background" || mode === "joined";
    if (background) prefetch();
    const waiting = background ? undefined : get();
    if (mode === "disconnect") calls[0]!.reject(new Error("Network connection lost"));
    if (mode === "decode")
      calls[0]!.resolve({ version: "bad", packed: { data: new Uint8Array(), bytes: -1 } });
    await vi.advanceTimersByTimeAsync(300);
    const joined = mode === "joined" ? get() : undefined;
    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toHaveLength(2);
    expect(relay).toHaveBeenCalledTimes(mode === "joined" ? 1 : 0);
    calls[1]!.resolve(table("ready"));
    await Promise.all([waiting, joined, ...behind]);
    expect(cache.held("/")?.version).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  },
);

const depthLimit =
  "Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times.";

test.each(["first wins", "no reply", "late refusal", "synchronous"])(
  "a relay at the platform depth limit spends no more sends and respects the first reply, %s",
  async (mode) => {
    const { cache, calls, relay, get, measure } = relayFixture();
    const synchronous = mode === "synchronous";
    if (synchronous) relay.mockImplementationOnce(() => { throw new Error(depthLimit); });
    const pending = Promise.all(Array.from({ length: 48 }, () => get())).then(
      (list) => list.every((x) => x.version === "ready"),
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(350);
    if (!synchronous) calls[1]!.reject(new Error(depthLimit));
    await vi.advanceTimersByTimeAsync(300);
    if (mode === "late refusal") calls[0]!.reject(codedError("FORBIDDEN", "denied"));
    else if (mode !== "no reply") calls[0]!.resolve(table("ready"));
    await vi.advanceTimersByTimeAsync(2_350);
    const label = mode === "late refusal" ? "error" : mode === "no reply" ? "deadline" : "original";
    if (label === "original") expect(await pending).toBe(true);
    else expect(await pending).toMatchObject({ code: label === "error" ? "FORBIDDEN" : "UNAVAILABLE" });
    expect(measure.mock.calls.map(([, , name]) => name)).toEqual([label]);
    expect(cache.held("/")?.version).toBe(label === "original" ? "ready" : undefined);
    expect(calls).toHaveLength(synchronous ? 1 : 2);
    expect(relay).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  },
);

test.each(["first", "coded", "other"])("an unrelated %s failure still rejects promptly", async (mode) => {
  const { calls, get, relay } = relayFixture();
  const error = mode === "coded" ? codedError("FORBIDDEN", depthLimit) :
    new Error(mode === "other" ? "unexpected error" : depthLimit);
  const pending = get().catch((e: unknown) => e);
  if (mode !== "first") await vi.advanceTimersByTimeAsync(350);
  calls.at(-1)!.reject(error);
  await vi.advanceTimersByTimeAsync(0);
  expect(await pending).toBe(error);
  expect(relay).toHaveBeenCalledTimes(Number(mode !== "first"));
  expect(vi.getTimerCount()).toBe(0);
});

test("only a new wake prediction exposes its precise send mark to the write observer", async () => {
  const cache = new RuleSnapshotCache();
  const scope = {};
  const call = rpc();
  const mark = Date.now();
  const measure = vi.fn();
  const pending: Promise<unknown>[] = [];
  const order: string[] = [];
  const read = Object.assign(() => {
    order.push("send");
    return call.promise;
  }, { syncWrites: async () => { order.push("observe"); } });
  const predict = () => cache.prefetchRoot(scope, read, p => pending.push(p), measure, "wake");
  expect(predict()).toBe(mark);
  order.push("write");
  expect(order).toEqual(["send", "observe", "write"]);
  expect(predict()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(4);
  const readers = Promise.all([cache.get("/", scope, read), cache.get("/", scope, read)]);
  expect(predict()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(18);
  call.resolve(table());
  const [first, next] = await readers;
  await Promise.all(pending);
  expect(first).toBe(next);
  expect(first.expiresAt).toBe(mark + SNAPSHOT_TTL_MS);
  expect(measure).toHaveBeenCalledOnce();
  const [name, values, outcome, , sends, waiters] = measure.mock.calls[0]!;
  expect({ name, outcome, sends, waiters }).toEqual({
    name: "rule_snapshot.root_ms", outcome: "single", sends: 1, waiters: 2,
  });
  expect(values.slice(0, 7)).toEqual([22, 1, -1, 1, 18, 7, mark]);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS - 23);
  expect(predict()).toBeUndefined();
  expect(order).toHaveLength(3);
});

test("an expired table is eligible for a wake without granting it a fresh lease", async () => {
  const cache = new RuleSnapshotCache();
  const scope = {};
  const mark = Date.now();
  cache.put("/", table("old"), mark - SNAPSHOT_TTL_MS);
  const call = rpc();
  const read = vi.fn((_version?: string) => call.promise);
  const pending: Promise<unknown>[] = [];
  expect(cache.prefetchRoot(scope, read, p => pending.push(p), undefined, "wake")).toBe(mark);
  expect(read).toHaveBeenCalledExactlyOnceWith("old");
  await vi.advanceTimersByTimeAsync(19);
  expect(cache.held("/")?.expiresAt).toBe(mark);
  call.resolve(table("new"));
  await Promise.all(pending);
  expect(cache.held("/")).toMatchObject({ version: "new", expiresAt: mark + SNAPSHOT_TTL_MS });
});

test("a slow sibling owner gets one fresh stub for all readers with the original lease clock", async () => {
  const { cache, calls, get, measure, read } = fixture("/repos/demo");
  const at = Date.now();
  cache.put("/repos/demo", table(), at - SNAPSHOT_TTL_MS);
  const waiters = Array.from({ length: 48 }, () => get());
  await vi.advanceTimersByTimeAsync(749);
  expect(calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(calls).toHaveLength(2);
  expect(read.mock.calls).toEqual([["first"], ["first"]]);
  await vi.advanceTimersByTimeAsync(39);
  calls[1]!.resolve({ version: "first", ttlMs: SNAPSHOT_TTL_MS });
  const results = await Promise.all(waiters);
  expect(new Set(results).size).toBe(1);
  expect(results[0]).toMatchObject({ version: "first", readAt: at, expiresAt: at + SNAPSHOT_TTL_MS });
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.context_ms", [789, 2, 39, 1, 789], "hedge");
  expect(calls[0]!.dispose).toHaveBeenCalledTimes(1);
  calls[0]!.resolve(table("late"));
  await vi.advanceTimersByTimeAsync(10);
  expect(cache.held("/repos/demo")).toBe(results[0]);
  expect(vi.getTimerCount()).toBe(0);
});

test("a non-root owner cannot restart the full wait or install any result after its last deadline", async () => {
  const { cache, calls, get, measure } = fixture("/agent");
  const waiting = Promise.all(Array.from({ length: 48 }, () => get().catch((x: unknown) => x)));
  await vi.advanceTimersByTimeAsync(2100);
  expect(calls).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(2900);
  const outcomes = await waiting;
  expect(outcomes.every((e) => (e as { code: string }).code === "UNAVAILABLE")).toBe(true);
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.context_ms", [5000, 3, 4250, 1, 5000], "deadline");
  for (const call of calls) {
    expect(call.dispose).toHaveBeenCalledTimes(1);
    call.resolve(table("late"));
  }
  await vi.advanceTimersByTimeAsync(4);
  expect(cache.held("/agent")).toBeUndefined();
  const fresh = get();
  expect(calls).toHaveLength(4);
  calls[3]!.resolve(table("fresh"));
  expect(await fresh).toMatchObject({ version: "fresh" });
  expect(vi.getTimerCount()).toBe(0);
});

test("a slow but live context reply after three seconds still wins", async () => {
  const { get, calls } = fixture("/child");
  const waiting = get();
  await vi.advanceTimersByTimeAsync(3654);
  calls[0]!.resolve(table("slow"));
  expect(await waiting).toMatchObject({ version: "slow" });
  expect(calls).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});

test("an unrelated owner cannot consume the root's hedge slot or return the root table", async () => {
  const cache = new RuleSnapshotCache();
  const ctx = {};
  const child = [rpc(), rpc()];
  const root = [rpc(), rpc()];
  let c = 0;
  let r = 0;
  const here = cache.get("/child", ctx, () => child[c++]!.promise);
  await vi.advanceTimersByTimeAsync(400);
  const there = cache.get("/", ctx, () => root[r++]!.promise);
  await vi.advanceTimersByTimeAsync(350);
  expect([c, r]).toEqual([2, 2]);
  child[1]!.resolve(table("here"));
  root[1]!.resolve(table("there"));
  expect((await here).version).toBe("here");
  expect((await there).version).toBe("there");
  expect(vi.getTimerCount()).toBe(0);
});

test("ordinary non-root renewals do not hedge without demand", async () => {
  const { get, cache, calls, behind, measure } = fixture("/worker");
  cache.put("/worker", table(), Date.now() - 2700);
  expect((await get()).version).toBe("first");
  await vi.advanceTimersByTimeAsync(2000);
  expect(calls).toHaveLength(1);
  calls[0]!.resolve(table("renewed"));
  await Promise.all(behind);
  expect(cache.held("/worker")?.version).toBe("renewed");
  expect(measure).toHaveBeenCalledExactlyOnceWith("rule_snapshot.context_ms", [2000, 1, -1, 0, -1], "single");
  expect(vi.getTimerCount()).toBe(0);
});

test("an application refusal on the non-root hedge does not retry or trust a later success", async () => {
  const { get, cache, calls } = fixture("/child");
  const refused = get().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(750);
  calls[1]!.reject(codedError("REFUSED", "no"));
  expect(await refused).toMatchObject({ code: "REFUSED" });
  calls[0]!.resolve(table("late"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls).toHaveLength(2);
  expect(cache.held("/child")).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

test("slow sibling calls share completed snapshots across scopes, never live requests", async () => {
  const { calls, get } = fixture("/agents/sample");
  const waiting = Promise.all(Array.from({ length: 48 }, () => get({})));
  await vi.advanceTimersByTimeAsync(750);
  expect(calls).toHaveLength(49);
  calls[48]!.resolve(table("sibling"));
  await vi.advanceTimersByTimeAsync(50);
  const results = await waiting;
  expect(new Set(results).size).toBe(1);
  expect(results[0]?.version).toBe("sibling");
  expect(calls).toHaveLength(49);
  for (const call of calls.slice(0, 48)) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a saturated group of distinct owners has a bounded extra call rate", async () => {
  const cache = new RuleSnapshotCache();
  const ctx = {};
  const calls: ReturnType<typeof rpc>[] = [];
  const results = Promise.all(Array.from({ length: 48 }, (_, i) =>
    cache.get("/sibling/" + i, ctx, () => {
      const call = rpc();
      calls.push(call);
      return call.promise;
    }).catch((e: unknown) => e),
  ));
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls.length).toBeGreaterThan(48);
  // 48 originals plus at most one extra every 50 ms from 750 through 4500 ms.
  expect(calls.length).toBeLessThanOrEqual(48 + 76);
  expect((await results).every((e) => (e as { code: string }).code === "UNAVAILABLE")).toBe(true);
  for (const call of calls) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a non-root lookup joining an old renewal can retry without resetting the foreground clock", async () => {
  const { cache, get, calls, measure, behind } = fixture("/agent");
  cache.put("/agent", table(), Date.now() - 3000);
  expect((await get()).version).toBe("first");
  await vi.advanceTimersByTimeAsync(4900);
  const foreground = Promise.all([get(), get()]);
  await vi.advanceTimersByTimeAsync(100);
  expect(calls).toHaveLength(2);
  calls[1]!.resolve(table("fresh"));
  const [a, b] = await foreground;
  await Promise.all(behind);
  expect(a).toBe(b);
  expect(a.version).toBe("fresh");
  expect(measure).toHaveBeenCalledWith("rule_snapshot.context_ms", [5000, 1, -1, 1, 100], "renewal-timeout");
  expect(calls[0]!.dispose).toHaveBeenCalledTimes(1);
  calls[0]!.resolve(table("old"));
  await vi.advanceTimersByTimeAsync(15);
  expect(cache.held("/agent")).toBe(a);
  expect(vi.getTimerCount()).toBe(0);
});

test("overload from a child is final even with 48 local readers", async () => {
  const { calls, get } = fixture("/agent");
  const result = Promise.all(Array.from({ length: 48 }, () => get().catch((e: unknown) => e)));
  calls[0]!.reject(new Error("object is overloaded"));
  expect((await result).every((e) => (e as { code: string }).code === "UNAVAILABLE")).toBe(true);
  await vi.advanceTimersByTimeAsync(5100);
  expect(calls).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("one slow read on each of 48 independent owners does not strand the last ones", async () => {
  const cache = new RuleSnapshotCache();
  const ctx = {};
  const first = Array.from({ length: 48 }, () => rpc());
  const starts: number[] = [];
  const counts = first.map(() => 0);
  const results = Promise.allSettled(first.map((call, i) =>
    cache.get("/batch/" + i, ctx, () => {
      counts[i]!++;
      if (counts[i] === 1) return call.promise;
      starts.push(Date.now());
      return Promise.resolve(table("fresh-" + i));
    }),
  ));
  await vi.advanceTimersByTimeAsync(5000);
  expect(starts).toHaveLength(48);
  for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(50);
  expect(await results).toMatchObject(first.map((_, i) => ({
    status: "fulfilled", value: { version: "fresh-" + i },
  })));
  for (const call of first) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("the global context allowance cannot concentrate on one overloaded owner", async () => {
  const { calls, get } = fixture("/one");
  const waiting = Promise.allSettled(Array.from({ length: 48 }, () => get({})));
  await vi.advanceTimersByTimeAsync(749);
  expect(calls).toHaveLength(48);
  await vi.advanceTimersByTimeAsync(4251);
  // Extra sends at 750, 1100, ... 4250. The final 500 ms are reserved for replies.
  expect(calls).toHaveLength(48 + 11);
  expect((await waiting).every((result) => result.status === "rejected")).toBe(true);
  for (const call of calls) expect(call.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a slow background root read does not steal the hedge slot from a waiting foreground reader", async () => {
  const { cache, calls, get, prefetch, behind, measure } = fixture();
  prefetch();
  await vi.advanceTimersByTimeAsync(10);
  const foreground = get({});
  await vi.advanceTimersByTimeAsync(340);
  // At 350 ms the background read yields while foreground demand is active.
  expect(calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(10);
  // At 360 ms the foreground reader gets its hedge immediately without waiting another 350 ms.
  expect(calls).toHaveLength(3);
  calls[2]!.resolve(table("current"));
  expect((await foreground).version).toBe("current");
  await vi.advanceTimersByTimeAsync(50);
  await Promise.all(behind);
  expect(calls).toHaveLength(3);
  expect(cache.held("/")?.version).toBe("current");
  expect(measure.mock.calls.map(([, values, outcome]) => [values[4], outcome])).toEqual([
    [350, "hedge"],
    [-1, "reused"],
  ]);
  expect(calls[0]!.dispose).toHaveBeenCalledTimes(1);
  expect(calls[1]!.dispose).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a deferred background root read can hedge once foreground demand settles without an answer", async () => {
  const { calls, get, prefetch, behind } = fixture();
  prefetch();
  await vi.advanceTimersByTimeAsync(10);
  const refused = get({}).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(340);
  expect(calls).toHaveLength(2);
  calls[1]!.reject(codedError("FORBIDDEN", "denied"));
  expect(await refused).toMatchObject({ code: "FORBIDDEN" });
  await vi.advanceTimersByTimeAsync(50);
  expect(calls).toHaveLength(3);
  calls[2]!.resolve(table("recovered"));
  await Promise.all(behind);
  expect(vi.getTimerCount()).toBe(0);
});

test.each(["disconnect", "bad-reply", "near-deadline"])(
  "a %s retry reuses a live snapshot completed by another scope without sending another RPC",
  async (mode) => {
    const { cache, calls, get, measure } = fixture();
    const start = Date.now();
    const a = get();
    if (mode === "near-deadline") {
      await vi.advanceTimersByTimeAsync(2_550);
      expect(calls).toHaveLength(3);
      const b = get({});
      await vi.advanceTimersByTimeAsync(10);
      calls[3]!.resolve(table("peer"));
      const peer = await b;
      await vi.advanceTimersByTimeAsync(10);
      for (const call of calls.slice(0, 3)) call.reject(new Error("Network connection lost"));
      await vi.advanceTimersByTimeAsync(0);
      const answer = await a;
      expect(answer).toBe(peer);
      expect(answer.readAt).toBe(start + 2_550);
      expect(cache.held("/")).toBe(peer);
      expect(calls).toHaveLength(4);
      expect(measure).toHaveBeenLastCalledWith(
        "rule_snapshot.root_ms",
        [2_570, 3, 2_220, 1, 2_570],
        "reused",
      );
      expect(vi.getTimerCount()).toBe(0);
      return;
    }
    const b = get({});
    await vi.advanceTimersByTimeAsync(80);
    calls[1]!.resolve(table("peer"));
    const peer = await b;
    await vi.advanceTimersByTimeAsync(10);
    if (mode === "bad-reply")
      calls[0]!.resolve({ version: "bad", packed: { data: new Uint8Array(), bytes: -1 } });
    else calls[0]!.reject(new Error("Network connection lost"));
    await vi.advanceTimersByTimeAsync(0);
    const answer = await a;
    expect(answer).toBe(peer);
    expect(answer.readAt).toBe(start);
    expect(cache.held("/")).toBe(peer);
    expect(calls).toHaveLength(2);
    expect(measure).toHaveBeenLastCalledWith(
      "rule_snapshot.root_ms",
      [90, 1, -1, 1, 90],
      "reused",
    );
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("a locked object's depth-limited relay leaves its scheduled direct rescue available", async () => {
  const { get, calls, read, relay } = relayFixture();
  Object.assign(read, { syncWrites: async () => {} });
  const pending = get();
  await vi.advanceTimersByTimeAsync(350);
  calls[1]!.reject(new Error(depthLimit));
  await vi.advanceTimersByTimeAsync(1_700);
  expect(calls).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(calls).toHaveLength(3);
  expect(relay).toHaveBeenCalledOnce();
  calls[2]!.resolve(table("rescued"));
  expect((await pending).version).toBe("rescued");
  expect(vi.getTimerCount()).toBe(0);
});
