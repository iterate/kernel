import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  AwakeSocket,
  AWAKE_ACTIVITY_DEBOUNCE_MS,
  AWAKE_ANSWER_WAIT_MS,
  AWAKE_QUIET_MS,
  AWAKE_REDIAL_AFTER_MS,
  AWAKE_RECOVER_AFTER_MS,
  AWAKE_SAY_AGAIN_AFTER_MS,
  AWAKE_SUMMARY_EVERY_MS,
} from "./awake.ts";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function reset(): never {
  throw new Error("Durable Object reset because its code was updated.");
}

function fixture(busy = true) {
  const socket = Object.assign(new EventTarget(), {
    accept: vi.fn(),
    send: vi.fn(),
    close: vi.fn(),
  });
  const summary = vi.fn(() => "current");
  const through = vi.fn(() => 1);
  const dial = vi.fn(async () => ({ status: 101, webSocket: socket as unknown as WebSocket }));
  const recoveryChanged = vi.fn();
  const count = vi.fn(() => 0);
  const set = vi.fn();
  const measure = vi.fn();
  const deps = {
    path: "/test",
    dial,
    busy: vi.fn(() => busy),
    summary,
    through,
    recoveryChanged,
    unanswered: { count, set },
    measure,
  };
  const awake = new AwakeSocket(deps);
  return { awake, socket, dial, summary, through, count, set, measure, recoveryChanged, busy: deps.busy };
}

test("a busy, unchanged context checks once per summary interval and never sends duplicates", async () => {
  const { awake, socket, summary, measure } = fixture();
  awake.entered();
  await vi.advanceTimersByTimeAsync(4 * AWAKE_SUMMARY_EVERY_MS);
  expect(summary).toHaveBeenCalledTimes(4);
  expect(socket.send).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledWith("context.awake_checks_skipped", 14);
});

test("a new durable offset after an unchanged check is visible on the next quiet check", async () => {
  const { awake, socket, summary, through } = fixture();
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + AWAKE_SUMMARY_EVERY_MS);
  through.mockReturnValue(2);
  summary.mockReturnValue("new event");
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS);
  expect(socket.send).toHaveBeenLastCalledWith("new event");
});

test("activity and the final quiet read bypass an unchanged check", async () => {
  const { awake, socket, summary, busy } = fixture();
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + AWAKE_SUMMARY_EVERY_MS);
  summary.mockReturnValue("new activity");
  awake.activityChanged();
  await vi.advanceTimersByTimeAsync(AWAKE_ACTIVITY_DEBOUNCE_MS);
  expect(socket.send).toHaveBeenLastCalledWith("new activity");
  await vi.advanceTimersByTimeAsync(AWAKE_SUMMARY_EVERY_MS + AWAKE_QUIET_MS);
  summary.mockReturnValue("quiet");
  busy.mockReturnValue(false);
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS);
  expect(socket.send).toHaveBeenLastCalledWith("quiet");
});

test.each([true, false])("a reset local reader retires even when the last request is still busy (%s)", async (busy) => {
  const { awake, socket, dial, summary, count, set, measure, recoveryChanged } = fixture(busy);
  summary.mockImplementation(reset);
  awake.entered();
  await vi.advanceTimersByTimeAsync(30 * AWAKE_QUIET_MS);
  expect(summary).toHaveBeenCalledTimes(1);
  expect(socket.send).not.toHaveBeenCalled();
  expect(socket.close).toHaveBeenCalledTimes(1);
  expect(count).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
  expect(awake.recoverAt()).toBeNull();

  // A callback left on the old invocation cannot schedule another dial or alarm.
  awake.entered();
  awake.activityChanged();
  socket.dispatchEvent(new Event("close"));
  expect(awake.recover(Date.now() + AWAKE_RECOVER_AFTER_MS)).toBe(false);
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS);
  expect(dial).toHaveBeenCalledTimes(1);
  expect(recoveryChanged).toHaveBeenCalledTimes(1);
  expect(measure).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("a reset while publishing an activity cancels the pending quiet check", async () => {
  const { awake, summary, socket } = fixture();
  awake.entered();
  summary.mockImplementationOnce(reset);
  awake.activityChanged();
  await vi.advanceTimersByTimeAsync(AWAKE_ACTIVITY_DEBOUNCE_MS);
  expect(socket.close).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS);
  expect(summary).toHaveBeenCalledTimes(1);
  expect(socket.send).not.toHaveBeenCalled();
});

