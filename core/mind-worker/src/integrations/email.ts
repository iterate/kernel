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
import type { EmailSendInput } from "iterate/api";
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
import type { Door, InboundMail, InboundMailResult } from "iterate/workers";
import { z } from "zod";
import { hopCaller } from "../context/hop-caller.ts";

export const EMAIL_PATH = "/integrations/email";

export async function inboundMail(
  emailContext: ReachableContext,
  input: InboundMail,
): Promise<InboundMailResult> {
  const raw =
    input.raw instanceof Uint8Array
      ? input.raw
      : new Uint8Array(await new Response(input.raw).arrayBuffer());
  const parsed = (await emailContext.invoke(
    ["itx", "facets", ["get", "email"], ["receiveRaw", { from: input.from, to: input.to, raw }]],
    [],
    { principal: null },
  )) as { event?: StreamEventInput; rawPath?: string; messageId?: string | null };
  if (
    parsed?.event?.type !== "events.iterate.com/email/received" ||
    typeof parsed.rawPath !== "string" ||
    !parsed.rawPath.startsWith("/email/") ||
    (parsed.event.idempotencyKey !== undefined &&
      (typeof parsed.event.idempotencyKey !== "string" ||
        !parsed.event.idempotencyKey.startsWith("email/received:")))
  )
    throw codedError("INVALID_INPUT", `inboundMail: ${parsed?.event?.type} is no inbound message`);
  const receivedEvent: StreamEventInput = {
    type: "events.iterate.com/email/received",
    ...(parsed.event.idempotencyKey && { idempotencyKey: parsed.event.idempotencyKey }),
    payload: parsed.event.payload,
  };
  const recorded = await appendEmail(emailContext, { principal: null }, receivedEvent).catch(
    (error: unknown) => {
      if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
      console.info({ event: "email.redelivered", idempotencyKey: receivedEvent.idempotencyKey });
      const existing = (error as { data?: { existingOffset?: number } }).data?.existingOffset;
      return { offset: existing };
    },
  );
  const receivedOffset = recorded.offset;
  type Collected = {
    forwardTo: string[];
    rejected: { to: string; offset: number; origin: string }[];
    lastOffset?: number;
  };
  const first = (await emailContext.invoke(
    [
      "itx",
      "facets",
      ["get", "email"],
      [
        "collectForwards",
        {
          rawPath: parsed.rawPath,
          afterOffset: receivedOffset,
          timeoutMs: input.requestMs ?? 10_000,
          ...(input.fixedForwardTo && { fixedForwardTo: input.fixedForwardTo }),
        },
      ],
    ],
    [],
    { principal: null },
  )) as Collected;
  const closedOffset = await appendEmail(
    emailContext,
    { principal: null },
    {
      type: "events.iterate.com/email/forward-requests-closed",
      idempotencyKey: `email/forward-requests-closed:${parsed.rawPath}`,
      payload: { raw: parsed.rawPath },
    },
  ).then(
    (event) => event.offset,
    (error: unknown) => {
      if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
      return (error as { data?: { existingOffset?: number } }).data?.existingOffset;
    },
  );
  const collected =
    closedOffset !== undefined && (first.lastOffset ?? receivedOffset ?? 0) + 1 < closedOffset
      ? ((await emailContext.invoke(
          [
            "itx",
            "facets",
            ["get", "email"],
            [
              "collectForwards",
              {
                rawPath: parsed.rawPath,
                afterOffset: receivedOffset,
                beforeOffset: closedOffset,
                timeoutMs: 0,
                ...(input.fixedForwardTo && { fixedForwardTo: input.fixedForwardTo }),
              },
            ],
          ],
          [],
          { principal: null },
        )) as Collected)
      : first;
  return {
    rawPath: parsed.rawPath,
    messageId: parsed.messageId ?? null,
    ...(receivedOffset !== undefined && { receivedOffset }),
    forwardTo: collected.forwardTo,
    rejected: collected.rejected,
  };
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
