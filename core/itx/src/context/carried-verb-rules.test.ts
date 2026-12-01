import type { ActRule } from "iterate/acts";
import type { ItxExpression } from "iterate/expression";
import { expect, test, vi } from "vitest";
import type { Caller } from "../caller.ts";
import { defineItxHost } from "../host.ts";
import { ItxExpressionResolver } from "./itx-expression-rewriting.ts";
import { CARRIED_MS, CarriedVerbRules, withVerbRules } from "./carried-verb-rules.ts";

const RULES = [{ verb: "demo.send" }] as unknown as ActRule[];
const CALLER: Caller = { principal: null, path: "/caller" };

test("a call that brings fresh rules runs without them on its caller, and takes them once", async () => {
  const carried = new CarriedVerbRules();
  const asCalled = carried.entered(withVerbRules(CALLER, RULES));
  expect(asCalled).toEqual(CALLER);
  expect(carried.has(asCalled)).toBe(true);
  expect(await carried.take(asCalled)).toBe(RULES);
  // a second ask of the same call reads the gate itself
  expect(carried.take(asCalled)).toBeUndefined();
  expect(carried.has(asCalled)).toBe(false);
});

test("the rules are of the call that brought them: a call beside it, and one sent on, have none", () => {
  const carried = new CarriedVerbRules();
  const asCalled = carried.entered(withVerbRules(CALLER, RULES));
  expect(carried.take({ ...asCalled })).toBeUndefined();
  expect(carried.take(carried.entered(CALLER))).toBeUndefined();
  expect(carried.has(asCalled)).toBe(true);
});

test("a call that was on its way for too long brings no rules, and its caller is still without them", () => {
  vi.useFakeTimers();
  try {
    const carried = new CarriedVerbRules();
    const sent = withVerbRules(CALLER, RULES);
    vi.advanceTimersByTime(CARRIED_MS);
    const asCalled = carried.entered(sent);
    expect(asCalled).toEqual(CALLER);
    expect(carried.has(asCalled)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("the platform's own call brings no rules", () => {
  const carried = new CarriedVerbRules();
  const asCalled = carried.entered(withVerbRules({ ...CALLER, platform: true }, RULES));
  expect(asCalled).toEqual({ ...CALLER, platform: true });
  expect(carried.has(asCalled)).toBe(false);
});

test("a resolver with no object behind it sends the gate's rules with the call, and the platform's call sends none", async () => {
  defineItxHost({
    firstPartyFacets: {},
    acts: {
      verbRules: async () => RULES,
      ask: async () => {
        throw new Error("no verb is held here");
      },
    },
  });
  const sent: Caller[] = [];
  const resolverOf = (caller: Caller) =>
    new ItxExpressionResolver({
      path: "/caller",
      caller: () => caller,
      builtIns: {},
      reach: {
        recordLoopLimit: () => undefined,
        snapshotOf: async () => ({
          rules: [],
          readAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }),
        located: async (_at, _expression, _args, callerThere) => {
          sent.push(callerThere);
          return "called";
        },
        workersOf: () => ({}),
      },
    });
  const call: ItxExpression = ["itx", ["cd", "/far"], "facets", ["get", "one"], ["act"]];
  expect(await resolverOf({ principal: null }).invoke(call)).toBe("called");
  expect(sent[0]).toMatchObject({ path: "/caller", verbRules: { rules: RULES } });
  // the context that gets the call takes them, and the call runs there without them
  const carried = new CarriedVerbRules();
  expect(await carried.take(carried.entered(sent[0]!))).toBe(RULES);

  expect(await resolverOf({ principal: null, platform: true }).invoke(call)).toBe("called");
  expect(sent[1]).not.toHaveProperty("verbRules");
});
