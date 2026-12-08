import { DurableObject } from "cloudflare:workers";
import {
  ACT_APPROVED,
  ACT_HELD,
  ACT_HOLD_EXPIRED,
  ACT_REJECTED,
  type Act,
  actOfText,
  ActRule,
  APPROVALS_CONTEXT,
  GATE_LOCKED,
  GATE_UNLOCKED,
  type GateAnswer,
  isMailAct,
  RULE_PROPOSAL_REJECTED,
  RULE_PROPOSAL_SIGNED,
  RULE_PROPOSED,
  RULE_SET,
  ruleHolds,
  rulesTighten,
  sha256Hex,
} from "iterate/acts";
import { codedError } from "iterate/lib";
import { SECRET_PATH } from "iterate/secret-placeholder";
import type { Envelope } from "iterate/signed";
import { ApprovalRule } from "./approval.ts";
import type { Env } from "./env.ts";
import type { Signer } from "./secret/contract.ts";

export const GATE = "gate";

export type HeldAct = {
  digest: string;
  text: string;
  at: number;
  until: number;
  from?: string;
  state: "waiting" | "approved" | "rejected" | "done";
  signer?: Signer;
  reason?: string;
};

export type ProposedSecretRule = ApprovalRule & { secret: string };
export const isSecretRule = (rule: ActRule | ProposedSecretRule): rule is ProposedSecretRule =>
  "secret" in rule;

export type ProposedRule = {
  id: string;
  rule: ActRule | ProposedSecretRule;
  from?: string;
  at: number;
};

export type RuleWriter = { member: { userId: string; email: string } } | { mind: string };

export type GateFacts = GateAnswer["facts"];
export type GateState = {
  locked: boolean;
  rules: ActRule[];
  proposed: ProposedRule[];
  held: (HeldAct & { waited: boolean })[];
};
export type GateDecision = { error?: string; run?: string[] };

const HOLD_MS = 5 * 60_000;
const KEPT_MS = 24 * 60 * 60_000;
const MOST_WAITING = 50;
const MOST_RULES = 50;
const MOST_PROPOSED = 20;
const TEXT_LIMIT = 1024 * 1024;

export class ActsGate extends DurableObject<Env> {
  readonly #waiting = new Map<string, Set<() => void>>();

