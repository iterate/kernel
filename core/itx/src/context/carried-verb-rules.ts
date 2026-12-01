// THE GATE'S VERB RULES THAT A CALL BRINGS WITH IT (`Caller.verbRules`). A resolver with no object
// behind it (a script's, an agent's, loaded code's) reads the gate's rules beside its route
// (./itx-expression-rewriting.ts `#dispatch`), and the context where its call arrives read them
// again for itself: after 5 s of quiet that read was on the call's path, and from a context far
// from the vault it was the longest step of the call (measured 1 Dec 2026 on iterate.com: 42 to
// 44 ms from a context in LHR, of a first call of 137 ms; 13 to 17 ms from its caller in AMS). So
// the caller sends the rules it has just read, and the context takes them for that one call.
//
// THE RULES ARE NO OLDER THAN THE CONTEXT'S OWN WOULD BE: both are the host's `acts.verbRules`,
// which keeps a read for as long in the caller's isolate as in the context's. A call that was on
// its way for longer than `CARRIED_MS` brings none: the context reads its own, as before.
//
// ONE CALL, ONE USE: the rules are of the caller object that the call arrived with, and are taken
// once. A call that the context sends on, and a second ask of the same call (after a member's
// yes, minutes later), read the gate themselves.
import type { ActRule } from "iterate/acts";
import type { Caller } from "../caller.ts";

export const CARRIED_MS = 1_000;

/** `caller` with the rules that its resolver has just read, for the context that it calls. */
export function withVerbRules(caller: Caller, rules: readonly ActRule[]): Caller {
  return { ...caller, verbRules: { rules, sentAt: Date.now() } };
}

export class CarriedVerbRules {
  readonly #ofCall = new WeakMap<Caller, readonly ActRule[]>();

  /** The caller as the context runs the call: without the rules, which are kept for the call
   *  when they are fresh. The platform's own call is held by no rule, and brings none. */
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
