import { expect, test } from "vitest";
import type { ItxHostRootContext, ReachableContext } from "core-itx";
import type { OutboundEmail } from "iterate/workers";
import { EMAIL_PATH, emailRoot, receiveEmail, senderOf } from "./email.ts";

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

test("receiveEmail stores files once and appends email/received without enabling any processor", async () => {
  const invocations: { call: unknown; caller: unknown }[] = [];
  const emailContext = fakeContext(invocations);
  const stored = new Map<string, string>();
  const files = {
    head: async (key: string) => (stored.has(key) ? {} : null),
    put: async (key: string, body: ReadableStream<Uint8Array>) => {
      stored.set(key, await new Response(body).text());
    },
  } as unknown as R2Bucket;

  const prevFixed = (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
  (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = class extends TransformStream {
    constructor() {
      super();
    }
  };
  try {
    const data = new TextEncoder().encode("raw-eml");
    const result = await receiveEmail(files, emailContext, {
      files: [
        {
          path: "/email/k/a.eml",
          contentType: "message/rfc822",
          size: data.byteLength,
          data: new ReadableStream({
            start(c) {
              c.enqueue(data);
              c.close();
            },
          }),
        },
      ],
      events: [{ type: "events.iterate.com/email/received", payload: { subject: "Hi" } }],
    });

    expect(result).toEqual({ offset: 1 });
    expect(stored.get("email/k/a.eml")).toBe("raw-eml");
    expect(invocations).toHaveLength(1);
  } finally {
    if (prevFixed === undefined) delete (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
    else (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = prevFixed;
  }
});
