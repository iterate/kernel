import { type ActRule, EMAIL_SEND } from "iterate/acts";
import { releasedAnswer, reportIssue } from "iterate/lib";
import type { Door } from "iterate/workers";

/** THE VAULT'S GATE AS THE KERNEL ASKS IT (core-itx `ItxHost.acts`), through the boundary. Each
 *  answer is copied and released: iterate/lib `releasedAnswer` says why. `boundary` is read at
 *  each call: the binding is not there when this is first read. */
export function gateOf(boundary: () => Pick<Door, "actRules" | "act">) {
  return {
    verbRules: heldVerbRules(() => releasedAnswer(boundary().actRules())),
    ask: (input: Parameters<Door["act"]>[0]) => releasedAnswer(boundary().act(input)),
  };
}

/** THE VERB RULES FOR THE KERNEL'S HOLD (core-itx `ItxHost.acts`), read from the vault's gate and
 *  kept for `keptMs`: the kernel asks on every call a context resolves by its own table, so a new
 *  rule holds within that time. A read that fails is reported, and the rules last read stand: a
 *  vault that cannot be reached must not stop every call of the mind, nor lift a rule. Before the
 *  first read there are no rules to stand, and an empty list would lift them all: so that failure
 *  fails the call, nothing is kept, and the next call reads again.
 *
 *  The rules are kept, never the read's promise: its I/O is the request's that started it, and
 *  workerd cancels a request that waits on another request's I/O at once, as "hung". So before the
 *  first read, each call reads the rules itself.
 *
 *  ONE CALL READS RULES THAT ARE TOO OLD, and the calls beside it take the rules last read and
 *  wait for nothing. Each of them read for itself before: / got some 27 reads a second on
 *  30 Nov 2026, as many as 285 in one millisecond, each three Workers away, and every call waited
 *  for its own. So a new rule holds within `keptMs` and the time of one read. A read that has not
 *  answered after `keptMs` may be a request's that has ended: the next call reads again. */
export function heldVerbRules(
  read: () => Promise<{ rules: ActRule[] }>,
  keptMs = 5_000,
): () => Promise<readonly ActRule[]> {
  let last: readonly ActRule[] | undefined;
  let keptUntil = 0;
  let readingSince = 0;
  return async () => {
    if (last && keptUntil > Date.now()) return last;
    if (last && readingSince + keptMs > Date.now()) return last;
    readingSince = Date.now();
    try {
      const { rules } = await read();
      last = rules.filter((rule) => rule.verb !== EMAIL_SEND);
    } catch (error) {
      reportIssue("approval.rules-not-read", error);
      if (!last) throw error;
    } finally {
      readingSince = 0;
    }
    keptUntil = Date.now() + keptMs;
    return last;
  };
}
