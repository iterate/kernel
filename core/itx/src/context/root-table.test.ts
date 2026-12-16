import { gzipSync } from "node:zlib";
import { expect, test, vi } from "vitest";
import { RootTableEncoding, observeRootWrites, observeWakeWrite, rootReplySpan, unpackRootTable } from "./root-table.ts";
import type { RulesSnapshotAnswer } from "./rule-snapshots.ts";

function table(version = "life:45"): RulesSnapshotAnswer {
  return {
    version,
    handlerAtMs: 123,
    ttlMs: 5000,
    rules: Array.from({ length: 80 }, (_, n) => ({
      match: ["itx", "tool" + n],
      target:
        n === 0
          ? null
          : [
              "itx",
              ["cd", "/"],
              "workers",
              [
                "get",
                {
                  source: ["itx", "config"],
                  props: { n, literal: ["@", { "@": true }, null, false] },
                },
              ],
            ],
      ...(n === 0 ? { byConfig: true } : { lentBy: "example" }),
      description: "Some text in the published interface. 🗂 ".repeat(6),
      typescript: "interface Actor { example(): Promise<void> }",
    })),
    routing: {
      ingressTarget: ["itx", "config"],
      fetchRoutes: {
        example: {
          requestMatcher: { url: { pathname: "/example" } },
          target: ["itx", "example"],
          authRequirement: { visitors: "mind-members" },
          priority: 2,
          configuredOffset: 104,
        },
      },
    },
  };
}

test("only early root replies attach the startup clock and phase lengths", () => {
  const startup = {
    firstMs: 400,
    readyMs: 630,
    facetsMs: 200,
    setupMs: 5,
    startsInIsolate: 2,
    priorContextMs: 310,
    guarded: 4,
  };
  const full = table();
  const packed = new RootTableEncoding().encode(full);
  const phases = {
    "iterate.root.first_ms": "400",
    "iterate.root.ready_ms": "630",
    "iterate.root.facets_ms": "200",
    "iterate.root.setup_ms": "5",
    "iterate.root.starts_in_isolate": "2",
    "iterate.root.prior_context_ms": "310",
    "iterate.root.guarded": "4",
  };
  expect(rootReplySpan(full, startup, 630, 5000)).toEqual({ ...phases, "iterate.root.reply": "full" });
  expect(rootReplySpan(packed, startup, 5629, 5000)).toEqual({ ...phases, "iterate.root.reply": "gzip" });
  expect(rootReplySpan({ version: full.version }, startup, 5630, 5000)).toEqual({
    "iterate.root.reply": "unchanged",
  });
  expect(rootReplySpan(full, undefined, 700, 5000)).toEqual({ "iterate.root.reply": "full" });
  expect(rootReplySpan(full, startup, 620, 5000)).toEqual({ "iterate.root.reply": "full" });
});

test("packing round-trips rules, routes, metadata, masks and nested arguments exactly", () => {
  const cache = new RootTableEncoding();
  const original = table();
  const first = cache.encode(original);
  expect(first.packed!.data.byteLength).toBeLessThan(first.packed!.bytes / 2);
  expect(first.rules).toBeUndefined();
  expect(first.routing).toBeUndefined();
  const decoded = unpackRootTable(structuredClone(first));
  expect(decoded).toStrictEqual(original);
  expect(decoded.rules).not.toBe(original.rules);
  const next = { ...original, handlerAtMs: 200, ttlMs: 1000 };
  const again = cache.encode(next);
  expect(again.packed).toBe(first.packed);
  expect(unpackRootTable(again)).toStrictEqual(next);
  const conditional = { version: original.version, ttlMs: 1000 };
  expect(cache.encode(conditional)).toBe(conditional);
  expect(unpackRootTable(conditional)).toBe(conditional);
});

test("a different rule version or new context life always replaces the body", () => {
  const cache = new RootTableEncoding();
  for (const version of ["life:45", "life:46", "second-life:46"]) {
    const next = table(version);
    next.rules![0]!.description = version;
    next.routing!.ingressTarget = ["itx", version];
    const packed = cache.encode(next);
    expect(packed.packed).toBeDefined();
    expect(unpackRootTable(packed)).toStrictEqual(next);
  }
});

