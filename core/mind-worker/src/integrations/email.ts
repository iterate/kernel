import {
  actsAsConfig,
  causeHeader,
  type Caller,
  type ItxHostRootContext,
  type ReachableContext,
  refuseActPastLimit,
  sha256Hex,
} from "core-itx";
import {
  ACT_DONE,
  type GateAnswer,
  type MailAct,
  mailHeaderRefusal,
  recipientsRefusal,
} from "iterate/acts";
import type { EmailSendInput, StreamPage } from "iterate/api";
import { bareMessageIdsOf } from "iterate/email";
import {
  codedError,
  errorCode,
  ITERATE_CAUSE_HEADER,
  MAIL_HOPS_HEADER,
  reportIssue,
} from "iterate/lib";
import { type MindConfig, controlPlaneOriginOf, zoneOfMailAddress } from "iterate/mind-config";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import type { ArrivedEmail, Door, MindTarget } from "iterate/workers";
import * as v from "valibot";
import { hopCaller } from "../context/hop-caller.ts";

export const EMAIL_PATH = "/integrations/email";

const ARRIVED_KEY = /^email\/[^/]+\/[^/]+\.eml$/;
const FORWARDS_SET = "events.iterate.com/email/forwards-set";
const FORWARDED = "events.iterate.com/email/forwarded";
const FORWARD_REQUESTED = "events.iterate.com/email/forward-requested";
const FORWARD_REQUESTS_CLOSED = "events.iterate.com/email/forward-requests-closed";

const forwardAttemptKey = (raw: string, to: string) =>
  `email/forward-attempt:${raw}:${to.trim().toLowerCase()}`;

function sameMail(payload: unknown, key: string): boolean {
  const { raw, key: payloadKey } = (payload ?? {}) as { raw?: unknown; key?: unknown };
  return (
    (typeof raw === "string" && raw.replace(/^\/+/, "") === key) ||
    (typeof payloadKey === "string" && payloadKey.replace(/^\/+/, "") === key)
  );
}

export async function emailForwardRequest(
  emailContext: ReachableContext,
  wait: Parameters<MindTarget["emailForwardRequest"]>[0],
): ReturnType<MindTarget["emailForwardRequest"]> {
  const until = Date.now() + wait.timeoutMs;
  const key = wait.raw.replace(/^\/+/, "");
  let afterOffset = wait.afterOffset;
  let closed = false;
  for (;;) {
    const filter = {
      type: [FORWARD_REQUESTED, FORWARD_REQUESTS_CLOSED],
      afterOffset,
      timeoutMs: closed ? 5_000 : Math.max(0, until - Date.now()),
    };
    const next = (await emailContext
      .invoke(["itx", "builtins", ["waitForEvent", filter]], [], { principal: null })
      .catch((error: unknown) => {
        if (errorCode(error) !== "WAIT_TIMEOUT") throw error;
        return null;
      })) as StreamEvent | null;
    if (!next) {
      if (closed) return null;
      if (Date.now() < until) continue;
      const recorded = await appendEmail(
        emailContext,
        { principal: null },
        {
          type: FORWARD_REQUESTS_CLOSED,
          idempotencyKey: `email/forward-requests-closed:${wait.raw}`,
          payload: { raw: wait.raw, key },
        },
      );
      if (afterOffset !== undefined && recorded.offset <= afterOffset) return null;
      closed = true;
      continue;
    }
    afterOffset = next.offset;
    if (!sameMail(next.payload, key)) continue;
    if (next.type === FORWARD_REQUESTS_CLOSED) return null;
    const { to } = next.payload as { to?: unknown };
    const byConfig = next.source.config === true;
    if (typeof to === "string" && to.trim() && (byConfig || next.source.origin === "/")) {
      if (!(await emailContext.reserveSend(forwardAttemptKey(wait.raw, to))).reserved) continue;
    }
    return {
      offset: next.offset,
      to,
      origin: next.source.origin,
      ...(byConfig && { byConfig: true as const }),
    };
  }
}

