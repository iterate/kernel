import { WorkerEntrypoint, tracing } from "cloudflare:workers";
import { codedError, releaseRpcSessions } from "iterate/lib";
import { failureKind } from "iterate/platform-retry";
import { contexts, itxHost } from "../host.ts";
import { metrics } from "../metrics.ts";
import { ruleSnapshots, type RulesSnapshotAnswer } from "./rule-snapshots.ts";

// A single read for a slow foreground caller. No application binding, cache
// write, local retry, lease clock or invocation of the expression resolver.
export class RootSnapshotRelay extends WorkerEntrypoint<unknown, { rootRead?: true }> {
  async read(version: string | undefined, probeAt: number): Promise<RulesSnapshotAnswer> {
    if (this.ctx.props?.rootRead !== true) throw codedError("FORBIDDEN", "expected a host root read");
    const entered = Date.now();
    // The receiving span can survive a lost reply. Keep only a clock
    // for joining it to the original lookup and its owner's second leg.
    tracing.getActiveSpan()?.setAttributes({ "iterate.root.relay_start_ms": String(probeAt) });
    // Observe whether this isolate happened to have an applicable table.
    // The answer always comes from the authority, even for an exact hit.
    const held = ruleSnapshots.held("/");
    const previous = held?.version;
    const remaining = held ? Math.max(0, held.expiresAt - entered) : -1;
    // Preserve the actual handler mark even when a different send wins.
    const record = (label: string, same = -1, handlerAt = -1) =>
      metrics(itxHost().metrics, "/")(
        "rule_snapshot.relay_ms",
        [Date.now() - entered, probeAt, entered, remaining, same, handlerAt],
        label,
      );
    try {
      const reply = await contexts().getByName("/").rulesSnapshot(version, undefined, probeAt);
      try {
        const result = structuredClone(reply) as RulesSnapshotAnswer;
        record(
          result.rules ? "full" : "unchanged",
          previous === undefined ? -1 : Number(previous === result.version),
          result.handlerAtMs,
        );
        return result;
      } finally {
        releaseRpcSessions([reply]);
      }
    } catch (error) {
      record(failureKind(error));
      throw error;
    }
  }
}
