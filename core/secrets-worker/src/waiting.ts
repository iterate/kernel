// WHAT WAITS FOR A MEMBER'S YES NOW, read once for every reader: the approvals page draws it and
// `itx.approvals.waiting()` answers it (the Dash counts it). The gate and each secret say what of
// theirs still waits (acts-gate.ts `#live`, the secret's held rows), so no reader keeps a rule of
// its own about when a hold ends.
import { actOfText, type WaitingApprovals } from "iterate/acts";
import type { SecretBodyField } from "iterate/api";
import { summaryOf as actSummaryOf, type GateState } from "./acts-gate.ts";
import type { ApprovalRule, HeldRequest } from "./approval.ts";
import type { HeldRow } from "./secret/durable-object.ts";

export type WaitingDeps = {
  index: { paths(): Promise<string[]>; remove(path: string): Promise<void> };
  secretOf(path: string): {
    approvals(
      path: string,
    ): Promise<{ rule: ApprovalRule | null; held: HeldRow[]; bodyFields?: SecretBodyField[] }>;
  };
  gate: { state(): Promise<GateState> };
};

export type SecretApprovals = {
  path: string;
  rule: ApprovalRule | null;
  held: HeldRow[];
  bodyFields?: SecretBodyField[];
};

export async function liveApprovals(
  deps: WaitingDeps,
): Promise<{ gate: GateState; secrets: SecretApprovals[] }> {
  const secrets: SecretApprovals[] = [];
  for (const path of await deps.index.paths()) {
    const { rule, held, bodyFields } = await deps.secretOf(path).approvals(path);
    if (!rule && !held.length) await deps.index.remove(path);
    else secrets.push({ path, rule, held: held.sort((a, b) => b.at - a.at), bodyFields });
  }
  return { gate: await deps.gate.state(), secrets };
}

export async function waitingApprovals(deps: WaitingDeps): Promise<WaitingApprovals> {
  const { gate, secrets } = await liveApprovals(deps);
  const shown = (state: string) => (state === "approved" ? "approved" : "waiting");
  return {
    acts: gate.held.map(({ digest, text, from, at, state }) => {
      const act = actOfText(text);
      return {
        digest,
        summary: act ? actSummaryOf(act) : "An act the vault cannot read",
        ...(from && { from }),
        at,
        state: shown(state),
      };
    }),
    requests: secrets.flatMap(({ path, held }) =>
      held.map(({ digest, text, from, at, state }) => ({
        secret: path,
        digest,
        summary: requestSummaryOf(text),
        ...(from && { from }),
        at,
        state: shown(state),
      })),
    ),
    proposed: gate.proposed.map(({ id, rule, from, at }) => ({
      id,
      rule,
      ...(from && { from }),
      at,
    })),
  };
}

export function requestSummaryOf(text: string): string {
  const held = JSON.parse(text) as HeldRequest;
  return `${held.method} ${held.url}`;
}
