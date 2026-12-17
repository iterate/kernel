import { expect, test, vi } from "vitest";
import { codedError } from "iterate/lib";
import { defineItxHost } from "../host.ts";
import { FacetHost } from "./facet-host.ts";

defineItxHost({ firstPartyFacets: {} });
function fixture() {
  const kv = new Map<string, unknown>();
  const invoke = new Map<string, () => Promise<void>>();
  const calls: string[] = [];
  const timings: number[][] = [];
  const claims: number[] = [];
  const failures: unknown[] = [];
  let ended = false;
  const deps = {
    ctx: {
      storage: {
        kv: {
          get: (k: string) => kv.get(k),
          put: (k: string, v: unknown) => void kv.set(k, v),
          delete: (k: string) => kv.delete(k),
          list: ({ prefix }: { prefix: string }) => [...kv].filter(([k]) => k.startsWith(prefix)),
        },
      },
    },
    path: "/scratch",
    stream: { versionEnded: () => ended, append: (event: unknown) => failures.push(event) },
    reconcileAlarm: (until?: number) => {
      if (until !== undefined) claims.push(until);
    },
    metrics: (key: string, values: number[]) => {
      if (key === "facet.revive_ms") timings.push(values);
    },
    cause: () => undefined,
  } as unknown as ConstructorParameters<typeof FacetHost>[0];
  class TestHost extends FacetHost {
    override async callFacetAsPlatform(name: string): Promise<unknown> {
      calls.push(name);
      await invoke.get(name)?.();
      return;
    }
  }
  const make = () => new TestHost(deps);
  const host = make();
  const held = Promise.withResolvers<void>();
  invoke.set("slow", () => held.promise);
  host.claim("slow", Date.now() - 10);
  return {
    kv,
    invoke,
    calls,
    held,
    host,
    make,
    timings,
    failures,
    claims,
    end: () => {
      ended = true;
    },
  };
}

test("a different due facet starts without joining a slow revival", async () => {
  const { host, held, calls } = fixture();
  host.claim("other", Date.now() - 1);
  const pass = host.reviveDueClaims();
  try {
    expect(calls).toEqual(["slow", "other"]);
  } finally {
    held.resolve();
    await pass;
  }
});

test("a fresh host can recover a claim whose revival never returned", async () => {
  const { host, held, make, calls, invoke } = fixture();
  const pass = host.reviveDueClaims();
  try {
    const next = make();
    invoke.delete("slow");
    await next.reviveDueClaims();
    expect(calls).toEqual(["slow", "slow"]);
    expect(next.deadlines()).toEqual([]);
  } finally {
    held.resolve();
    await pass;
  }
});

test.each([null, "later"] as const)(
  "a failed revival respects %s from the current owner",
  async (choice) => {
    const { host, held, kv, timings } = fixture();
    const pass = host.reviveDueClaims();
    const next = choice === null ? null : Date.now() + 1234;
    host.claim("slow", next);
    held.reject(new Error("old revival"));
    await pass;
    expect(host.deadlines()).toEqual(next === null ? [] : [{ name: "slow", at: next }]);
    expect(kv.has("facet-claim-failures:slow")).toBe(false);
    expect(timings.map((row) => row.slice(3))).toEqual([[1, 1]]);
  },
);

test("a due successor for the same name waits for its current owner", async () => {
  const { host, held, calls, invoke } = fixture();
  const a = host.reviveDueClaims();
  host.claim("slow", Date.now());
  const b = host.reviveDueClaims();
  try {
    expect(calls).toEqual(["slow"]);
    expect(host.deadlines().at(0)!.at).toBeGreaterThan(Date.now());
  } finally {
    held.resolve();
    await Promise.all([a, b]);
  }
  expect(host.deadlines().at(0)!.at).toBeLessThanOrEqual(Date.now());
  invoke.delete("slow");
  await host.reviveDueClaims();
  expect(calls).toEqual(["slow", "slow"]);
  expect(host.deadlines()).toEqual([]);
});

test("simultaneous revivals cover one durable alarm before crossing the first RPC", async () => {
  vi.useFakeTimers();
  try {
    const { calls, claims, host, held, invoke, kv } = fixture();
    const now = Date.now();
    for (let i = 0; i < 16; i++) {
      host.claim("row" + i, now);
      invoke.set("row" + i, () => held.promise);
    }
    claims.length = 0;
    let first;
    invoke.set("slow", () => {
      first = claims[0];
      return held.promise;
    });
    const pass = host.reviveDueClaims();
    const check = host.deadlines()[0]!.at;
    expect(first).toBe(check);
    expect(check - now).toBeGreaterThanOrEqual(800);
    expect(check - now).toBeLessThanOrEqual(1200);
    expect(new Set(host.deadlines().map((x) => x.at))).toEqual(new Set([check]));
    vi.setSystemTime(check);
    await host.reviveDueClaims();
    expect(host.deadlines()[0]!.at).toBeGreaterThan(check);
    expect(kv.get("facet-claim:slow")).toEqual({ at: now - 10 });
    expect(calls).toHaveLength(17);
    held.resolve();
    await pass;
    expect(host.deadlines()).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test.each(["FACET_ABORTED", "FACET_RESTARTED", "NO_FACET", "PERMANENT_FAILURE"] as const)(
  "the current claim preserves the %s policy",
  async (code) => {
    const { host, held, kv, failures } = fixture();
    const pass = host.reviveDueClaims();
    held.reject(codedError(code, "example"));
    await pass;
    if (code === "FACET_ABORTED" || code === "FACET_RESTARTED") {
      expect(host.deadlines()[0]!.at).toBeLessThanOrEqual(Date.now());
    } else {
      expect(host.deadlines()).toEqual([]);
    }
    expect(kv.has("facet-claim-failures:slow")).toBe(false);
    expect(failures).toHaveLength(Number(code === "PERMANENT_FAILURE"));
  },
);

test("only real failures back off and a future success clears the count", async () => {
  vi.useFakeTimers();
  try {
    const { host, held, kv, invoke } = fixture();
    const pass = host.reviveDueClaims();
    held.reject(new Error("fault"));
    await pass;
    expect(kv.get("facet-claim-failures:slow")).toBe(1);
    expect(host.deadlines()[0]!.at).toBe(Date.now() + 40000);
    vi.setSystemTime(Date.now() + 40001);
    invoke.delete("slow");
    await host.reviveDueClaims();
    expect(host.deadlines()).toEqual([]);
    expect(kv.has("facet-claim-failures:slow")).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("an old callback cannot rearm a context that ended", async () => {
  const { host, held, end, kv } = fixture();
  const pass = host.reviveDueClaims();
  end();
  held.reject(new Error("after reset"));
  await pass;
  expect(kv.has("facet-claim-failures:slow")).toBe(false);
});

test("a late success cannot erase a wake installed after a version change", async () => {
  const { host, held, end, kv } = fixture();
  const pass = host.reviveDueClaims();
  end();
  const next = { at: Date.now() + 1000 };
  kv.set("facet-claim:slow", next);
  held.resolve();
  await pass;
  expect(kv.get("facet-claim:slow")).toEqual(next);
});
