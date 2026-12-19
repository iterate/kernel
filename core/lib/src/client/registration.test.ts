import { expect, test, vi } from "vitest";
import type { LendEnd } from "../api.ts";
import { watchRegistration } from "./registration.ts";

function registration() {
  const { promise, resolve, reject } = Promise.withResolvers<LendEnd>();
  const dispose = vi.fn();
  return { handle: { lendEnded: () => promise, [Symbol.dispose]: dispose }, resolve, reject, dispose };
}

test.each(["closed", "revoked", "replaced", "recalled", "disconnected"] as const)(
  "%s is final, even when cleanup throws", async reason => {
    const first = registration(), ended = Promise.withResolvers<LendEnd>(), renew = vi.fn();
    first.dispose.mockImplementation(() => { throw Error("transport gone"); });
    const stop = watchRegistration(first.handle, { ended: ended.resolve, renew });
    first.resolve(reason);
    expect(await ended.promise).toBe(reason);
    stop();
    expect(first.dispose).toHaveBeenCalledTimes(1);
    expect(renew).not.toHaveBeenCalled();
  },
);

test("each independent loss renews once, disposing the old handle first", async () => {
  const first = registration(), second = registration(), third = registration(), ended = Promise.withResolvers<LendEnd>();
  const renew = vi.fn(async () => {
    expect(first.dispose).toHaveBeenCalledTimes(1);
    return second.dispose.mock.calls.length ? third.handle : second.handle;
  });
  watchRegistration(first.handle, { ended: ended.resolve, renew });
  first.resolve("lost");
  second.resolve("lost");
  third.resolve("revoked");
  expect(await ended.promise).toBe("revoked");
  expect(renew).toHaveBeenCalledTimes(2);
  expect(third.dispose).toHaveBeenCalledTimes(1);
  expect(second.dispose).toHaveBeenCalledTimes(1);
});

test("stopping during renewal releases the late handle without callbacks", async () => {
  const first = registration(), late = registration(), started = Promise.withResolvers<void>(), ended = vi.fn();
  const stop = watchRegistration(first.handle, { ended, renew: async () => { started.resolve(); return late.handle; } });
  first.resolve("lost");
  await started.promise;
  stop();
  await Promise.resolve();
  expect(late.dispose).toHaveBeenCalledTimes(1);
  expect(ended).not.toHaveBeenCalled();
});

test.each(["lost", "disconnected"] as const)("preserves the cause of a failed %s registration", async reason => {
  const first = registration(), done = Promise.withResolvers<void>(), error = Error("arbitrary prose");
  const ended = vi.fn(() => done.resolve());
  watchRegistration(first.handle, { ended, renew: async () => { throw error; } });
  if (reason === "lost") first.resolve("lost");
  else first.reject(error);
  await done.promise;
  expect(ended).toHaveBeenCalledWith(reason, error);
  expect(first.dispose).toHaveBeenCalledTimes(1);
});
