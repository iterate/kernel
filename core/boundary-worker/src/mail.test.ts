import { expect, test } from "vitest";
import type { ArrivedEmail } from "iterate/workers";
import type { PlatformFact } from "./http.ts";
import { receivedMail } from "./mail.ts";

function fakeMessage(options: {
  from?: string;
  to?: string;
  raw?: string;
  headers?: Record<string, string>;
  canBeForwarded?: boolean;
  onForward?: (to: string) => Promise<void>;
}) {
  const bytes = new TextEncoder().encode(options.raw ?? "Subject: Hi\r\n\r\nHello");
  const rejected: string[] = [];
  const forwarded: string[] = [];
  const message = {
    from: options.from ?? "alice@sender.example",
    to: options.to ?? "inbox@mind.example",
    headers: new Headers(options.headers ?? { "message-id": "<m1@sender.example>" }),
    raw: new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    }),
    rawSize: bytes.byteLength,
    canBeForwarded: options.canBeForwarded,
    setReject: (reason: string) => rejected.push(reason),
    forward: async (to: string) => {
      forwarded.push(to);
      if (options.onForward) await options.onForward(to);
    },
    reply: async () => {},
  } as unknown as ForwardableEmailMessage;
  return { message, rejected, forwarded };
}

const FAST_LIMITS = { requestMs: 100, forwardAnswerMs: 1_000, factsMs: 1_000 };

test("receivedMail stores via arriveEmail, forwards standing + MAIL_FORWARD_TO skipping duplicates, and records email/forwarded", async () => {
  const arrivedCalls: { key: string; from: string; to: string; size: number; messageId: string | null; text: string }[] = [];
  const appended: { path: string; events: PlatformFact[] }[] = [];
  const { message, forwarded, rejected } = fakeMessage({});

  await receivedMail(
    message,
    { MAIL_FORWARD_TO: "fixed@example.com" },
    {
      arriveEmail: async (mail: ArrivedEmail) => {
        arrivedCalls.push({
          key: mail.key,
          from: mail.from,
          to: mail.to,
          size: mail.size,
          messageId: mail.messageId,
          text: await new Response(mail.data).text(),
        });
        return {
          offset: 11,
          forwardTo: ["done@example.com", "team@example.com", "FIXED@example.com"],
          alreadyForwarded: ["done@example.com"],
        };
      },
      emailForwardRequest: async () => null,
      append: async (path, events) => {
        appended.push({ path, events: events as PlatformFact[] });
      },
    },
    FAST_LIMITS,
  );

  expect(rejected).toEqual([]);
  expect(arrivedCalls).toHaveLength(1);
  expect(arrivedCalls[0]!.key).toMatch(/^email\/[0-9a-f]{16}\/inbox@mind\.example\.eml$/);
  expect(arrivedCalls[0]!.messageId).toBe("m1@sender.example");
  expect(arrivedCalls[0]!.text).toBe("Subject: Hi\r\n\r\nHello");
  expect(forwarded).toEqual(["team@example.com", "FIXED@example.com"]);
  expect(appended.flatMap((a) => a.events).map((e) => [e.type, e.payload.to])).toEqual([
    ["events.iterate.com/email/forwarded", "team@example.com"],
    ["events.iterate.com/email/forwarded", "FIXED@example.com"],
  ]);
});

test("receivedMail waits for emailForwardRequest, honours config/root requests once per address, and refuses non-root requests", async () => {
  const appended: PlatformFact[] = [];
  const waits: { raw: string; afterOffset?: number; timeoutMs: number }[] = [];
  const queue: ({ offset: number; to: unknown; origin: string; byConfig?: true } | null)[] = [
    { offset: 12, to: "group@example.com", origin: "/", byConfig: true },
    { offset: 13, to: "GROUP@example.com", origin: "/" },
    { offset: 14, to: "done@example.com", origin: "/", byConfig: true },
    { offset: 15, to: "evil@example.com", origin: "/agents/sneaky" },
    null,
  ];
  const { message, forwarded } = fakeMessage({});

  await receivedMail(
    message,
    {},
    {
      arriveEmail: async () => ({
        offset: 11,
        forwardTo: [],
        alreadyForwarded: ["done@example.com"],
      }),
      emailForwardRequest: async (wait) => {
        waits.push(wait);
        return queue.shift() ?? null;
      },
      append: async (_path, events) => {
        appended.push(...(events as PlatformFact[]));
      },
    },
    FAST_LIMITS,
  );

  expect(waits.map((w) => w.afterOffset)).toEqual([11, 12, 13, 14, 15]);
  expect(forwarded).toEqual(["group@example.com"]);
  expect(appended.map((e) => e.type)).toEqual([
    "events.iterate.com/email/forwarded",
    "events.iterate.com/email/forward-failed",
  ]);
  expect(appended[0]!.payload.to).toBe("group@example.com");
  expect(appended[1]!.payload.forwardTo).toBe("evil@example.com");
  expect(appended[1]!.payload.error).toMatch(/only the mind's config/);
});

test("receivedMail rethrows arriveEmail errors without setReject so Cloudflare retries", async () => {
  const { message, rejected } = fakeMessage({});
  await expect(
    receivedMail(
      message,
      {},
      {
        arriveEmail: async () => {
          throw new Error("r2 outage");
        },
        emailForwardRequest: async () => null,
        append: async () => {},
      },
      FAST_LIMITS,
    ),
  ).rejects.toThrow("r2 outage");
  expect(rejected).toEqual([]);
});

test("receivedMail records email/forward-failed without throwing on non-authenticated mail", async () => {
  const appended: PlatformFact[] = [];
  const { message } = fakeMessage({
    onForward: async () => {
      throw new Error("non-authenticated emails cannot be forwarded");
    },
  });
  await receivedMail(
    message,
    { MAIL_FORWARD_TO: "team@example.com" },
    {
      arriveEmail: async () => ({ offset: 5, forwardTo: [], alreadyForwarded: [] }),
      emailForwardRequest: async () => null,
      append: async (_path, events) => {
        appended.push(...(events as PlatformFact[]));
      },
    },
    FAST_LIMITS,
  );
  expect(appended).toHaveLength(1);
  expect(appended[0]!.type).toBe("events.iterate.com/email/forward-failed");
  expect(appended[0]!.payload.forwardTo).toBe("team@example.com");
});
