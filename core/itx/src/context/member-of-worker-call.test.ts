// member-of-worker-call.test.ts — the member whom a method call of a loaded worker hands over
// (./built-ins.ts `memberOfWorkerCall`), and how long their reach lasts. The workerd proof of who
// gets one is core/mind-worker/src/context/worker-asker.test.ts.
import { expect, test } from "vitest";
import { memberCallerOf } from "../iterate-context.ts";
import { memberOfWorkerCall } from "./built-ins.ts";

const principal = { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" };
const FIVE_MINUTES = 5 * 60_000;

test("a member's own session or page hands the member for five minutes; nobody else hands one", () => {
  const now = 1_000_000;
  expect(memberOfWorkerCall({ principal, via: { appPage: "mind.example" } }, now)).toEqual({
    member: { principal, appPage: "mind.example", endsAt: now + FIVE_MINUTES },
  });
  expect(memberOfWorkerCall({ principal }, now)).toEqual({
    member: { principal, endsAt: now + FIVE_MINUTES },
  });
  expect(memberOfWorkerCall({ principal: null, app: true }, now)).toEqual({});
  expect(memberOfWorkerCall({ principal, runsRow: true }, now)).toEqual({});
});

test("a call through a member's handle hands the member on, and never past the handle's end", () => {
  const first = 1_000_000;
  const handle = { principal, appPage: "mind.example", endsAt: first + FIVE_MINUTES };
  // hops a minute before the end: without the bound each would renew the reach for five minutes
  let caller = memberCallerOf(handle, undefined, first + 4 * 60_000);
  for (let hop = 0; hop < 5; hop++) {
    const now = first + 4 * 60_000 + hop * 1_000;
    const { member } = memberOfWorkerCall(caller, now);
    expect(member?.endsAt).toBe(handle.endsAt);
    caller = memberCallerOf(member!, undefined, now);
  }
  expect(() => memberCallerOf(handle, undefined, handle.endsAt)).toThrow(/has ended/);
  // a handle that ends later than a fresh five minutes cannot be: the fresh end is the bound
  const later = { ...handle, endsAt: first + 60 * 60_000 };
  expect(memberOfWorkerCall(memberCallerOf(later, undefined, first), first).member?.endsAt).toBe(
    first + FIVE_MINUTES,
  );
});