export async function arriveEmail(
  files: R2Bucket,
  emailContext: ReachableContext,
  mail: ArrivedEmail,
): Promise<{ offset?: number; forwardTo: string[]; alreadyForwarded: string[] }> {
  if (!ARRIVED_KEY.test(mail.key))
    throw codedError("INVALID_INPUT", `arriveEmail: invalid key ${JSON.stringify(mail.key)}`);
  if (await files.head(mail.key)) {
    await mail.data.cancel();
  } else {
    await files.put(mail.key, mail.data.pipeThrough(new FixedLengthStream(mail.size)), {
      httpMetadata: { contentType: "message/rfc822" },
      onlyIf: { etagDoesNotMatch: "*" },
    });
  }
  let offset: number | undefined;
  try {
    const recorded = await appendEmail(emailContext, { principal: null }, {
      type: "events.iterate.com/email/arrived",
      idempotencyKey: `email/arrived:${mail.key}`,
      payload: {
        key: mail.key,
        from: mail.from,
        to: mail.to,
        size: mail.size,
        messageId: mail.messageId,
      },
    });
    offset = recorded.offset;
  } catch (error: unknown) {
    if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
    console.info({ event: "email.redelivered", idempotencyKey: `email/arrived:${mail.key}` });
    const existing = (error as { data?: { existingOffset?: number } }).data?.existingOffset;
    if (typeof existing === "number") offset = existing;
  }
  const forwardTo = await standingForwards(emailContext);
  const alreadyForwarded =
    offset !== undefined ? await forwardedBefore(emailContext, offset, `/${mail.key}`) : [];
  return { ...(offset !== undefined && { offset }), forwardTo, alreadyForwarded };
}

async function standingForwards(emailContext: ReachableContext): Promise<string[]> {
  let before: number | true = true;
  for (;;) {
    const page = (await emailContext.invoke(
      ["itx", "builtins", ["readEvents", undefined, 50, { before, types: [FORWARDS_SET] }]],
      [],
      { principal: null },
    )) as StreamPage;
    for (let i = page.events.length - 1; i >= 0; i--) {
      const event = page.events[i]!;
      if (event.source?.config !== true) continue;
      const to = (event.payload as { to?: unknown } | undefined)?.to;
      if (!Array.isArray(to)) continue;
      return to
        .filter((address): address is string => typeof address === "string")
        .map((address) => address.trim())
        .filter(Boolean);
    }
    const next = page.scannedThroughOffset;
    if (page.atStart || next <= 1 || (typeof before === "number" && next >= before)) return [];
    before = next;
  }
}

async function forwardedBefore(
  emailContext: ReachableContext,
  afterOffset: number,
  rawPath: string,
): Promise<string[]> {
  const seen = new Set<string>();
  let cursor = afterOffset;
  for (;;) {
    const page = (await emailContext.invoke(
      ["itx", "builtins", ["readEvents", cursor, 200, { types: [FORWARDED] }]],
      [],
      { principal: null },
    )) as StreamPage;
    for (const event of page.events) {
      const payload = event.payload as { raw?: unknown; to?: unknown } | undefined;
      if (payload?.raw === rawPath && typeof payload.to === "string" && payload.to.trim())
        seen.add(payload.to.trim().toLowerCase());
    }
    if (page.atHead || page.scannedThroughOffset <= cursor) return [...seen];
    cursor = page.scannedThroughOffset;
  }
}

const SendInput = v.object({
  from: v.optional(v.string()),
  to: v.optional(v.union([v.string(), v.array(v.string())])),
  cc: v.optional(v.union([v.string(), v.array(v.string())])),
  subject: v.optional(v.string()),
  text: v.optional(v.string()),
  html: v.optional(v.string()),
  replyTo: v.optional(v.string()),
  inReplyTo: v.optional(v.string()),
  references: v.optional(v.array(v.string())),
  hops: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
  attachments: v.optional(v.array(v.object({ path: v.string(), filename: v.optional(v.string()) }))),
});

export function emailRoot(
  context: ItxHostRootContext,
  scope: {
    files: R2Bucket;
    egress: () => Pick<Door, "sendEmail">;
    config: Pick<MindConfig, "controlPlaneHostname" | "zones">;
  },
) {
  return {
    send: (input: EmailSendInput) =>
      sendEmail(
        {
          ...scope,
          emailContext: context.context(EMAIL_PATH),
          contextOf: (path) => context.context(path),
          caller: hopCaller(context),
        },
        input,
      ),
  };
}

export function senderOf(from: string | undefined, config: Pick<MindConfig, "zones">): string {
  const zones = config.zones.join(", ");
  const address = from?.trim().toLowerCase();
  if (!address)
    throw codedError(
      "INVALID_INPUT",
      `itx.email.send: give the sender, \`from\`: an address at one of this mind's zones (${zones}), like agent@${config.zones[0]}`,
    );
  if (!v.safeParse(v.pipe(v.string(), v.email()), address).success || !zoneOfMailAddress(config, address))
    throw codedError(
      "FORBIDDEN",
      `itx.email.send: this mind sends from an address at one of its zones (${zones}), not ${address}`,
    );
  return address;
}

