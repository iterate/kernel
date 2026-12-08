import type { Caller, ItxHostRootContext } from "core-itx";
import type { ActRule } from "iterate/acts";
import { releasedAnswer, reportIssue } from "iterate/lib";
import type { Door, ProposedBy } from "iterate/workers";
import { hopCaller } from "./hop-caller.ts";

export const APPROVALS_ROOT_DESCRIPTION =
  "what waits for a member's signed yes before it is done: `approvals.rules()` → { locked, rules } · `approvals.waiting()` → { acts, requests, proposed }: what waits for a member's yes now, as /secrets/approvals shows it (a row's `state` \"waiting\" asks for a yes; \"approved\" is being carried out) · `approvals.setRules([{ verb, to?, notTo?, exceptConfig? }])` replaces the rules while they are open (not locked) · `approvals.propose({ verb, to?, notTo?, exceptConfig? })` → { id, signAt } asks a member to sign one rule at `signAt`; with `{ secret, methods, hosts, jsonStrings?, freePaths? }`, where `secret` is a secret's path, it proposes a rule for a request with that secret; a path of `freePaths` that ends with `/` frees every path under it, and one that does not frees that path alone (`/gmail/v1/users/me/drafts`: a draft goes, each send waits); a proposal holds nothing, and only a member puts a rule for a secret in force, so this is the one way for code or an agent to get one. A rule's `verb` is `email.send` (with `to: [\"*@example.com\"]` for mail to some recipients alone, or `notTo: [\"*@example.com\"]` for mail to anyone else), one verb such as `itx.whatsapp.sendMessage`, or every verb under a name, `itx.whatsapp.*`. `exceptConfig: true` leaves free what the published config or an app that it loads does: the rule then holds what an agent, a script or a person calls. A held call waits for the member while its caller waits, five minutes at most, then throws and is gone: call it again. A held mail waits a day, and is sent when a member approves it · `approvals.proposeStatement({ path, type, payload, signerEmail?, next? })` → { draft, signAt, expires } asks a person to sign one event at `signAt`, a page with no sign-in, for a day; signed, it lands on `path` with the person as `event.source.signer`, the one field to trust (never the payload). A member signs at any path; anyone else at their own context alone, `/people/<address>`. `event.source.signer.member` says which: check that it is `true` where you want a member's word. `signerEmail`: the one person whose passkey the page takes. The context that called is told when it is signed: the fact `events.iterate.com/approval/statement-signed` { draft, path, type, idempotencyKey, signer } lands on its own log, and the fact on `/approvals` that ends a proposed rule names the context that called as `from`";

type SecretRuleProposal = {
  secret: string;
  methods: string[];
  hosts: string[];
  jsonStrings?: string[];
  freePaths?: string[];
};

export function approvalsRoot(
  context: ItxHostRootContext,
  egress: Pick<
    Door,
    "actRules" | "waitingApprovals" | "setActRules" | "proposeActRule" | "proposeStatement"
  >,
  controlPlaneOrigin: string,
) {
  const from = () => hopCaller(context);
  const record = async (
    facts: Awaited<ReturnType<Door["setActRules"]>>["facts"],
  ) => {
    for (const { path, events } of facts)
      await context
        .context(path)
        .invoke(["itx", "builtins", ["append", ...events]], [], {
          ...from(),
          platform: true,
        })
        .catch((error: unknown) =>
          reportIssue("approval.facts-not-recorded", error, { path }),
        );
  };
  return {
    rules: () => releasedAnswer(egress.actRules()),
    waiting: () => releasedAnswer(egress.waitingApprovals()),
    setRules: async (rules: ActRule[]) => {
      const set = await releasedAnswer(
        egress.setActRules({ rules, from: from().path || context.path }),
      );
      await record(set.facts);
      return set.rules;
    },
    propose: async (rule: ActRule | SecretRuleProposal) => {
      const proposed = await releasedAnswer(
        egress.proposeActRule({ rule, from: from().path || context.path }),
      );
      await record(proposed.facts);
      return {
        id: proposed.id,
        signAt: `${controlPlaneOrigin}/secrets/approvals#proposed`,
      };
    },
    proposeStatement: async (input: {
      path: string;
      type: string;
      payload?: Record<string, unknown>;
      signerEmail?: string;
      next?: string;
    }) => {
      const { draft, signAt, expires } = await releasedAnswer(
        egress.proposeStatement({
          path: input.path,
          type: input.type,
          payload: input.payload,
          signerEmail: input.signerEmail,
          next: input.next,
          from: from().path || context.path,
          by: proposedBy(from()),
        }),
      );
      return { draft, signAt, expires };
    },
  };
}

function proposedBy(caller: Caller): ProposedBy {
  if (caller.principal)
    return { kind: "member", email: caller.principal.email || undefined };
  if (caller.person?.email)
    return { kind: "person", email: caller.person.email };
  if (caller.person) return { kind: "guest", name: caller.person.name };
  if (caller.mind) return { kind: "mind", hostname: caller.mind.hostname };
  return { kind: "code" };
}
