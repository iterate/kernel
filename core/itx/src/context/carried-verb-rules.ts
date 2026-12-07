import type { ActRule } from "iterate/acts";
import type { Caller } from "../caller.ts";

export const CARRIED_MS = 1_000;

export function withVerbRules(caller: Caller, rules: readonly ActRule[]): Caller {
  return { ...caller, verbRules: { rules, sentAt: Date.now() } };
}

export class CarriedVerbRules {
  readonly #ofCall = new WeakMap<Caller, readonly ActRule[]>();

  entered(caller: Caller): Caller {
    const { verbRules, ...asCalled } = caller;
    if (!verbRules) return caller;
    if (!asCalled.platform && Math.abs(Date.now() - verbRules.sentAt) < CARRIED_MS)
      this.#ofCall.set(asCalled, verbRules.rules);
    return asCalled;
  }

  has(caller: Caller): boolean {
    return this.#ofCall.has(caller);
  }

  take(caller: Caller): Promise<readonly ActRule[]> | undefined {
    const rules = this.#ofCall.get(caller);
    this.#ofCall.delete(caller);
    return rules && Promise.resolve(rules);
  }
}
