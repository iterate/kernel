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
import type { Door, MindTarget, ReceivedEmail } from "iterate/workers";
import { z } from "zod";
import { hopCaller } from "../context/hop-caller.ts";

export const EMAIL_PATH = "/integrations/email";

const WRITTEN_BY_THE_SENDER = [
  "messageId",
  "from",
  "to",
  "cc",
  "subject",
  "text",
  "html",
  "inReplyTo",
  "references",
  "attachments",
  "envelope",
] as const;

export async function receiveEmail(
  files: R2Bucket,
  emailContext: ReachableContext,
  mail: ReceivedEmail,
): Promise<{ offset: number } | undefined> {
  let offset: number | undefined;
  for (const file of mail.files) {
    const key = file.path.replace(/^\/+/, "");
    if (await files.head(key)) {
      await file.data.cancel();
      continue;
    }
    await files.put(key, file.data.pipeThrough(new FixedLengthStream(file.size)), {
      httpMetadata: { contentType: file.contentType },
      onlyIf: { etagDoesNotMatch: "*" },
    });
  }
  for (const event of mail.events) {
    if (event.type !== "events.iterate.com/email/received")
      throw codedError("INVALID_INPUT", `receiveEmail: ${event.type} is no inbound message`);
    const recorded = await appendEmail(emailContext, { principal: null }, event).catch(
      async (error: unknown) => {
        if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
        console.info({ event: "email.redelivered", idempotencyKey: event.idempotencyKey });
        const existing = (error as { data?: { existingOffset?: number } }).data?.existingOffset;
        return {
          offset:
            existing && (await sameMessage(emailContext, existing, event)) ? existing : undefined,
        };
      },
    );
    offset = recorded.offset;
  }
  return offset === undefined ? undefined : { offset };
}

async function sameMessage(
  emailContext: ReachableContext,
  offset: number,
  event: StreamEventInput,
) {
  const page = (await emailContext.invoke(["itx", "builtins", ["readEvents", offset - 1, 1]], [], {
    principal: null,
  })) as StreamPage;
  const held = page.events.find((each) => each.offset === offset)?.payload as
    | Record<string, unknown>
    | undefined;
  const delivered = event.payload as Record<string, unknown>;
  return (
    !!held &&
    WRITTEN_BY_THE_SENDER.every(
      (field) => JSON.stringify(held[field]) === JSON.stringify(delivered[field]),
    )
  );
}

const forwardAttemptKey = (raw: string, to: string) =>
  `email/forward-attempt:${raw}:${to.trim().toLowerCase()}`;

export async function emailForwardRequest(
  emailContext: ReachableContext,
  wait: Parameters<MindTarget["emailForwardRequest"]>[0],
): ReturnType<MindTarget["emailForwardRequest"]> {
  const until = Date.now() + wait.timeoutMs;
  let afterOffset = wait.afterOffset;
  let closed = false;
  for (;;) {
    const filter = {
      type: [
        "events.iterate.com/email/forward-requested",
        "events.iterate.com/email/forward-requests-closed",
      ],
      payload: { raw: wait.raw },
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
      await appendEmail(
        emailContext,
        { principal: null },
        {
          type: "events.iterate.com/email/forward-requests-closed",
          idempotencyKey: `email/forward-requests-closed:${wait.raw}`,
          payload: { raw: wait.raw },
        },
      );
      closed = true;
      continue;
    }
    if (next.type === "events.iterate.com/email/forward-requests-closed") return null;
    afterOffset = next.offset;
    const { to } = next.payload as { to?: unknown };
    if (typeof to === "string" && to.trim() && next.source.origin === "/") {
      if (!(await emailContext.reserveSend(forwardAttemptKey(wait.raw, to))).reserved) continue;
    }
    return { offset: next.offset, to, origin: next.source.origin };
  }
}

export async function emailForwardClaim(
  emailContext: ReachableContext,
  claim: Parameters<MindTarget["emailForwardClaim"]>[0],
) {
  const key = forwardAttemptKey(claim.raw, claim.to);
  const owned = `${key}:by:${claim.owner}`;
  if (!claim.release) {
    if (!(await emailContext.reserveSend(key)).reserved) return false;
    await emailContext.reserveSend(owned);
    return true;
  }
  if (await emailContext.sentBefore(owned)) {
    await emailContext.releaseSend(owned);
    await emailContext.releaseSend(key);
  }
  return true;
}

const SendInput = z.object({
  from: z.string().optional(),
  to: z.union([z.string(), z.array(z.string())]).optional(),
  cc: z.union([z.string(), z.array(z.string())]).optional(),
  subject: z.string().optional(),
  text: z.string().optional(),
  html: z.string().optional(),
  replyTo: z.string().optional(),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()).optional(),
  hops: z.number().int().positive().optional(),
  attachments: z.array(z.object({ path: z.string(), filename: z.string().optional() })).optional(),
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
  if (!z.email().safeParse(address).success || !zoneOfMailAddress(config, address))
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
  const parsed = SendInput.safeParse(input);
  if (!parsed.success) throw codedError("INVALID_INPUT", `itx.email.send: ${parsed.error.message}`);
  const request = parsed.data;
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