test("a broken catalog socket redials without retiring the local owner", async () => {
  const { awake, socket, dial, measure } = fixture();
  const next = fixture().socket;
  socket.send.mockImplementation(reset);
  dial.mockResolvedValueOnce({ status: 101, webSocket: socket as unknown as WebSocket });
  dial.mockResolvedValue({ status: 101, webSocket: next as unknown as WebSocket });
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + AWAKE_ACTIVITY_DEBOUNCE_MS);
  expect(socket.send).toHaveBeenCalledTimes(1);
  expect(socket.close).toHaveBeenCalledTimes(1);
  expect(dial).toHaveBeenCalledTimes(2);
  expect(next.send).toHaveBeenCalledWith("current");
  expect(measure).toHaveBeenCalledWith("context.awake_peer_reset", 1);
  expect(awake.recoverAt()).not.toBeNull();
});

test("a second broken catalog connection backs off instead of spinning", async () => {
  const { awake, socket, dial } = fixture();
  socket.send.mockImplementation(reset);
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + AWAKE_REDIAL_AFTER_MS - 1);
  expect(dial).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(dial).toHaveBeenCalledTimes(3);
});

test.each([false, true])("a late dial can retry a quiet send even if the next peer fails (%s)", async (brokenAgain) => {
  const { awake, socket, dial, set } = fixture(false);
  const next = fixture().socket;
  socket.send.mockImplementation(reset);
  if (brokenAgain) next.send.mockImplementation(reset);
  const delayed = Promise.withResolvers<Awaited<ReturnType<typeof dial>>>();
  dial.mockReturnValueOnce(delayed.promise);
  dial.mockResolvedValue({ status: 101, webSocket: next as unknown as WebSocket });
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + 1);
  delayed.resolve({ status: 101, webSocket: socket as unknown as WebSocket });
  await vi.advanceTimersByTimeAsync(0);
  expect(dial).toHaveBeenCalledTimes(2);
  expect(next.send).toHaveBeenCalledWith("current");
  if (brokenAgain) {
    expect(set).toHaveBeenCalledWith(1);
    expect(awake.recoverAt()).toBe(Date.now() + AWAKE_SAY_AGAIN_AFTER_MS);
  } else {
    next.dispatchEvent(new MessageEvent("message", { data: "kept" }));
    expect(set).not.toHaveBeenCalled();
    expect(awake.recoverAt()).toBeNull();
  }
});

test("a temporary error leaves a live owner able to refresh", async () => {
  const { awake, socket, summary, measure } = fixture();
  summary.mockImplementationOnce(() => {
    throw new Error("transient");
  });
  awake.entered();
  await vi.advanceTimersByTimeAsync(2 * AWAKE_QUIET_MS);
  expect(socket.send).toHaveBeenLastCalledWith("current");
  expect(summary).toHaveBeenCalledTimes(2);
  expect(measure).not.toHaveBeenCalled();
  expect(awake.recoverAt()).not.toBeNull();
});

test.each(["count", "set"])("a reset during retry accounting (%s) cannot rearm recovery", async (operation) => {
  const { awake, count, set, measure } = fixture(false);
  if (operation === "count") count.mockImplementation(reset);
  else set.mockImplementation(reset);
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + AWAKE_ANSWER_WAIT_MS);
  expect(count).toHaveBeenCalledTimes(1);
  expect(set).toHaveBeenCalledTimes(operation === "count" ? 0 : 1);
  expect(awake.recoverAt()).toBeNull();
  expect(measure).toHaveBeenCalledWith("context.awake_retired", 1, operation);
});

test("an ordinary missing reply still records the debt and redials", async () => {
  const { awake, set, dial, measure } = fixture(false);
  awake.entered();
  await vi.advanceTimersByTimeAsync(AWAKE_QUIET_MS + AWAKE_ANSWER_WAIT_MS);
  expect(set).toHaveBeenCalledWith(1);
  expect(awake.recoverAt()).toBe(Date.now() + AWAKE_SAY_AGAIN_AFTER_MS);
  await vi.advanceTimersByTimeAsync(AWAKE_SAY_AGAIN_AFTER_MS);
  expect(awake.recover(Date.now())).toBe(true);
  expect(dial).toHaveBeenCalledTimes(2);
  expect(measure).not.toHaveBeenCalled();
});
