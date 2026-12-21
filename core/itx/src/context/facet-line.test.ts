// A facet's calls of a sibling go on the line that the room lent, and through the room once it
// fails.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ItxExpression } from "iterate/expression";
import { codedError } from "iterate/lib";
import { defineItxHost } from "../host.ts";
import { linedFacetHandle } from "./facet-line.ts";
import { implicitRootsAt, leftToTheBuiltIn } from "./itx-expression-rewriting.ts";

defineItxHost({ firstPartyFacets: {} });
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

type TestLent = Parameters<typeof linedFacetHandle>[0];

function fixture(options?: {
  onCall?: (n: number, arg: unknown) => Promise<unknown> | void;
  renew?: () => Promise<TestLent | undefined>;
  readAt?: number;
}) {
  const sent: string[] = [];
  let leases = 0;
  let renewCalls = 0;
  const lent = (n = ++leases): TestLent => ({
    lease: {
      line: {
        call: async (_cause, steps) => {
          const arg = Array.isArray(steps[0]) ? steps[0][1] : undefined;
          if (!options?.onCall && arg === "boom") throw new Error("the hub restarted");
          sent.push(`line ${n}`);
          if (options?.onCall) return await options.onCall(n, arg);
        },
      },
      ttlMs: 5_000,
    },
    release: () => void sent.push(`released ${n}`),
  });
  const handle = linedFacetHandle(lent(), {
    readAt: options?.readAt ?? Date.now(),
    viaRoom: async (steps) => void sent.push(`room ${JSON.stringify(steps)}`),
    viaLine: (line, steps) => line.call(undefined, steps),
    renew: () => {
      renewCalls += 1;
      return options?.renew ? options.renew() : Promise.resolve(lent());
    },
  });
  return { handle, sent, lent, renewCalls: () => renewCalls };
}

test("a method call goes on the line, which the room renews after half its lease", async () => {
  const { handle, sent } = fixture();
  await handle.invoke([["speak", 1]]);
  await handle.invoke([["fetch", "https://hub.invalid/"]]);
  vi.advanceTimersByTime(2_500);
  await handle.invoke([["speak", 2]]);
  await handle.invoke([["speak", 3]]);
  await expect(handle.invoke([["speak", "boom"]])).rejects.toThrow("the hub restarted");
  await handle.invoke([["speak", 4]]);
  expect(sent).toEqual([
    "line 1",
    'room [["fetch","https://hub.invalid/"]]',
    "line 1",
    "released 1",
    "line 2",
    "released 2",
    'room [["speak",4]]',
  ]);
});

test("stale call failure does not drop a renewed lease", async () => {
  const slow = Promise.withResolvers<void>();
  const renewal = Promise.withResolvers<TestLent | undefined>();
  const err = new Error("stale line 1 broke");
  const { handle, sent, lent } = fixture({
    onCall: (_n, arg) => (arg === "slow" ? slow.promise : undefined),
    renew: () => renewal.promise,
  });
  vi.advanceTimersByTime(2_500);
  const call = handle.invoke([["speak", "slow"]]);
  renewal.resolve(lent());
  await renewal.promise;
  slow.reject(err);
  await expect(call).rejects.toBe(err);
  await handle.invoke([["speak", "after"]]);
  await handle.invoke([["fetch", "https://hub.invalid/"]]);
  await handle.invoke(["prop"]);
  expect(sent).toEqual(["line 1", "released 1", "line 2", 'room [["fetch","https://hub.invalid/"]]', 'room ["prop"]']);
});

test("disposal stops renewal, releases a late renewal once, and blocks all routes", async () => {
  const slow = Promise.withResolvers<void>();
  const renewal = Promise.withResolvers<TestLent | undefined>();
  const err = new Error("aborted in flight");
  const { handle, sent, lent, renewCalls } = fixture({
    onCall: (_n, arg) => (arg === "slow" ? slow.promise : undefined),
    renew: () => renewal.promise,
  });
  vi.advanceTimersByTime(2_500);
  const call = handle.invoke([["speak", "slow"]]);
  handle[Symbol.dispose]();
  handle[Symbol.dispose]();
  renewal.resolve(lent());
  await renewal.promise;
  expect(sent).toEqual(["line 1", "released 1", "released 2"]);
  slow.reject(err);
  await expect(call).rejects.toBe(err);
  vi.advanceTimersByTime(10_000);
  const blocked: ItxExpression[] = [[["speak", 1]], [["fetch", "https://hub.invalid/"]], [["snapshot"]], ["prop"]];
  for (const steps of blocked) await expect(handle.invoke(steps)).rejects.toThrow();
  expect(renewCalls()).toBe(1);
  expect(sent).toEqual(["line 1", "released 1", "released 2"]);
});

