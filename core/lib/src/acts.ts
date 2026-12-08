import { z } from "zod";
import { MAIL_HOPS_HEADER, mailHopsOf, reportIssue } from "./lib.ts";

export const APPROVALS_CONTEXT = "/approvals";

export const ACT_HELD = "events.iterate.com/approval/act-held";
export const ACT_APPROVED = "events.iterate.com/approval/act-approved";
export const ACT_REJECTED = "events.iterate.com/approval/act-rejected";
export const ACT_HOLD_EXPIRED = "events.iterate.com/approval/hold-expired";
export const ACT_DONE = "events.iterate.com/approval/act-done";
export const RULE_SET = "events.iterate.com/approval/rule-set";
export const RULE_PROPOSED = "events.iterate.com/approval/rule-proposed";
export const RULE_PROPOSAL_REJECTED = "events.iterate.com/approval/rule-proposal-rejected";
export const RULE_PROPOSAL_SIGNED = "events.iterate.com/approval/rule-proposal-signed";
export const STATEMENT_SIGNED = "events.iterate.com/approval/statement-signed";
export const GATE_LOCKED = "events.iterate.com/approval/locked";
export const GATE_UNLOCKED = "events.iterate.com/approval/unlocked";

export const RUN_ACTS_HEADER = "x-iterate-run-acts";

export function runApprovedActs(
  answer: Response,
  run: (digest: string) => Promise<unknown>,
): { answer: Response; ran: Promise<void> } {
  const header = answer.headers.get(RUN_ACTS_HEADER);
  if (!header) return { answer, ran: Promise.resolve() };
  const headers = new Headers(answer.headers);
  headers.delete(RUN_ACTS_HEADER);
  const digests = header.split(",").filter((digest) => /^[0-9a-f]{64}$/.test(digest));
  if (digests.length !== header.split(",").length)
    reportIssue("approval.run-unreadable", new Error("the vault named an act by no id"));
  const ran = Promise.all(
    digests.map((digest) =>
      run(digest).catch((error: unknown) => reportIssue("approval.act-not-run", error, { digest })),
    ),
  ).then(() => {});
  return {
    answer: new Response(answer.body, {
      status: answer.status,
      statusText: answer.statusText,
      headers,
    }),
    ran,
  };
}

export const EMAIL_SEND = "email.send";

const Recipients = z
  .array(
    z
      .string()
      .regex(
        /^(?:\*|(?:\*|[^@\s*]+)@[^@\s*]+)$/,
        "a recipient is jo@example.com, *@example.com or *",
      ),
  )
  .min(1)
  .optional();
const sortedPatterns = (patterns: string[]) =>
  [...new Set(patterns.map((pattern) => pattern.toLowerCase()))].sort();

