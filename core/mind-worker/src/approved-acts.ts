import { ACT_DONE, actOfText, APPROVALS_CONTEXT } from "iterate/acts";
import type { StreamEventInput } from "iterate/stream/processor";
import type { Door } from "iterate/workers";
import type { ReachableContext } from "core-itx";
import { EMAIL_PATH, sendApprovedMail } from "./integrations/email.ts";

// A mail that a member approved after its sender stopped waiting is sent here.
export async function runApprovedAct(
  deps: {
    files: R2Bucket;
    egress: Pick<Door, "sendEmail">;
    contextAt: (path: string) => ReachableContext;
    appendAsPlatform: (path: string, events: StreamEventInput[]) => Promise<unknown>;
  },
  held: { digest: string; text: string; from?: string },
): Promise<void> {
  const act = actOfText(held.text);
  if (!act) throw new Error(`the approved act ${held.digest} is no mail`);
  const caller = held.from?.startsWith("/") ? held.from : APPROVALS_CONTEXT;
  const outcome = await sendApprovedMail(
    { files: deps.files, egress: () => deps.egress, emailContext: deps.contextAt(EMAIL_PATH) },
    act,
    caller,
  ).then(
    (sent) => ({ ok: true as const, sent: { path: EMAIL_PATH, offset: sent.offset } }),
    (error: unknown) => ({
      ok: false as const,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  console.info({ event: "approval.act-done", digest: held.digest, act: act.act, ok: outcome.ok });
  await deps.appendAsPlatform(caller, [
    {
      type: ACT_DONE,
      idempotencyKey: `approval/act-done:${held.digest}`,
      payload: { digest: held.digest, act: act.act, ...outcome },
    },
  ]);
}