test("ordinary failure and expiry fall back to the room without blocking renewal", async () => {
  const hanging = Promise.withResolvers<void>();
  const failErr = new Error("transient drop");
  const expiredErr = new Error("expired in flight");
  const { handle, sent } = fixture({
    onCall: (_n, arg) => {
      if (arg === "fail") return Promise.reject(failErr);
      if (arg === "hang") return hanging.promise;
    },
  });
  await expect(handle.invoke([["speak", "fail"]])).rejects.toBe(failErr);
  await handle.invoke([["speak", "room-now"]]);
  vi.advanceTimersByTime(2_500);
  await handle.invoke([["speak", "renew"]]);
  await handle.invoke([["speak", "on-2"]]);
  const call = handle.invoke([["speak", "hang"]]);
  vi.advanceTimersByTime(5_000);
  hanging.reject(expiredErr);
  await expect(call).rejects.toBe(expiredErr);
  await handle.invoke([["speak", "after-expiry"]]);
  await handle.invoke([["speak", "on-3"]]);
  expect(sent).toEqual([
    "line 1", "released 1", 'room [["speak","room-now"]]', 'room [["speak","renew"]]',
    "line 2", "line 2", "released 2", 'room [["speak","after-expiry"]]', "line 3",
  ]);
});

test("direct rejection normalizes raw platform errors and preserves ordinary or coded errors", async () => {
  const ordinary = new Error("ordinary failure");
  const coded = codedError("INVALID_INPUT", "Durable Object reset because its code was updated.");
  let nextError: unknown = new Error("Durable Object reset because its code was updated.");
  const { handle, sent } = fixture({ onCall: () => Promise.reject(nextError) });
  await expect(handle.invoke([["speak", 1]])).rejects.toMatchObject({ code: "UNAVAILABLE", data: { kind: "deploy-reset" } });
  await handle.invoke([["speak", 2]]);
  for (const preserved of [ordinary, coded]) {
    vi.advanceTimersByTime(2_500);
    await handle.invoke([["speak", "renew"]]);
    nextError = preserved;
    await expect(handle.invoke([["speak", "err"]])).rejects.toBe(preserved);
  }
  expect(sent).toEqual([
    "line 1", "released 1", 'room [["speak",2]]', 'room [["speak","renew"]]',
    "line 2", "released 2", 'room [["speak","renew"]]', "line 3", "released 3",
  ]);
});

test("late arrival is released once and overdue lease never dispatches before timer fires", async () => {
  const stale = fixture({ readAt: Date.now() - 5_000 });
  expect(stale.sent).toEqual(["released 1"]);
  await stale.handle.invoke([["speak", "cold"]]);
  await stale.handle.invoke([["speak", "warm"]]);
  expect(stale.sent).toEqual(["released 1", 'room [["speak","cold"]]', "line 2"]);
  stale.handle[Symbol.dispose]();

  const renewal = Promise.withResolvers<TestLent | undefined>();
  let nextRenew: () => Promise<TestLent | undefined> = () => renewal.promise;
  const { handle, sent, lent, renewCalls } = fixture({ renew: () => nextRenew() });

  vi.advanceTimersByTime(2_500);
  await handle.invoke([["speak", 1]]);
  vi.advanceTimersByTime(5_000);
  renewal.resolve(lent());
  await renewal.promise;
  expect(sent).toEqual(["line 1", "released 1", "released 2"]);

  nextRenew = () => Promise.resolve(lent());
  await handle.invoke([["speak", 2]]);
  await handle.invoke([["speak", 3]]);
  expect(renewCalls()).toBe(2);

  vi.setSystemTime(Date.now() + 5_000);
  await handle.invoke([["speak", "overdue"]]);
  vi.advanceTimersByTime(1_000);
  await handle.invoke([["speak", "fresh"]]);
  vi.advanceTimersByTime(4_000);

  expect(sent).toEqual([
    "line 1", "released 1", "released 2",
    'room [["speak",2]]', "line 3",
    "released 3", 'room [["speak","overdue"]]', "line 4", "released 4",
  ]);
});

test("no line while a rule stands between the facets", () => {
  const roots = implicitRootsAt("/room");
  const get: ["itx", "facets", ["get", string]] = ["itx", "facets", ["get", "hub"]];
  expect(leftToTheBuiltIn([], get, roots)).toBe(true);
  expect(
    leftToTheBuiltIn(
      [{ match: ["itx", "facets", ["get", "hub"], "speak"], target: null }],
      get,
      roots,
    ),
  ).toBe(false);
  expect(
    leftToTheBuiltIn(
      [{ match: ["itx", "facets", ["get", "hub"]], target: ["itx", "facets", ["get", "other"]] }],
      get,
      roots,
    ),
  ).toBe(false);
});