  async state(): Promise<GateState> {
    return {
      locked: this.#locked(),
      rules: this.#rules(),
      proposed: this.#proposed(),
      held: this.#held()
        .filter((row) => this.#live(row))
        .map((row) => ({ ...row, waited: this.#waited(row.digest) })),
    };
  }

  async act(input: {
    text: string;
    from?: string;
    wait?: boolean;
    byConfig?: boolean;
  }): Promise<GateAnswer> {
    const { text, from, wait } = input;
    if (text.length > TEXT_LIMIT)
      throw codedError("INVALID_INPUT", "an act that may wait for approval is 1 MiB at most");
    const act = actOfText(text);
    if (!act)
      throw codedError(
        "INVALID_INPUT",
        "an act is a mail or a verb's call, as iterate/acts makes it",
      );
    const digest = await sha256Hex(text);
    const key = `held:${digest}`;
    let row = this.#held().find((held) => held.digest === digest);
    if (input.byConfig && !this.#rules().some((rule) => ruleHolds(rule, act, true)))
      return { state: "free", facts: [] };
    const ruled = this.#rules().some((rule) => ruleHolds(rule, act));
    if (row?.state === "waiting" && !ruled) {
      this.ctx.storage.kv.delete(key);
      row = undefined;
    }
    if (!row) {
      if (!ruled) return { state: "free", facts: [] };
      if (this.#held().filter((held) => held.state === "waiting").length >= MOST_WAITING)
        throw codedError(
          "UNAVAILABLE",
          `${MOST_WAITING} acts wait for approval already: approve or reject some first`,
        );
      const now = Date.now();
      this.ctx.storage.kv.put<HeldAct>(key, {
        digest,
        text,
        at: now,
        until: now + (isMailAct(act) ? KEPT_MS : HOLD_MS),
        from,
        state: "waiting",
      });
      console.info({ event: "approval.act-held", digest, act: act.act, from });
      return {
        state: "held",
        digest,
        facts: factsOf({
          type: ACT_HELD,
          payload: { digest, act: act.act, summary: summaryOf(act), from },
        }),
      };
    }
    if (row.state === "waiting" && wait) {
      await this.#settled(digest, Math.min(HOLD_MS, row.until - Date.now()));
      row = this.ctx.storage.kv.get<HeldAct>(key) ?? row;
      // a call is done for its caller alone: once it stops waiting, nobody can do it
      if (row.state === "waiting" && !isMailAct(act)) this.ctx.storage.kv.delete(key);
    }
    if (row.state === "done") return { state: "done", digest, facts: [] };
    if (row.state === "rejected")
      return {
        state: "rejected",
        digest,
        reason: row.reason || "",
        by: row.signer?.principal.email || row.signer?.principal.actor || "a member",
        facts: [],
      };
    if (row.state === "waiting") {
      if (!wait) return { state: "held", digest, facts: [] };
      console.info({ event: "approval.hold-expired", digest });
      return {
        state: "waiting",
        digest,
        facts: factsOf({ type: ACT_HOLD_EXPIRED, payload: { digest } }),
      };
    }
    // no await from the read above to this mark: one approval does the act once
    this.ctx.storage.kv.put<HeldAct>(key, { ...row, state: "done" });
    return { state: "go", digest, facts: [] };
  }

  async approved(digest: string): Promise<{ digest: string; text: string; from?: string } | null> {
    const row = this.#held().find((held) => held.digest === digest);
    if (row?.state !== "approved") return null;
    return { digest, text: row.text, from: row.from };
  }

  // Only mail approvals are restored on delivery failure; a verb may already have acted.
  async notDone(digest: string): Promise<void> {
    const key = `held:${digest}`;
    const row = this.ctx.storage.kv.get<HeldAct>(key);
    const act = row && actOfText(row.text);
    if (row?.state !== "done" || !row.signer || !act || !isMailAct(act)) return;
    this.ctx.storage.kv.put<HeldAct>(key, { ...row, state: "approved" });
    console.info({ event: "approval.act-given-back", digest });
  }

  async setRules(input: {
    rules: unknown;
    by: RuleWriter;
  }): Promise<{ rules: ActRule[]; facts: GateFacts }> {
    const rules = rulesOf(input.rules);
    const before = this.#rules();
    if (this.#locked()) {
      if ("mind" in input.by)
        throw codedError(
          "FORBIDDEN",
          "the approval rules are locked: the mind's code proposes a rule with itx.approvals.propose(rule), and a member signs it on /secrets/approvals",
        );
      if (!rulesTighten(before, rules))
        throw codedError(
          "FORBIDDEN",
          "the approval rules are locked: a change that holds less needs a member's signed statement",
        );
    }
    this.#setRules(rules);
    return { rules, facts: factsOf({ type: RULE_SET, payload: { rules, by: input.by } }) };
  }

  async propose(input: {
    rule: unknown;
    from?: string;
  }): Promise<{ id: string; facts: GateFacts }> {
    const rule = proposedRuleOf(input.rule);
    const id = (await sha256Hex(JSON.stringify(rule))).slice(0, 16);
    const known = this.#proposed().some((proposal) => proposal.id === id);
    if (!known && this.#proposed().length >= MOST_PROPOSED)
      throw codedError("UNAVAILABLE", `${MOST_PROPOSED} proposed rules wait already`);
    if (known) return { id, facts: [] };
    this.ctx.storage.kv.put<ProposedRule>(`proposed:${id}`, {
      id,
      rule,
      at: Date.now(),
      from: input.from,
    });
    console.info({
      event: "approval.rule-proposed",
      id,
      ...(isSecretRule(rule) ? { secret: rule.secret } : { verb: rule.verb }),
    });
    return {
      id,
      facts: factsOf({
        type: RULE_PROPOSED,
        payload: { id, rule, from: input.from },
      }),
    };
  }

  async proposalTaken(id: string, secret: string, rule: unknown): Promise<{ facts: GateFacts }> {
    const proposal = this.ctx.storage.kv.get<ProposedRule>(`proposed:${id}`);
    if (!proposal || !isSecretRule(proposal.rule) || proposal.rule.secret !== secret)
      return { facts: [] };
    const { secret: _path, ...proposed } = proposal.rule;
    const signed = ApprovalRule.safeParse(rule);
    if (!signed.success || JSON.stringify(signed.data) !== JSON.stringify(proposed))
      return { facts: [] };
    this.ctx.storage.kv.delete(`proposed:${id}`);
    return {
      facts: factsOf({
        type: RULE_PROPOSAL_SIGNED,
        payload: { id, secret, ...askerOf(proposal) },
      }),
    };
  }

  async rejectProposal(input: {
    id: string;
    by: { userId: string; email: string };
  }): Promise<{ facts: GateFacts }> {
    const proposal = this.ctx.storage.kv.get<ProposedRule>(`proposed:${input.id}`);
    if (!proposal) return { facts: [] };
    this.ctx.storage.kv.delete(`proposed:${input.id}`);
    console.info({ event: "approval.rule-proposal-rejected", id: input.id });
    return {
      facts: factsOf({
        type: RULE_PROPOSAL_REJECTED,
        payload: { id: input.id, rule: proposal.rule, by: input.by, ...askerOf(proposal) },
      }),
    };
  }

  async decide(envelope: Envelope): Promise<{ result: GateDecision; facts: GateFacts }> {
    const verified = await this.env.AUTH.verify(envelope);
    if ("refused" in verified) {
      console.info({ event: "approval.statement-refused", reason: verified.refused });
      return { result: { error: verified.refused }, facts: [] };
    }
    const { statement } = verified;
    const signer: Signer = {
      principal: verified.signer.principal,
      key: verified.signer.key,
      label: verified.signer.label,
      userVerified: verified.signer.userVerified,
    };
    const refuse = (error: string) => {
      console.info({ event: "approval.statement-refused", reason: error, type: statement.type });
      return { result: { error }, facts: [] };
    };
    const done = (type: string, payload: Record<string, unknown>, result: GateDecision = {}) => {
      console.info({ event: type.replace("events.iterate.com/approval/", "approval.") });
      return {
        result,
        facts: factsOf({ type, payload: { ...payload, signer, signed: envelope } }),
      };
    };
    if (statement.path !== APPROVALS_CONTEXT)
      return refuse(`the statement is about ${statement.path}, not ${APPROVALS_CONTEXT}`);
    if (!verified.signer.member)
      return refuse("only a member's key approves, rejects, changes a rule or locks");
    if (verified.signer.userVerified === false)
      return refuse("the passkey did not check that it is you, by a PIN, a fingerprint or a face");
    if (statement.type === GATE_LOCKED || statement.type === GATE_UNLOCKED) {
      this.ctx.storage.kv.put("locked", statement.type === GATE_LOCKED);
      return done(statement.type, {});
    }
    if (statement.type === RULE_SET) {
      let rules: ActRule[];
      try {
        rules = rulesOf(statement.payload?.rules);
      } catch (error) {
        return refuse(error instanceof Error ? error.message : String(error));
      }
      this.#setRules(rules);
      const proposal = statement.payload?.proposal;
      if (typeof proposal !== "string") return done(RULE_SET, { rules });
      const asked = this.ctx.storage.kv.get<ProposedRule>(`proposed:${proposal}`);
      this.ctx.storage.kv.delete(`proposed:${proposal}`);
      return done(RULE_SET, { rules, proposal, ...askerOf(asked) });
    }
    if (statement.type !== ACT_APPROVED && statement.type !== ACT_REJECTED)
      return refuse(`the gate does not act on ${statement.type}`);
    const digests = statement.about || [];
    if (!digests.length) return refuse("the statement names no act");
    const held = digests
      .map((digest) => this.ctx.storage.kv.get<HeldAct>(`held:${digest}`))
      .filter((row) => !!row);
    if (
      held.length !== digests.length ||
      held.some((row) => row.state !== "waiting" || !this.#live(row))
    )
      return refuse("an act it names waits no more: a call ends when its caller stops waiting");
    const reason = statement.payload?.reason;
    const approved = statement.type === ACT_APPROVED;
    if (!approved && (typeof reason !== "string" || !reason.trim()))
      return refuse("a rejection names its reason");
    for (const row of held)
      this.ctx.storage.kv.put<HeldAct>(`held:${row.digest}`, {
        ...row,
        state: approved ? "approved" : "rejected",
        signer,
        ...(!approved && { reason: String(reason) }),
      });
    // a mail nobody waits for is sent by the mind now: its sender reads the outcome later
    const run = approved
      ? held.filter((row) => !this.#waited(row.digest)).map((row) => row.digest)
      : [];
    for (const digest of digests) this.#wake(digest);
    return approved
      ? done(ACT_APPROVED, { digests }, { run })
      : done(ACT_REJECTED, { digests, reason: String(reason) });
  }

  #locked(): boolean {
    return this.ctx.storage.kv.get<boolean>("locked") ?? false;
  }

  #rules(): ActRule[] {
    return this.ctx.storage.kv.get<ActRule[]>("rules") ?? [];
  }

  #setRules(rules: ActRule[]) {
    this.ctx.storage.kv.put("rules", rules);
    console.info({ event: "approval.rule-set", rules });
  }

  // THE ONE TEST OF WHAT WAITS FOR A MEMBER, read by the page and by `approvals.waiting()`: a mail
  // waits its day, a call only while its caller waits for it.
  #live(row: HeldAct): boolean {
    if (row.state !== "waiting" && row.state !== "approved") return false;
    if (row.until <= Date.now()) return false;
    const act = actOfText(row.text);
    return (!!act && isMailAct(act)) || this.#waited(row.digest);
  }

  #waited(digest: string): boolean {
    return Boolean(this.#waiting.get(digest)?.size);
  }

  #proposed(): ProposedRule[] {
    return [...this.ctx.storage.kv.list<ProposedRule>({ prefix: "proposed:" })]
      .map(([, proposal]) => proposal)
      .sort((a, b) => a.at - b.at);
  }

  #held(): HeldAct[] {
    const now = Date.now();
    const rows: HeldAct[] = [];
    for (const [key, row] of this.ctx.storage.kv.list<HeldAct>({ prefix: "held:" }))
      if (row.until > now) rows.push(row);
      else this.ctx.storage.kv.delete(key);
    return rows;
  }

  #settled(digest: string, ms: number): Promise<void> {
    return new Promise((settle) => {
      const waiters = this.#waiting.get(digest) ?? new Set();
      this.#waiting.set(digest, waiters);
      const done = () => {
        clearTimeout(timer);
        waiters.delete(done);
        settle();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
    });
  }

  #wake(digest: string) {
    for (const done of [...(this.#waiting.get(digest) ?? [])]) done();
    this.#waiting.delete(digest);
  }
}

const askerOf = (proposal: ProposedRule | undefined) =>
  proposal?.from ? { from: proposal.from } : {};

const factsOf = (event: { type: string; payload: Record<string, unknown> }): GateFacts => [
  { path: APPROVALS_CONTEXT, events: [event] },
];

function rulesOf(given: unknown): ActRule[] {
  if (!Array.isArray(given) || given.length > MOST_RULES)
    throw codedError("INVALID_INPUT", `the rules are a list of ${MOST_RULES} at most`);
  const rules = given.map((rule) => {
    const parsed = ActRule.safeParse(rule);
    if (!parsed.success) throw codedError("INVALID_INPUT", problemsOf(parsed.error));
    return parsed.data;
  });
  const byVerb = new Map(rules.map((rule) => [rule.verb, rule]));
  return [...byVerb.values()].sort((a, b) => (a.verb < b.verb ? -1 : 1));
}

function proposedRuleOf(given: unknown): ActRule | ProposedSecretRule {
  const fields = new Map<string, unknown>(Object.entries(Object(given)));
  const secret = fields.get("secret");
  if (secret === undefined) {
    const act = ActRule.safeParse(given);
    if (!act.success) throw codedError("INVALID_INPUT", problemsOf(act.error));
    return act.data;
  }
  if (typeof secret !== "string" || !SECRET_PATH.test(secret))
    throw codedError("INVALID_INPUT", "a rule for a secret names it as /secrets/<name>");
  fields.delete("secret");
  const rule = ApprovalRule.safeParse(Object.fromEntries(fields));
  if (!rule.success) throw codedError("INVALID_INPUT", problemsOf(rule.error));
  return { secret, ...rule.data };
}

const problemsOf = (error: { issues: { message: string }[] }) =>
  error.issues.map((issue) => issue.message).join("; ");

export function summaryOf(act: Act): string {
  if (isMailAct(act)) return `Mail to ${[...act.to, ...act.cc].join(", ")}: ${act.subject}`;
  return act.act;
}