async function sendEmail(
  scope: {
    files: R2Bucket;
    egress: () => Pick<Door, "sendEmail">;
    config: Pick<MindConfig, "controlPlaneHostname" | "zones">;
    emailContext: ReachableContext;
    contextOf: (path: string) => ReachableContext;
    caller: Caller;
  },
  input: EmailSendInput,
) {
  refuseActPastLimit(scope.caller.cause, "itx.email.send");
  const parsed = v.safeParse(SendInput, input);
  if (!parsed.success) throw codedError("INVALID_INPUT", `itx.email.send: ${v.summarize(parsed.issues)}`);
  const request = parsed.output;
  const to = request.to ? [request.to].flat() : [];
  const cc = request.cc ? [request.cc].flat() : [];
  const subject = request.subject || "";
  const from = senderOf(request.from, scope.config);
  const fromName = from.slice(0, from.indexOf("@"));
  const replyTo = request.replyTo?.trim() || null;
  const inReplyTo = request.inReplyTo ? (bareMessageIdsOf(request.inReplyTo)[0] ?? null) : null;
  const references = request.references ? request.references.flatMap((id) => bareMessageIdsOf(id)) : [];
  const hops = request.hops ?? 1;
  if (to.length + cc.length === 0 || !(request.text || request.html))
    throw codedError(
      "INVALID_INPUT",
      "itx.email.send: name a recipient (`to` or `cc`) and a `text` or `html` body",
    );
  const odd =
    recipientsRefusal([...to, ...cc]) ||
    mailHeaderRefusal({
      subject,
      fromName,
      replyTo,
      inReplyTo: inReplyTo ? `<${inReplyTo}>` : null,
      references: references.length ? referencesHeaderOf(references) : null,
    });
  if (odd) throw codedError("INVALID_INPUT", `itx.email.send: ${odd}`);
  const attachments = await loadAttachments(scope.files, request.attachments || []);
  const writeKey = scope.caller.cause?.writeKey;
  const key =
    writeKey &&
    `${writeKey}:email.send:${(await sha256Hex(JSON.stringify([from, to, cc, subject, request.text, request.html]))).slice(0, 16)}`;
  let reserved = false;
  if (key) {
    const reservation = await scope.emailContext.reserveSend(key);
    if (reservation.recorded) return reservation.recorded;
    if (!reservation.reserved)
      throw codedError(
        "PERMANENT_FAILURE",
        "itx.email.send: an earlier attempt of this delivery sent this message or may have, and recorded nothing — it is not sent again",
      );
    reserved = true;
  }
  const release = async () => {
    if (key && reserved) await scope.emailContext.releaseSend(key);
    reserved = false;
  };
  const message = {
    from: { email: from, name: fromName },
    to,
    cc,
    subject,
    text: request.text,
    html: request.html,
    headers: {
      "Auto-Submitted": "auto-generated",
      [MAIL_HOPS_HEADER]: String(hops),
      ...(scope.caller.cause && { [ITERATE_CAUSE_HEADER]: causeHeader(scope.caller.cause) }),
      ...(replyTo && { "Reply-To": replyTo }),
      ...(inReplyTo && { "In-Reply-To": `<${inReplyTo}>` }),
      ...(references.length > 0 && { References: referencesHeaderOf(references) }),
    },
    attachments: attachments.map(({ filename, contentType, content, path }) => ({
      filename,
      contentType,
      content,
      path,
    })),
  };
  const sent = (wait: boolean) =>
    scope
      .egress()
      .sendEmail(message, { from: scope.caller.path, wait, byConfig: actsAsConfig(scope.caller) })
      .catch(async (error: unknown) => {
        await release();
        throw error;
      });
  let outcome = await sent(false);
  if (!outcome.sent && outcome.gate?.state === "held") {
    await release();
    await recordGateFacts(scope.contextOf, scope.caller, outcome.gate.facts);
    outcome = await sent(true);
  }
  if (!outcome.sent) {
    await release();
    if (!outcome.gate) {
      await appendEmail(scope.emailContext, scope.caller, {
        type: "events.iterate.com/email/send-failed",
        payload: { from, to, cc, subject, error: outcome.error, code: outcome.code || null },
      }).catch((error: unknown) => reportIssue("email.send-failed-not-recorded", error));
      throw codedError("UNAVAILABLE", `itx.email.send: the boundary refused it: ${outcome.error}`);
    }
    await recordGateFacts(scope.contextOf, scope.caller, outcome.gate.facts);
    const at = `${controlPlaneOriginOf(scope.config)}/secrets/approvals?digest=${outcome.gate.digest}`;
    throw codedError(
      "FORBIDDEN",
      outcome.gate.state === "waiting" || outcome.gate.state === "held"
        ? `itx.email.send: this mail waits for a member's approval, at ${at}. It can be approved for a day. When it is, it is sent then, and this context gets an event that says so (${ACT_DONE}): do not send it again.`
        : `itx.email.send: ${outcome.error} (${at})`,
      { digest: outcome.gate.digest, state: outcome.gate.state },
    );
  }
  return appendEmail(scope.emailContext, scope.caller, {
    type: "events.iterate.com/email/sent",
    idempotencyKey: key || undefined,
    payload: {
      messageId: bareMessageIdsOf(outcome.messageId)[0] ?? null,
      from,
      to,
      cc,
      subject,
      text: request.text || null,
      html: request.html || null,
      inReplyTo,
      references,
      attachments: attachments.map(({ content: _bytes, ...attachment }) => attachment),
    },
  });
}

