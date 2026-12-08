import { expect, test } from "vitest";
import type { ReachableContext } from "core-itx";
import { ACT_DONE, actText, APPROVALS_CONTEXT, mailActOf } from "iterate/acts";
import type { StreamEventInput } from "iterate/stream/processor";
import type { OutboundEmail } from "iterate/workers";
import { runApprovedAct } from "./approved-acts.ts";
import { EMAIL_PATH } from "./integrations/email.ts";

const DIGEST = "d".repeat(64);

async function heldMail() {
  return actText(
    await mailActOf({
      from: { email: "agent@mind.example", name: "Agent" },
      to: ["alice@example.com"],
      cc: [],
      subject: "Held",
      text: "Hello",
      headers: {},
      attachments: [],
    }),
  );
}

function deps(sendEmail: (message: OutboundEmail, options: unknown) => Promise<unknown>) {
  const appended: { path: string; events: StreamEventInput[] }[] = [];
  const emailAppends: unknown[] = [];
  const emailContext = {
    invoke: async (call: unknown) => {
      const [, , step] = call as [string, string, [string, ...unknown[]]];
      emailAppends.push(step[1]);
      return [{ offset: 7, ...(step[1] as object) }];
    },
  } as unknown as ReachableContext;
  return {
    appended,
    emailAppends,
    deps: {
      files: {} as R2Bucket,
      egress: { sendEmail } as never,
      contextAt: (path: string) => {
        expect(path).toBe(EMAIL_PATH);
        return emailContext;
      },
      appendAsPlatform: async (path: string, events: StreamEventInput[]) => {
        appended.push({ path, events });
      },
    },
  };
}

test("an approved mail is sent, recorded as email/sent, and its sender's context learns act-done", async () => {
  const sent: { message: OutboundEmail; options: unknown }[] = [];
  const made = deps(async (message, options) => {
    sent.push({ message, options });
    return { sent: true, messageId: "<out@mind.example>" };
  });

  await runApprovedAct(made.deps, { digest: DIGEST, text: await heldMail(), from: "/agents/a" });

  expect(sent).toHaveLength(1);
  expect(sent[0]!.message).toMatchObject({
    from: { email: "agent@mind.example", name: "Agent" },
    to: ["alice@example.com"],
    subject: "Held",
    text: "Hello",
  });
  expect(sent[0]!.options).toEqual({ from: "/agents/a" });
  expect(made.emailAppends).toHaveLength(1);
  expect(made.emailAppends[0]).toMatchObject({ type: "events.iterate.com/email/sent" });
  expect(made.appended).toEqual([
    {
      path: "/agents/a",
      events: [
        {
          type: ACT_DONE,
          idempotencyKey: `approval/act-done:${DIGEST}`,
          payload: {
            digest: DIGEST,
            act: "email.send",
            ok: true,
            sent: { path: EMAIL_PATH, offset: 7 },
          },
        },
      ],
    },
  ]);
});

test("a mail that fails after its approval is recorded as not done, at /approvals when its sender is unknown", async () => {
  const made = deps(async () => ({ sent: false, error: "the provider refused" }));

  await runApprovedAct(made.deps, { digest: DIGEST, text: await heldMail() });

  expect(made.emailAppends).toHaveLength(0);
  expect(made.appended).toHaveLength(1);
  expect(made.appended[0]!.path).toBe(APPROVALS_CONTEXT);
  expect(made.appended[0]!.events[0]!.payload).toEqual({
    digest: DIGEST,
    act: "email.send",
    ok: false,
    error: "the provider refused",
  });
});

test("an approved act whose text is no mail is refused", async () => {
  const made = deps(async () => ({ sent: true, messageId: "<out@mind.example>" }));

  await expect(
    runApprovedAct(made.deps, {
      digest: DIGEST,
      text: JSON.stringify({ act: "email.send" }),
    }),
  ).rejects.toThrow("is no mail");
  expect(made.appended).toHaveLength(0);
});