export const ActRule = z
  .object({
    verb: z
      .string()
      .regex(
        /^(?:email\.send|itx(?:\.[a-zA-Z][a-zA-Z0-9]*)+(?:\.\*)?)$/,
        "a rule names email.send, a verb such as itx.whatsapp.sendMessage, or itx.whatsapp.*",
      ),
    to: Recipients,
    notTo: Recipients,
    exceptConfig: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (rule) => (!rule.to && !rule.notTo) || rule.verb === EMAIL_SEND,
    "only a rule for email.send names recipients",
  )
  .refine((rule) => !rule.to || !rule.notTo, "a rule names `to` or `notTo`, not both")
  .transform(({ verb, to, notTo, exceptConfig }) => ({
    verb,
    ...(to && { to: sortedPatterns(to) }),
    ...(notTo && { notTo: sortedPatterns(notTo) }),
    ...(exceptConfig && { exceptConfig }),
  }));
export type ActRule = z.infer<typeof ActRule>;

const MailAct = z.strictObject({
  act: z.literal(EMAIL_SEND),
  from: z.string(),
  fromName: z.string(),
  replyTo: z.string().nullable(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  subject: z.string(),
  text: z.string().nullable(),
  html: z.string().nullable(),
  inReplyTo: z.string().nullable(),
  references: z.string().nullable(),
  attachments: z.array(
    z.strictObject({
      filename: z.string(),
      contentType: z.string(),
      size: z.number(),
      sha256: z.string(),
      path: z.string().nullable(),
    }),
  ),
});
export type MailAct = z.infer<typeof MailAct>;

const VerbAct = z.strictObject({
  act: z.string().startsWith("itx."),
  args: z.array(z.unknown()),
  at: z.string().startsWith("/").optional(),
  byLoadedCode: z.literal(true).optional(),
  byRow: z.literal(true).optional(),
  resolved: z.string().optional(),
  withheld: z.literal(true).optional(),
});

export const withheldValue = async (value: unknown): Promise<string> =>
  `withheld secret, sha256:${await sha256Hex(JSON.stringify(value))}`;
export type VerbAct = z.infer<typeof VerbAct>;

const Act = z.union([MailAct, VerbAct]);
export type Act = z.infer<typeof Act>;

export const isMailAct = (act: Act): act is MailAct => act.act === EMAIL_SEND;

export function actOfText(text: string): Act | null {
  try {
    return Act.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

export const actText = (act: Act): string => JSON.stringify(act);

type MailToSend = {
  from: { email: string; name: string };
  to: string[];
  cc: string[];
  subject: string;
  text?: string;
  html?: string;
  headers: Record<string, string>;
  attachments: { filename: string; contentType: string; content: Uint8Array; path?: string }[];
};

export async function mailActOf(message: MailToSend): Promise<MailAct> {
  const header = (name: string) =>
    Object.entries(message.headers).find(([key]) => key.toLowerCase() === name)?.[1] || null;
  return {
    act: EMAIL_SEND,
    from: message.from.email.toLowerCase(),
    fromName: message.from.name,
    replyTo: header("reply-to"),
    to: message.to,
    cc: message.cc,
    subject: message.subject,
    text: message.text || null,
    html: message.html || null,
    inReplyTo: header("in-reply-to"),
    references: header("references"),
    attachments: await Promise.all(
      message.attachments.map(async ({ filename, contentType, content, path }) => ({
        filename,
        contentType,
        size: content.byteLength,
        sha256: await sha256Hex(content),
        path: path || null,
      })),
    ),
  };
}

const BARE_ADDRESS = /^[^\s<>",;:()[\]\\@]+@(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+$/;

export function recipientsRefusal(recipients: readonly string[]): string | null {
  const at = recipients.findIndex((recipient) => !BARE_ADDRESS.test(recipient));
  if (at < 0) return null;
  return `name each recipient by its address alone, as jo@example.com: ${JSON.stringify(recipients[at]!.slice(0, 80))} is not one`;
}

export function mailHeaderRefusal(
  act: Pick<MailAct, "subject" | "fromName" | "replyTo" | "inReplyTo" | "references">,
): string | null {
  const odd = Object.entries({
    "the subject": act.subject,
    "the sender's name": act.fromName,
    "Reply-To": act.replyTo,
    "In-Reply-To": act.inReplyTo,
    References: act.references,
  }).find(([, value]) => value && /[\r\n]/.test(value));
  return odd ? `a mail's header is one line, and ${odd[0]} has a line break` : null;
}

export function mailHeadersOf(act: MailAct, given: Record<string, string>): Record<string, string> {
  const valueOf = (header: string) =>
    Object.entries(given).find(([name]) => name.toLowerCase() === header.toLowerCase())?.[1];
  const automatic = valueOf("auto-submitted");
  const hops = mailHopsOf(valueOf(MAIL_HOPS_HEADER));
  return Object.fromEntries(
    Object.entries({
      "Reply-To": act.replyTo,
      "In-Reply-To": act.inReplyTo,
      References: act.references,
      "Auto-Submitted": automatic && /^auto-(?:generated|replied)$/.test(automatic) && automatic,
      [MAIL_HOPS_HEADER]: hops && String(hops),
    }).filter((header): header is [string, string] => Boolean(header[1])),
  );
}

export function verbActOf(verb: string, args: unknown[]): VerbAct | { refused: string } {
  if (args.every(isPlainJson)) return { act: verb, args };
  return {
    refused: `${verb} waits for a member's approval, and its arguments must be plain JSON to be shown and signed: no stub, stream, bytes, date or function`,
  };
}

function isPlainJson(value: unknown): boolean {
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (!value) return true;
  if (Array.isArray(value)) return value.every(isPlainJson);
  const prototype: unknown = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.values(value).every(isPlainJson)
  );
}

const heldNameOf = (rule: ActRule): string =>
  rule.verb.endsWith(".*") ? rule.verb.slice(0, -2) : rule.verb;
const atOrUnder = (name: string, held: string): boolean =>
  name === held || name.startsWith(`${held}.`);

export function ruleHolds(rule: ActRule, act: Act, byConfig = false): boolean {
  if (rule.exceptConfig && byConfig) return false;
  if (isMailAct(act)) {
    if (rule.verb !== EMAIL_SEND) return false;
    const recipients = [...act.to, ...act.cc];
    const named = (patterns: string[], address: string) =>
      patterns.some((pattern) => addressMatches(pattern, address));
    if (rule.notTo)
      return recipients.some(
        (address) => !BARE_ADDRESS.test(address) || !named(rule.notTo!, address),
      );
    return !rule.to || recipients.some((address) => named(rule.to!, address));
  }
  return atOrUnder(act.act, heldNameOf(rule));
}

function addressMatches(pattern: string, recipient: string): boolean {
  if (pattern === "*" || !BARE_ADDRESS.test(recipient)) return true;
  const address = recipient.toLowerCase();
  if (pattern.startsWith("*@")) return address.endsWith(pattern.slice(1));
  return address === pattern || address.replace(/\+[^@]*@/, "@") === pattern;
}

export function rulesTighten(before: readonly ActRule[], after: readonly ActRule[]): boolean {
  const all = (patterns: string[], within: string[]) =>
    within.includes("*") || patterns.every((pattern) => within.includes(pattern));
  return before.every((old) =>
    after.some(
      (now) =>
        atOrUnder(heldNameOf(old), heldNameOf(now)) &&
        (!now.exceptConfig || old.exceptConfig) &&
        (now.notTo
          ? !!old.notTo && all(now.notTo, old.notTo) && !now.notTo.includes("*")
          : !now.to || now.to.includes("*") || (!!old.to && all(old.to, now.to))),
    ),
  );
}

/** What waits for a member's yes now, as the vault's approvals page draws it: `itx.approvals.waiting()`.
 *  `state` "approved" is a yes that is being carried out (a mail being sent, a request to be sent
 *  again), so only "waiting" asks a member for anything. */
export type WaitingApprovals = {
  acts: WaitingRow[];
  requests: (WaitingRow & { secret: string })[];
  proposed: { id: string; rule: unknown; from?: string; at: number }[];
};
type WaitingRow = {
  digest: string;
  summary: string;
  from?: string;
  at: number;
  state: "waiting" | "approved";
};

export type GateAnswer = (
  | { state: "free" }
  | { state: "held" | "go" | "waiting" | "done"; digest: string }
  | { state: "rejected"; digest: string; reason: string; by: string }
) & { facts: { path: string; events: { type: string; payload: Record<string, unknown> }[] }[] };

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