async function loadAttachments(
  files: R2Bucket,
  list: { path: string; filename?: string }[],
) {
  return await Promise.all(
    list.map(async ({ path, filename }) => {
      const object = await files.get(path.replace(/^\/+/, ""));
      if (!object) throw codedError("INVALID_INPUT", `itx.email.send: no file at ${path}`);
      return {
        filename: filename || path.split("/").pop()!,
        contentType: object.httpMetadata?.contentType || "application/octet-stream",
        size: object.size,
        path,
        content: new Uint8Array(await object.arrayBuffer()),
      };
    }),
  );
}

async function recordGateFacts(
  contextOf: (path: string) => ReachableContext,
  caller: Caller,
  facts: GateAnswer["facts"],
) {
  for (const { path, events } of facts)
    await contextOf(path)
      .invoke(["itx", "builtins", ["append", ...events]], [], { ...caller, platform: true })
      .catch((error: unknown) => reportIssue("approval.facts-not-recorded", error, { path }));
}

export async function sendApprovedMail(
  scope: {
    files: R2Bucket;
    egress: () => Pick<Door, "sendEmail">;
    emailContext: ReachableContext;
  },
  act: MailAct,
  from: string | undefined,
) {
  const attachments = await Promise.all(
    act.attachments.map(async ({ filename, contentType, path }) => {
      const object = path ? await scope.files.get(path.replace(/^\/+/, "")) : null;
      if (!object) throw new Error(`the attached file ${path || filename} is gone`);
      return {
        filename,
        contentType,
        path: path!,
        content: new Uint8Array(await object.arrayBuffer()),
      };
    }),
  );
  const outcome = await scope.egress().sendEmail(
    {
      from: { email: act.from, name: act.fromName },
      to: act.to,
      cc: act.cc,
      subject: act.subject,
      text: act.text || undefined,
      html: act.html || undefined,
      headers: Object.fromEntries(
        Object.entries({
          "Auto-Submitted": "auto-generated",
          "Reply-To": act.replyTo,
          "In-Reply-To": act.inReplyTo,
          References: act.references,
        }).filter((header): header is [string, string] => Boolean(header[1])),
      ),
      attachments,
    },
    { from },
  );
  if (!outcome.sent) throw new Error(outcome.error);
  return appendEmail(
    scope.emailContext,
    { principal: null },
    {
      type: "events.iterate.com/email/sent",
      payload: {
        messageId: bareMessageIdsOf(outcome.messageId)[0] ?? null,
        from: act.from,
        to: act.to,
        cc: act.cc,
        subject: act.subject,
        text: act.text,
        html: act.html,
        inReplyTo: bareMessageIdsOf(act.inReplyTo || undefined)[0] ?? null,
        references: bareMessageIdsOf(act.references || undefined),
        attachments: act.attachments.map(({ sha256: _hash, ...attachment }) => attachment),
      },
    },
  );
}

async function appendEmail(
  emailContext: ReachableContext,
  caller: Caller,
  event: StreamEventInput,
) {
  const [recorded] = (await emailContext.invoke(
    ["itx", "builtins", ["append", event]],
    [],
    { ...caller, platform: true },
  )) as StreamEvent[];
  return recorded!;
}

function referencesHeaderOf(references: string[]) {
  const bracketed = references.map((id) => `<${id}>`);
  while (bracketed.length > 2 && bracketed.join(" ").length > 2000) bracketed.splice(1, 1);
  return bracketed.join(" ");
}
