import { type ActRule, EMAIL_SEND, type VerbAct, verbActOf, withheldValue } from "iterate/acts";
import {
  containsItxExpressionHole,
  isItxExpressionHole,
  ITX_EXPRESSION_MERGE_KEY,
  type ItxExpression,
  itxExpressionStepName,
  normalizedItxExpression,
  print,
} from "iterate/expression";
import { codedError, jsonEqual } from "iterate/lib";
import type { SecretArgPlace } from "../host.ts";

export function calledNameOf(resolved: ItxExpression): ItxExpression {
  const last = resolved.at(-1);
  return Array.isArray(last) ? [...resolved.slice(0, -1), last[0]] : resolved;
}

const DOORS = new Set(["invoke", "applyRoot"]);

const isSteps = (value: unknown): value is ItxExpression =>
  Array.isArray(value) &&
  value.every(
    (step) => typeof step === "string" || (Array.isArray(step) && typeof step[0] === "string"),
  );

function asWalked(resolved: ItxExpression): {
  steps: ItxExpression;
  unread: number;
  opened: boolean;
} {
  const steps = [...resolved];
  let opened = false;
  for (let at = 0; at < steps.length; at++) {
    const next = steps[at + 1];
    const name = steps[at]!;
    if (typeof name === "string" && Array.isArray(next) && next[0] === "")
      steps.splice(at, 2, [name, ...next.slice(1)]);
    const step = steps[at]!;
    if (!Array.isArray(step) || !DOORS.has(step[0])) continue;
    const [door, given] = step;
    if (door === "invoke" ? !isSteps(given) : !Array.isArray(given))
      return { steps, unread: at, opened };
    opened = true;
    const inside: ItxExpression =
      door === "invoke" ? (given as ItxExpression) : [["", ...(given as unknown[])]];
    steps.splice(at, 1, ...inside);
    at -= 1;
  }
  return { steps, unread: -1, opened };
}

function sameStep(ofRule: ItxExpression[number], ofCall: ItxExpression[number] | undefined) {
  if (typeof ofRule === "string") return ofRule === ofCall;
  return (
    Array.isArray(ofCall) &&
    ofRule[0] === ofCall[0] &&
    (ofRule.length < 2 || jsonEqual(ofRule[1], ofCall[1]))
  );
}

function sameCallAroundTheHole(
  ofRule: unknown[],
  ofCall: ItxExpression[number] | undefined,
): AroundTheHole {
  if (!Array.isArray(ofCall) || ofRule[0] !== ofCall[0]) return "other";
  const pinned = ofRule.slice(1);
  const open = pinned.findIndex(isItxExpressionHole);
  const compared = open === -1 ? pinned : pinned.slice(0, open);
  if (ofCall.length - 1 < compared.length) return "other";
  const beyond = open === -1 && ofCall.length - 1 > pinned.length;
  return worstOf([
    ...compared.map((value, index) => sameAroundTheHole(value, ofCall[index + 1])),
    beyond ? "more" : "same",
  ]);
}

type AroundTheHole = "same" | "more" | "other";
const worstOf = (all: AroundTheHole[]): AroundTheHole =>
  all.includes("other") ? "other" : all.includes("more") ? "more" : "same";

const isJsonList = (value: unknown): value is unknown[] => Array.isArray(value);

const isJsonObject = (value: unknown): value is Record<string, unknown> =>
  value instanceof Object && !Array.isArray(value);

function sameAroundTheHole(pinned: unknown, given: unknown): AroundTheHole {
  if (isItxExpressionHole(pinned)) return "same";
  if (isJsonList(pinned)) {
    if (!isJsonList(given) || given.length < pinned.length) return "other";
    return worstOf([
      ...pinned.map((value, index) => sameAroundTheHole(value, given[index])),
      given.length > pinned.length ? "more" : "same",
    ]);
  }
  if (!isJsonObject(pinned)) return jsonEqual(pinned, given) ? "same" : "other";
  if (!isJsonObject(given)) return "other";
  const merges = pinned[ITX_EXPRESSION_MERGE_KEY] === true;
  const keys = Object.keys(pinned).filter((key) => key !== ITX_EXPRESSION_MERGE_KEY);
  return worstOf([
    ...keys.map((key) =>
      Object.hasOwn(given, key) ? sameAroundTheHole(pinned[key], given[key]) : "other",
    ),
    merges || Object.keys(given).length === keys.length ? "same" : "more",
  ]);
}

function givenAroundTheHole(ofRule: unknown[], ofCall: unknown[]): unknown[] {
  const pinned = ofRule.slice(1);
  const open = pinned.findIndex(isItxExpressionHole);
  if (open !== -1) return ofCall.slice(open + 1);
  const found = pinned.flatMap((value, index) => givenInside(value, ofCall[index + 1]));
  return found.slice(0, 1);
}

function givenInside(pinned: unknown, given: unknown): unknown[] {
  if (isItxExpressionHole(pinned)) return [given];
  if (isJsonList(pinned) && isJsonList(given))
    return pinned.flatMap((value, index) => givenInside(value, given[index]));
  if (!isJsonObject(pinned) || !isJsonObject(given)) return [];
  const keys = Object.keys(pinned).filter((key) => key !== ITX_EXPRESSION_MERGE_KEY);
  const nested = keys.flatMap((key) => givenInside(pinned[key], given[key]));
  if (nested.length > 0 || pinned[ITX_EXPRESSION_MERGE_KEY] !== true) return nested;
  return [Object.fromEntries(Object.entries(given).filter(([key]) => !keys.includes(key)))];
}

