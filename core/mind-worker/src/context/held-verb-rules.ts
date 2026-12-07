import { type ActRule, EMAIL_SEND } from "iterate/acts";
import { releasedAnswer, reportIssue } from "iterate/lib";
import type { Door } from "iterate/workers";

export function gateOf(boundary: () => Pick<Door, "actRules" | "act">) {
  return {
    verbRules: heldVerbRules(() => releasedAnswer(boundary().actRules())),
    ask: (input: Parameters<Door["act"]>[0]) => releasedAnswer(boundary().act(input)),
  };
}

export function heldVerbRules(
  read: () => Promise<{ rules: ActRule[] }>,
  keptMs = 5_000,
  oldestMs = 30_000,
): () => Promise<readonly ActRule[]> {
  let last: readonly ActRule[] | undefined;
  let keptUntil = 0;
  let confirmedAt = 0;
  let reads = 0;
  let newestAnswered = 0;
  let reading = { read: 0, since: 0 };
  return async () => {
    const now = Date.now();
    if (last && keptUntil > now) return last;
    if (last && reading.since + keptMs > now && confirmedAt + oldestMs > now) return last;
    const mine = (reads += 1);
    reading = { read: mine, since: now };
    try {
      const { rules } = await read();
      const newest = mine > newestAnswered;
      last = newest || !last ? rules.filter((rule) => rule.verb !== EMAIL_SEND) : last;
      if (newest) {
        newestAnswered = mine;
        confirmedAt = Date.now();
      }
    } catch (error) {
      reportIssue("approval.rules-not-read", error);
      if (!last) throw error;
    } finally {
      if (reading.read === mine) reading = { read: 0, since: 0 };
    }
    keptUntil = Date.now() + keptMs;
    return last;
  };
}
