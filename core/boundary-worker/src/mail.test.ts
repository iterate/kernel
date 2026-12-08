import { expect, test } from "vitest";
import type { InboundMail, InboundMailResult } from "iterate/workers";
import { receivedMail } from "./mail.ts";

function fakeMessage(
  overrides: {
    from?: string;
    to?: string;
    headers?: Record<string, string>;
    canBeForwarded?: boolean;
    forward?: (to: string) => Promise<void>;
  } = {},
) {
  return {
    from: overrides.from ?? "alice@example.com",
    to: overrides.to ?? "inbox@mind.example",
    raw: new TextEncoder().encode("Subject: Hi\r\n\r\nHello").buffer,
    headers: new Headers(overrides.headers ?? { "message-id": "<m1@a>" }),
    ...(overrides.canBeForwarded !== undefined && { canBeForwarded: overrides.canBeForwarded }),
    forward: overrides.forward ?? (async () => {}),
  } as unknown as ForwardableEmailMessage;
}

test("receivedMail hands raw mail to inboundMail, forwards returned addresses, and records outcomes", async () => {
  const forwarded: string[] = [];
  const facts: { path: string; events: { type: string; payload: Record<string, unknown> }[] }[] = [];
  let received: InboundMail | undefined;
  const plan: InboundMailResult = {
    rawPath: "/email/abc/inbox@mind.example.eml",
    messageId: "m1@a",
    receivedOffset: 4,
    forwardTo: ["ops@example.com", "loop@example.com"],
    rejected: [{ to: "sneaky@example.com", offset: 5, origin: "/agents/x" }],
  };

  await receivedMail(
    fakeMessage({
      headers: { "message-id": "<m1@a>", "x-forwarded-to": "loop@example.com" },
      forward: async (to) => void forwarded.push(to),
    }),
    { MAIL_FORWARD_TO: "ops@example.com" },
    {
      inboundMail: async (input) => {
        received = input;
        return plan;
      },
      append: async (path, events) => {
        facts.push({
          path,
          events: events as { type: string; payload: Record<string, unknown> }[],
        });
      },
    },
    { requestMs: 50, forwardAnswerMs: 500, factsMs: 500 },
  );

  expect(received?.fixedForwardTo).toBe("ops@example.com");
  expect(forwarded).toEqual(["ops@example.com"]);
  const types = facts.flatMap((f) => f.events.map((e) => e.type));
  expect(types).toContain("events.iterate.com/email/forwarded");
  expect(types.filter((t) => t === "events.iterate.com/email/forward-failed")).toHaveLength(2);
});

test("receivedMail rethrows transient fixed-forward failures and skips non-forwardable mail", async () => {
  const facts: { type: string }[] = [];
  await expect(
    receivedMail(
      fakeMessage({
        forward: async () => {
          throw new Error("temporary network error");
        },
      }),
      { MAIL_FORWARD_TO: "ops@example.com" },
      {
        inboundMail: async () => ({
          rawPath: "/email/abc/inbox@mind.example.eml",
          messageId: "m1@a",
          forwardTo: ["ops@example.com"],
          rejected: [],
        }),
        append: async (_path, events) => {
          facts.push(...(events as { type: string }[]));
        },
      },
      { requestMs: 50, forwardAnswerMs: 500, factsMs: 500 },
    ),
  ).rejects.toThrow("temporary network error");
  expect(facts.map((f) => f.type)).toContain("events.iterate.com/email/forward-failed");

  const forwarded: string[] = [];
  await receivedMail(
    fakeMessage({
      canBeForwarded: false,
      forward: async (to) => void forwarded.push(to),
    }),
    {},
    {
      inboundMail: async () => ({
        rawPath: "/email/abc/inbox@mind.example.eml",
        messageId: "m1@a",
        forwardTo: ["ops@example.com"],
        rejected: [],
      }),
      append: async () => {},
    },
    { requestMs: 50, forwardAnswerMs: 500, factsMs: 500 },
  );
  expect(forwarded).toEqual([]);
});
