import { expect, test } from "vitest";
import type { ItxHostRootContext, ReachableContext } from "core-itx";
import type { OutboundEmail } from "iterate/workers";
import { EMAIL_PATH, emailRoot, inboundMail, senderOf } from "./email.ts";

function fakeContext(invocations: { call: unknown; caller: unknown }[]): ReachableContext {
  let nextOffset = 1;
  return {
    invoke: async (call: unknown, _args: unknown, caller: unknown) => {
      invocations.push({ call, caller });
      const [, , step] = call as [string, string, [string, ...unknown[]]];
      if (step[0] === "append") return [{ offset: nextOffset++, ...(step[1] as object) }];
      return { events: [] };
    },
    reserveSend: async () => ({ reserved: true }),
    releaseSend: async () => {},
    sentBefore: async () => false,
  } as unknown as ReachableContext;
}

test("emailRoot.send forwards explicit reply headers and appends email/sent without enabling any processor", async () => {
  const invocations: { call: unknown; caller: unknown }[] = [];
  const emailContext = fakeContext(invocations);
  const sentMessages: { message: OutboundEmail; options: unknown }[] = [];
  const rootContext = {
    path: "/agents/a",
    caller: () => ({ principal: null, path: "/agents/a" }),
    context: (path: string) => {
      expect(path).toBe(EMAIL_PATH);
      return emailContext;
    },
  } as unknown as ItxHostRootContext;

  const root = emailRoot(rootContext, {
    files: {} as R2Bucket,
    egress: () => ({
      sendEmail: async (message, options) => {
        sentMessages.push({ message, options });
        return { sent: true as const, messageId: "<out@mind.example>" };
      },
    }),
    config: { controlPlaneHostname: "iterate.mind.example", zones: ["mind.example"] },
  });

  const recorded = await root.send({
    from: "agent@mind.example",
    to: "alice@example.com",
    subject: "Re: Topic",
    text: "Hello",
    replyTo: "reply@mind.example",
    inReplyTo: "<m1@a>",
    references: ["<m0@a>", "m1@a"],
    hops: 3,
  });

  expect(sentMessages).toHaveLength(1);
  expect(sentMessages[0]!.message.headers).toMatchObject({
    "Auto-Submitted": "auto-generated",
    "X-Iterate-Mail-Hops": "3",
    "Reply-To": "reply@mind.example",
    "In-Reply-To": "<m1@a>",
    References: "<m0@a> <m1@a>",
  });
  expect(sentMessages[0]!.options).toEqual({ from: "/agents/a", wait: false, byConfig: false });
  expect(invocations).toHaveLength(1);
  expect((invocations[0]!.call as unknown[])[2]).toEqual([
    "append",
    expect.objectContaining({
      type: "events.iterate.com/email/sent",
      payload: expect.objectContaining({
        messageId: "out@mind.example",
        inReplyTo: "m1@a",
        references: ["m0@a", "m1@a"],
      }),
    }),
  ]);
  expect((recorded as { offset: number }).offset).toBe(1);
});

test("senderOf refuses addresses outside the mind's zones", () => {
  expect(() => senderOf("agent@other.example", { zones: ["mind.example"] })).toThrow(/mind\.example/);
  expect(senderOf("Agent@Mind.Example", { zones: ["mind.example"] })).toBe("agent@mind.example");
});

test("inboundMail delegates parsing and forward collection to the email facet without platform privilege and appends platform facts", async () => {
  const invocations: { call: unknown; caller: unknown }[] = [];
  let nextOffset = 1;
  const emailContext = {
    invoke: async (call: unknown, _args: unknown, caller: unknown) => {
      invocations.push({ call, caller });
      const steps = call as unknown[];
      const last = steps.at(-1) as [string, ...unknown[]];
      if (last[0] === "receiveRaw") {
        return {
          rawPath: "/email/0123456789abcdef/agent@mind.example.eml",
          messageId: "m1@sender.example",
          event: {
            type: "events.iterate.com/email/received",
            idempotencyKey: "email/received:0123456789abcdef:agent@mind.example",
            payload: { subject: "Hi" },
          },
        };
      }
      if (last[0] === "collectForwards") {
        return {
          forwardTo: ["ops@example.com"],
          rejected: [{ to: "bad@example.com", offset: 2, origin: "/agents/x" }],
          lastOffset: 1,
        };
      }
      if (last[0] === "append") return [{ offset: nextOffset++, ...(last[1] as object) }];
      throw new Error(`unexpected call: ${JSON.stringify(call)}`);
    },
  } as unknown as ReachableContext;

  const result = await inboundMail(emailContext, {
    from: "alice@sender.example",
    to: "agent@mind.example",
    raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello"),
    fixedForwardTo: "ops@example.com",
    requestMs: 50,
  });

  expect(result).toEqual({
    rawPath: "/email/0123456789abcdef/agent@mind.example.eml",
    messageId: "m1@sender.example",
    receivedOffset: 1,
    forwardTo: ["ops@example.com"],
    rejected: [{ to: "bad@example.com", offset: 2, origin: "/agents/x" }],
  });
  expect(invocations).toHaveLength(4);
  expect(invocations[0]!.caller).toEqual({ principal: null });
  expect(invocations[1]!.caller).toEqual({ principal: null, platform: true });
  expect(invocations[2]!.caller).toEqual({ principal: null });
  expect(invocations[3]!.caller).toEqual({ principal: null, platform: true });
});

test("inboundMail refuses facet responses with non-received events, bad rawPath, or forged idempotencyKey", async () => {
  for (const bad of [
    { rawPath: "/email/a/b.eml", event: { type: "events.iterate.com/mind/configured", payload: {} } },
    { rawPath: "/secrets/x", event: { type: "events.iterate.com/email/received", payload: {} } },
    {
      rawPath: "/email/a/b.eml",
      event: {
        type: "events.iterate.com/email/received",
        idempotencyKey: "mind/forged",
        payload: {},
      },
    },
  ]) {
    const emailContext = {
      invoke: async () => bad,
    } as unknown as ReachableContext;
    await expect(
      inboundMail(emailContext, {
        from: "a@b.example",
        to: "c@d.example",
        raw: new Uint8Array(),
      }),
    ).rejects.toThrow(/no inbound message/);
  }
});
