// RuleSnapshotCache sharing and lifetimes. A scope stands for a ctx: one request, or a Durable Object.
import { codedError } from "iterate/lib";
import { expect, onTestFinished, test, vi } from "vitest";
import { ruleSnapshots, SNAPSHOT_TTL_MS, type RulesSnapshotAnswer } from "./rule-snapshots.ts";

test("a read under way in one scope is not waited on by another", async ({ task }) => {
  const pending = Promise.withResolvers<RulesSnapshotAnswer>();
  const owner = ruleSnapshots.get(task.name, {}, () => pending.promise);
  const read = vi.fn(async () => snapshotAnswer("fresh"));

  await expect(ruleSnapshots.get(task.name, {}, read)).resolves.toMatchObject({ version: "fresh" });
  expect(read).toHaveBeenCalledTimes(1);
  // the snapshot is the isolate's: a third scope reads nothing
  await expect(ruleSnapshots.get(task.name, {}, read)).resolves.toMatchObject({ version: "fresh" });
  expect(read).toHaveBeenCalledTimes(1);
  pending.resolve(snapshotAnswer("old"));
  await owner;
  // the read sent first answers last, and replaces no newer snapshot
  await expect(ruleSnapshots.get(task.name, {}, read)).resolves.toMatchObject({ version: "fresh" });
});

test("a read that never answers holds no other scope", async ({ task }) => {
  const owner = ruleSnapshots.get(task.name, {}, () => new Promise<never>(() => {}));
  const read = vi.fn(async () => snapshotAnswer("fresh"));
  await expect(ruleSnapshots.get(task.name, {}, read)).resolves.toMatchObject({ version: "fresh" });
  expect(read).toHaveBeenCalledTimes(1);
  void owner.catch(() => undefined);
});

test.for([
  { name: "cross-request failure", error: crossRequestError() },
  { name: "owner failure", error: new Error("owner read failed") },
])("a call's own $name still throws", async ({ error }, { task }) => {
  const read = vi.fn(async () => {
    throw error;
  });
  await expect(ruleSnapshots.get(task.name, {}, read)).rejects.toBe(error);
  expect(read).toHaveBeenCalledTimes(1);
});

test.for([
  {
    name: "overload",
    error: Object.assign(new Error("owner overloaded"), { overloaded: true }),
    reads: 1,
    expected: { code: "UNAVAILABLE", data: { kind: "overloaded", retryAfterMs: 10_000 } },
  },
  {
    name: "exhausted transient failure",
    error: Object.assign(new Error("owner disconnected"), { retryable: true }),
    reads: 2,
    expected: { code: "UNAVAILABLE", data: { kind: "disconnected", retryAfterMs: 1_000 } },
  },
  {
    name: "refusal",
    error: codedError("INVALID_INPUT", "owner refused"),
    reads: 1,
    expected: { code: "INVALID_INPUT", message: "owner refused" },
  },
  {
    name: "unclassified failure",
    error: new Error("owner read failed"),
    reads: 1,
    expected: { message: "owner read failed" },
  },
])(
  "a shared $name propagates without another read",
  async ({ error, reads, expected }, { task }) => {
    const scope = {};
    const pending = Promise.withResolvers<RulesSnapshotAnswer>();
    const read = vi.fn(() => pending.promise);
    const owner = ruleSnapshots.get(task.name, scope, read);
    const reread = vi.fn(async () => snapshotAnswer());
    const borrower = ruleSnapshots.get(task.name, scope, reread);
    pending.reject(error);

    expect(await Promise.allSettled([owner, borrower])).toMatchObject([
      { status: "rejected", reason: expected },
      { status: "rejected", reason: expected },
    ]);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(reread).not.toHaveBeenCalled();
  },
);

test("two callers of one scope share one read", async ({ task }) => {
  const scope = {};
  const pending = Promise.withResolvers<RulesSnapshotAnswer>();
  const read = vi.fn(() => pending.promise);
  const owner = ruleSnapshots.get(task.name, scope, read);
  const borrower = ruleSnapshots.get(task.name, scope, read);
  pending.resolve(snapshotAnswer());

  expect(await borrower).toBe(await owner);
  expect(read).toHaveBeenCalledTimes(1);
});

test("half-life starts one read behind, and another scope reads past it when it is dead", async ({
  task,
}) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  const scope = {};
  const pending = Promise.withResolvers<RulesSnapshotAnswer>();
  const read = vi.fn(async () => snapshotAnswer());
  const keepAlive = vi.fn<(reading: Promise<unknown>) => void>();
  await ruleSnapshots.get(task.name, scope, read, keepAlive);
  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS / 2 - 1);
  await ruleSnapshots.get(task.name, scope, read, keepAlive);
  expect(read).toHaveBeenCalledTimes(1);

  read.mockImplementationOnce(() => pending.promise);
  await vi.advanceTimersByTimeAsync(1);
  await ruleSnapshots.get(task.name, scope, read, keepAlive);
  await ruleSnapshots.get(task.name, {}, read, keepAlive);
  expect(read).toHaveBeenCalledTimes(2);
  expect(keepAlive).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(SNAPSHOT_TTL_MS / 2);
  read.mockResolvedValueOnce(snapshotAnswer("fresh"));
  await expect(ruleSnapshots.get(task.name, {}, read)).resolves.toMatchObject({ version: "fresh" });
  expect(read).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenLastCalledWith("v1");
  pending.resolve(snapshotAnswer());
  await keepAlive.mock.calls[0]![0];
  await expect(ruleSnapshots.get(task.name, scope, read)).resolves.toMatchObject({
    version: "fresh",
  });
  expect(read).toHaveBeenCalledTimes(3);
});

function snapshotAnswer(version = "v1"): RulesSnapshotAnswer {
  return { version, rules: [], routing: { fetchRoutes: {}, ingressTarget: null } };
}

function crossRequestError(): Error {
  return new Error(
    "This promise was created by a request that has since ended, so it can never settle. " +
      "With the handle_cross_request_promise_resolution compatibility flag, a promise can only " +
      "settle in the request that created it, and settling it after that request ends is dropped.",
  );
}
