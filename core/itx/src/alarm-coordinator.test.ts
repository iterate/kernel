import { expect, test } from "vitest";
import { AlarmCoordinator } from "./alarm-coordinator.ts";

function setup() {
  let due: number | null = null;
  const writes: (number | null)[] = [];
  const coordinator = new AlarmCoordinator({
    held: () => false,
    deadlines: () => [due],
    onOverdue() {},
    setAlarm: async (t) => { writes.push(t); },
    deleteAlarm: async () => { writes.push(null); },
  });
  return { coordinator, writes, deadline: (at: number | null) => (due = at) };
}

test("new work has an alarm even when the pass ends before reconciliation", async () => {
  const { coordinator, writes, deadline } = setup();
  const at = Date.now() + 1000;
  coordinator.restore(at - 1000);
  await coordinator.pass(async () => {
    deadline(at);
    coordinator.cover(at);
    coordinator.cover(at + 1000);
    expect(writes).toEqual([at]);
    deadline(at - 100);
    coordinator.cover(at - 100);
    expect(writes).toEqual([at, at - 100]);
  });
  expect(writes).toEqual([at, at - 100]);
  expect(coordinator.snapshot().armedAt).toBe(at - 100);
});

test("a successful pass cancels the replacement when the run is already settled", async () => {
  const { coordinator, writes, deadline } = setup();
  const at = Date.now() + 1000;
  await coordinator.pass(async () => {
    deadline(at);
    coordinator.cover(at);
    deadline(null);
  });
  expect(writes).toEqual([at, null]);
  expect(coordinator.snapshot().armedAt).toBeNull();
});

test("outside a pass the earliest deadline still wins", () => {
  const { coordinator, writes, deadline } = setup();
  const at = Date.now() + 1000;
  deadline(at);
  coordinator.cover(at + 100);
  expect(writes).toEqual([at]);
});
