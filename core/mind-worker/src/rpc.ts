import { WorkerEntrypoint } from "cloudflare:workers";
import { contextAt, implicitRootsAt, personApi, sessionContext } from "core-itx";
import { requestWithOwnedBody } from "core-itx/request-body";
import { memberPrincipalOf } from "iterate/principal";
import type { MindTarget } from "iterate/workers";
import { runApprovedAct } from "./approved-acts.ts";
import { mindWorkerConfigOf } from "./config.ts";
import { configRecorded } from "./config-record.ts";
import { verifyAnonymousSession, verifyTicketSession } from "./context/tickets.ts";
import type { Env } from "./env.ts";
import { mindResponse } from "./http.ts";
import { arriveEmail, EMAIL_PATH, emailForwardRequest } from "./integrations/email.ts";
import { LenderRoot } from "./lender-root.ts";
import { appendAsPlatform } from "./platform-append.ts";

export class Mind extends WorkerEntrypoint<Env> implements MindTarget {
  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, env);
    ctx.waitUntil(configRecorded(env));
  }

  fetch(request: Parameters<MindTarget["fetch"]>[0]) {
    return mindResponse(requestWithOwnedBody(request, "mind"), this.env, this.ctx);
  }

  api(who: Parameters<MindTarget["api"]>[0]) {
    if ("principal" in who)
      return sessionContext(this.ctx, { ...who, principal: memberPrincipalOf(who.principal) });
    if ("person" in who) return personApi(this.ctx, who);
    const { lender } = who;
    return new LenderRoot(
      sessionContext(this.ctx, { principal: { actor: lender.actor }, grant: lender.key, approvedBy: lender.approvedBy }),
      lender,
      implicitRootsAt("/"),
    );
  }

  async verifyTicketSession(token: string) {
    return await verifyTicketSession(token, {
      signingKey: mindWorkerConfigOf(this.env).signingKey,
      kv: this.env.MIND_KV,
    });
  }

  async verifyAnonymousSession(token: string) {
    return await verifyAnonymousSession(token, {
      signingKey: mindWorkerConfigOf(this.env).signingKey,
    });
  }

  async append(...[path, events, fromAuth]: Parameters<MindTarget["append"]>) {
    const signed = fromAuth ? events.filter((event) => event.source?.signer) : [];
    const own = events.filter((event) => !signed.includes(event));
    if (own.length) await appendAsPlatform(path, own);
    for (const event of signed) await appendAsPlatform(path, [event], event.source?.signer);
  }

  async arriveEmail(mail: Parameters<MindTarget["arriveEmail"]>[0]) {
    return await arriveEmail(this.env.FILES, contextAt(EMAIL_PATH), mail);
  }

  async emailForwardRequest(wait: Parameters<MindTarget["emailForwardRequest"]>[0]) {
    return await emailForwardRequest(contextAt(EMAIL_PATH), wait);
  }

  async runAct(held: Parameters<MindTarget["runAct"]>[0]) {
    await runApprovedAct(
      { files: this.env.FILES, egress: this.env.DOOR, contextAt, appendAsPlatform },
      held,
    );
  }
}