test.each([undefined, -0, Infinity, NaN, 1n, new Date(), new Uint8Array([1]), [, 1]])(
  "a value that cannot round-trip through JSON uses the original structured reply (%#)",
  (value) => {
    const original = table();
    original.rules![2]!.target = ["itx", ["get", value]];
    expect(new RootTableEncoding().encode(original)).toBe(original);
  },
);

test("small or unusually large root tables still travel unchanged", () => {
  const small = { ...table(), rules: [] };
  expect(new RootTableEncoding().encode(small)).toBe(small);
  const large = table();
  large.rules![1]!.description = "x".repeat(260 * 1024);
  expect(new RootTableEncoding().encode(large)).toBe(large);
});

test("ambiguous, over-limit, truncated or incomplete packed data is rejected", () => {
  const answer = new RootTableEncoding().encode(table());
  const { data, bytes } = answer.packed!;
  const unpack = (input: Uint8Array, size: number) =>
    unpackRootTable({ ...answer, packed: { data: input, bytes: size } });
  expect(() => unpackRootTable({ ...answer, rules: [] })).toThrow();
  for (const size of [0, -1, bytes + 1, bytes - 1, bytes + 0.5, Infinity, 300_000])
    expect(() => unpack(data, size)).toThrow();
  expect(() => unpack(data.slice(0, -3), bytes)).toThrow();
  const missing = JSON.stringify({ rules: [], other: "x".repeat(20_000) });
  expect(() => unpack(gzipSync(missing), missing.length)).toThrow("Incomplete");
});

test("a pending owner write is measured independently of the answer", async () => {
  const pending = Promise.withResolvers<void>();
  const measure = vi.fn();
  const sync = vi.fn(() => pending.promise);
  vi.useFakeTimers();
  try {
    const at = Date.now();
    expect(observeRootWrites({ sync }, measure, at - 412, at, "full")).toBeUndefined();
    expect(sync).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(800);
    expect(measure).not.toHaveBeenCalled();
    pending.resolve();
    await pending.promise;
    expect(measure).toHaveBeenCalledExactlyOnceWith(
      "rule_snapshot.owner_sync_ms",
      [800, at - 412, at],
      "full",
    );
  } finally {
    vi.useRealTimers();
  }
});

test.each([true, false])("an owner write observation can fail independently (sync %s)", async (sync) => {
  const measure = vi.fn();
  const storage = {
    sync() {
      const error = new Error("storage disconnected");
      if (sync) throw error;
      return Promise.reject(error);
    },
  };
  observeRootWrites(storage, measure, 101, 505, "unchanged");
  await Promise.resolve();
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.owner_sync_ms",
    [-1, 101, 505],
    "unchanged",
  );
});

test("the wake write observation can finish long after the root read", async () => {
  const pending = Promise.withResolvers<void>();
  const measure = vi.fn();
  const sync = vi.fn(() => pending.promise);
  vi.useFakeTimers();
  try {
    const at = Date.now();
    expect(observeWakeWrite({ sync }, measure, at - 1)).toBeUndefined();
    expect(sync).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(12_355);
    expect(measure).not.toHaveBeenCalled();
    pending.resolve();
    await pending.promise;
    expect(measure).toHaveBeenCalledExactlyOnceWith(
      "rule_snapshot.wake_sync_ms",
      [12_355, at - 1, at],
    );
  } finally {
    vi.useRealTimers();
  }
});

test.each(["throw", "reject"])("a wake sync %s never fails startup", async (how) => {
  const measure = vi.fn();
  const sync = () => {
    if (how === "throw") throw new Error("unavailable");
    return Promise.reject(new Error("unavailable"));
  };
  observeWakeWrite({ sync }, measure, 505);
  await Promise.resolve();
  expect(measure).toHaveBeenCalledExactlyOnceWith(
    "rule_snapshot.wake_sync_ms",
    [-1, 505, expect.any(Number)],
  );
});