export function refuseMoreArguments(finder: string, more: readonly unknown[]): void {
  if (more.length > 0)
    throw codedError(
      "INVALID_INPUT",
      `${finder} takes no argument after its own, and got ${more.length} more`,
    );
}

export type HeldRule = ActRule | { verb: string; steps: ItxExpression };

export function rulesWithRowsUnder(
  rules: readonly ActRule[],
  rows: readonly ItxExpression[],
): HeldRule[] {
  return rules.flatMap((rule) => {
    if (rule.verb === EMAIL_SEND) return [rule];
    const name = normalizedItxExpression(rule.verb.replace(/\.\*$/, ""));
    const under = rows
      .filter((row) => row.length > name.length && name.every((step, index) => step === row[index]))
      .map((row) => [`${print(row)}.*`, row] as const);
    return [rule, ...[...new Map(under)].map(([verb, steps]) => ({ verb, steps }))];
  });
}

export function heldVerbOf(
  rules: readonly HeldRule[],
  written: ItxExpression,
  extraArgs: readonly unknown[],
  resolvedVerb: (verb: ItxExpression) => ItxExpression | null,
): VerbAct | { refused: string } | null {
  const walked = asWalked(written);
  return (
    heldAs(rules, walked.steps, walked.unread, extraArgs, resolvedVerb) ??
    (walked.opened ? heldAs(rules, written, -1, extraArgs, resolvedVerb) : null)
  );
}

function heldAs(
  rules: readonly HeldRule[],
  resolved: ItxExpression,
  unread: number,
  extraArgs: readonly unknown[],
  resolvedVerb: (verb: ItxExpression) => ItxExpression | null,
): VerbAct | { refused: string } | null {
  for (const rule of rules) {
    if (rule.verb === EMAIL_SEND) continue;
    const under = rule.verb.endsWith(".*");
    const name = under ? rule.verb.slice(0, -2) : rule.verb;
    const target = resolvedVerb("steps" in rule ? rule.steps : normalizedItxExpression(name));
    if (!target) continue;
    if (
      unread >= 0 &&
      unread <= target.length &&
      target.slice(0, unread).every((step, index) => sameStep(step, resolved[index]))
    )
      return {
        refused: `${name} waits for a member's approval, and ${String(itxExpressionStepName(resolved[unread]))}(…) here could call it unseen: write the call itself`,
      };
    if (resolved.length < target.length) continue;
    const here = target.length - 1;
    const filledIn = target[here];
    if (Array.isArray(filledIn) && containsItxExpressionHole(filledIn)) {
      const call = resolved[here];
      if (!target.slice(0, here).every((step, index) => sameStep(step, resolved[index]))) continue;
      const beside = sameCallAroundTheHole(filledIn, call);
      if (beside === "other" || !Array.isArray(call)) continue;
      if (beside === "more")
        return {
          refused: `${name} waits for a member's approval, and can be held only as the call its row makes: this call gives more than the row has a place for`,
        };
      if (resolved.length > target.length || extraArgs.length > 0)
        return {
          refused: `${name} waits for a member's approval, and can be held only as one call: names, then one call with its arguments, and nothing after it`,
        };
      return verbActOf(name, givenAroundTheHole(filledIn, call));
    }
    const same = target.every((step, index) =>
      index < here
        ? sameStep(step, resolved[index])
        : sameStep(step, resolved[index]) ||
          (typeof step === "string" && step === itxExpressionStepName(resolved[index])),
    );
    if (!same) continue;
    const from = sameStep(target[here]!, resolved[here]) ? here + 1 : here;
    const called = resolved.findIndex((step, index) => index >= from && Array.isArray(step));
    const end = called === -1 ? resolved.length - 1 : called;
    if (called === -1 && extraArgs.length === 0) continue;
    const beyond = resolved.slice(target.length, end + 1);
    const names = beyond.map((step) => itxExpressionStepName(step)).filter(Boolean);
    const act = [name, ...names].join(".");
    if (called !== -1 && (called < resolved.length - 1 || extraArgs.length > 0))
      return {
        refused: `${act} waits for a member's approval, and can be held only as one call: names, then one call with its arguments, and nothing after it`,
      };
    const call = called === -1 ? undefined : resolved[called];
    return verbActOf(act, Array.isArray(call) ? call.slice(1) : [...extraArgs]);
  }
  return null;
}

export async function withheldAct(
  act: VerbAct,
  places: readonly SecretArgPlace[],
): Promise<VerbAct> {
  const args = structuredClone(act.args);
  let withheld = false;
  for (const place of places) {
    const key = place.at(-1)!;
    const owner = place
      .slice(0, -1)
      .reduce<unknown>(
        (value, step) => (value instanceof Object ? at(value)[step] : undefined),
        args,
      );
    if (!(owner instanceof Object) || !Object.hasOwn(owner, key)) continue;
    at(owner)[key] = await withheldValue(at(owner)[key]);
    withheld = true;
  }
  return withheld ? { ...act, args, withheld: true } : act;
}

const at = (value: object) => value as Record<string | number, unknown>;
