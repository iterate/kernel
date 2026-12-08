import { expect, test } from "vitest";
import type { ItxHostRootContext, ReachableContext } from "core-itx";
import type { OutboundEmail } from "iterate/workers";
import { EMAIL_PATH, arriveEmail, emailRoot, senderOf } from "./email.ts";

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

test("arriveEmail stores raw .eml once, appends email/arrived, reads latest config forwards-set, and rethrows on store/append errors", async () => {
  const events: { offset: number; type: string; payload?: unknown; source?: Record<string, unknown>; idempotencyKey?: string }[] = [
    { offset: 1, type: "events.iterate.com/email/forwards-set", payload: { to: ["old@example.com"] }, source: { origin: "/", config: true } },
    { offset: 2, type: "events.iterate.com/email/forwards-set", payload: { to: ["team@example.com", "  ops@example.com "] }, source: { origin: "/", config: true } },
    { offset: 3, type: "events.iterate.com/email/forwards-set", payload: { to: ["evil@example.com"] }, source: { origin: "/agents/x" } },
  ];
  let nextOffset = 4;
  const emailContext = {
    invoke: async (call: unknown) => {
      const [, , step] = call as [string, string, [string, ...unknown[]]];
      if (step[0] === "append") {
        const input = step[1] as { type: string; idempotencyKey?: string; payload?: unknown };
        const dup = events.find((e) => input.idempotencyKey && e.idempotencyKey === input.idempotencyKey);
        if (dup) {
          const err = Object.assign(new Error("conflict"), { code: "IDEMPOTENCY_CONFLICT", data: { existingOffset: dup.offset } });
          throw err;
        }
        const recorded = { offset: nextOffset++, ...input, source: { origin: EMAIL_PATH, platform: true } };
        events.push(recorded);
        return [recorded];
      }
      if (step[0] === "readEvents") {
        const [after = 0, , options = {}] = step.slice(1) as [number | undefined, number | undefined, { types?: string[]; before?: number | true }];
        const types = options.types ? new Set(options.types) : null;
        const filtered = events.filter((e) => (!types || types.has(e.type)) && (options.before ? (options.before === true || e.offset < options.before) : e.offset > (after ?? 0)));
        return { events: filtered, scannedThroughOffset: filtered[0]?.offset ?? 0, atStart: true, atHead: true };
      }
      return { events: [] };
    },
  } as unknown as ReachableContext;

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
  const streamOfText = (text: string) => {
    const data = new TextEncoder().encode(text);
    return {
      size: data.byteLength,
      data: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(data);
          c.close();
        },
      }),
    };
  };
  try {
    const mail = {
      key: "email/0123456789abcdef/inbox@mind.example.eml",
      from: "alice@example.com",
      to: "inbox@mind.example",
      messageId: "m1@example.com",
      ...streamOfText("raw-eml"),
    };
    const first = await arriveEmail(files, emailContext, mail);
    expect(first).toEqual({ offset: 4, forwardTo: ["team@example.com", "ops@example.com"], alreadyForwarded: [] });
    expect(stored.get(mail.key)).toBe("raw-eml");

    events.push({
      offset: nextOffset++,
      type: "events.iterate.com/email/forwarded",
      payload: { raw: `/${mail.key}`, to: "team@example.com" },
      source: { origin: EMAIL_PATH, platform: true },
    });
    const redelivered = await arriveEmail(files, emailContext, { ...mail, ...streamOfText("raw-eml") });
    expect(redelivered).toEqual({
      offset: 4,
      forwardTo: ["team@example.com", "ops@example.com"],
      alreadyForwarded: ["team@example.com"],
    });

    const brokenFiles = { head: async () => { throw new Error("r2 down"); } } as unknown as R2Bucket;
    await expect(arriveEmail(brokenFiles, emailContext, { ...mail, ...streamOfText("raw-eml") })).rejects.toThrow("r2 down");
  } finally {
    if (prevFixed === undefined) delete (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream;
    else (globalThis as { FixedLengthStream?: unknown }).FixedLengthStream = prevFixed;
  }
});
