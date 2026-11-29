import { expect, test, vi } from "vitest";
import { AlarmCoordinator } from "./alarm-coordinator.ts";

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

test("clamps overdue watch setTimeout delay to 2^31 - 1 ms so far-future schedules do not busy-loop", () => {
  using h = harness();
  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  const target = Date.now() + THIRTY_DAYS_MS;

  h.setDeadlines([target]);
  h.coordinator.reconcile();

  expect(h).toMatchObject({ setAlarmCalls: [target] });
  expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
  expect(setTimeoutSpy.mock.calls[0]?.[1]).toBe(MAX_TIMEOUT_MS);

  // No spin while waiting for the first 24.85-day chunk.
  vi.advanceTimersByTime(60_000);
  expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
  expect(h).toMatchObject({ overdueCalls: [] });

  // After the first chunk elapses, it re-arms for the remainder without firing overdue early.
  vi.advanceTimersByTime(MAX_TIMEOUT_MS - 60_000);
  expect(h).toMatchObject({ overdueCalls: [] });
  expect(setTimeoutSpy).toHaveBeenCalledTimes(2);
  expect(setTimeoutSpy.mock.calls[1]?.[1]).toBe(THIRTY_DAYS_MS + 5_000 - MAX_TIMEOUT_MS);

  // Once the actual target + 5s overdue grace passes, it re-arms once.
  vi.advanceTimersByTime(THIRTY_DAYS_MS + 5_000 - MAX_TIMEOUT_MS);
  expect(h.overdueCalls).toHaveLength(1);
  expect(h.overdueCalls[0]).toMatchObject({ action: "rearm" });
  expect(h.setAlarmCalls).toHaveLength(2);
});

test("arms a fallback alarm with exponential backoff when pass() throws instead of dropping the alarm", async () => {
  using h = harness();
  const due = Date.now();
  h.setDeadlines([due]);
  h.coordinator.reconcile();
  h.setAlarmCalls.length = 0;

  const first = await h.coordinator.pass(async () => {
    throw new Error("transient storage error");
  });
  expect(first).toEqual({
    ok: false,
    error: expect.objectContaining({ message: "transient storage error" }),
    retryAt: due + 15_000,
    failures: 1,
  });
  expect(h).toMatchObject({ setAlarmCalls: [due + 15_000] });

  // A reconcile() while waiting for the fallback does not overwrite retryAt with the past deadline.
  h.coordinator.reconcile();
  expect(h).toMatchObject({ setAlarmCalls: [due + 15_000] });

  // Consecutive failures double the fallback delay up to 5 minutes.
  const expectedDelays = [30_000, 60_000, 120_000, 240_000, 300_000, 300_000];
  for (const [index, delay] of expectedDelays.entries()) {
    const now = Date.now();
    const result = await h.coordinator.pass(async () => {
      throw new Error(`failure ${index + 2}`);
    });
    expect(result).toMatchObject({ ok: false, retryAt: now + delay, failures: index + 2 });
  }

  // A successful pass resets the backoff and clears the retry floor.
  h.setDeadlines([]);
  const recovered = await h.coordinator.pass(async () => {});
  expect(recovered).toEqual({ ok: true });

  const nextFailureAt = Date.now();
  const afterReset = await h.coordinator.pass(async () => {
    throw new Error("later failure");
  });
  expect(afterReset).toMatchObject({ ok: false, retryAt: nextFailureAt + 15_000, failures: 1 });
});

test("still deletes the alarm if all deadlines clear while a fallback retry floor is active", async () => {
  using h = harness();
  h.setDeadlines([Date.now()]);
  h.coordinator.reconcile();

  await h.coordinator.pass(async () => {
    throw new Error("boom");
  });

  h.setDeadlines([]);
  h.coordinator.reconcile();
  expect(h).toMatchObject({ deleteAlarmCalls: 1 });
});

test("rethrows to workerd if arming the fallback alarm itself fails", async () => {
  using h = harness({
    setAlarm: async () => {
      throw new Error("storage unavailable");
    },
  });

  await expect(
    h.coordinator.pass(async () => {
      throw new Error("pass boom");
    }),
  ).rejects.toThrow("pass boom");
  expect(h.coordinator.snapshot()).toMatchObject({ armedAt: null });
});

function harness(options?: {
  deadlines?: () => (number | null)[];
  held?: () => boolean;
  setAlarm?: (at: number) => Promise<void>;
}) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T00:00:00.000Z"));
  const setAlarmCalls: number[] = [];
  let deleteAlarmCalls = 0;
  const overdueCalls: Array<{
    armedAt: number;
    overdueMs: number;
    action: "rearm" | "give-up";
    rearms: number;
  }> = [];
  let deadlines: (number | null)[] = [];
  let held = true;

  const coordinator = new AlarmCoordinator({
    setAlarm:
      options?.setAlarm ||
      (async (at) => {
        setAlarmCalls.push(at);
      }),
    deleteAlarm: async () => {
      deleteAlarmCalls += 1;
    },
    deadlines: options?.deadlines || (() => deadlines),
    held: options?.held || (() => held),
    onOverdue: (overdue) => {
      overdueCalls.push(overdue);
    },
  });

  return {
    coordinator,
    setAlarmCalls,
    get deleteAlarmCalls() {
      return deleteAlarmCalls;
    },
    overdueCalls,
    setDeadlines(next: (number | null)[]) {
      deadlines = next;
    },
    setHeld(next: boolean) {
      held = next;
    },
    [Symbol.dispose]() {
      vi.useRealTimers();
      vi.restoreAllMocks();
    },
  };
}
