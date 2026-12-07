import { describe, expect, test } from "vitest";
import { codedError } from "iterate/lib";
import { Webhook } from "standardwebhooks";
import { serveWebhook, webhooksRoot } from "./webhooks.ts";

const SIGNING_KEY = "test-mind-signing-key-0123456789";
const CONFIG = {
  controlPlaneHostname: "iterate.example.com",
  signingKey: { exposeSecret: () => SIGNING_KEY },
};

function signedPost(url: string, secret: string, payload: unknown, extraHeaders?: Record<string, string>) {
  const raw = JSON.stringify(payload);
  const id = "msg_123";
  const now = new Date();
  const signature = new Webhook(secret).sign(id, now, raw);
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
      "webhook-signature": signature,
      ...extraHeaders,
    },
    body: raw,
  });
}

describe("webhooks primitive", () => {
  test("mints deterministic endpoints, verifies Standard Webhooks, and forwards ordinary events", async () => {
    const root = webhooksRoot({ path: "/agents/a" }, CONFIG);
    const first = await root.endpoint({
      type: "events.iterate.com/ext/received",
      key: "https://upstream.example/events",
      payload: { source: "https://upstream.example/events" },
      headers: { subId: "x-sub-id" },
    });
    const second = await root.endpoint({
      key: "https://upstream.example/events",
      type: "events.iterate.com/ext/received",
      headers: { subId: "x-sub-id" },
      payload: { source: "https://upstream.example/events" },
    });
    expect(first).toEqual(second);
    expect(first.url).toContain("https://iterate.example.com/api/webhooks?token=");
    expect(first.secret.startsWith("whsec_")).toBe(true);

    const challenge = await serveWebhook(
      signedPost(first.url, first.secret, { type: "verification", challenge: "chal_1" }),
      SIGNING_KEY,
      async () => {
        throw new Error("should not append verification challenge");
      },
    );
    expect(challenge.status).toBe(200);
    expect(await challenge.json()).toEqual({ challenge: "chal_1" });

    const appended: { path: string; event: unknown }[] = [];
    const delivered = await serveWebhook(
      signedPost(first.url, first.secret, { eventId: "e1", data: { ok: true } }, { "x-sub-id": "sub_7" }),
      SIGNING_KEY,
      async (path, event) => {
        appended.push({ path, event });
      },
    );
    expect(delivered.status).toBe(200);
    expect(appended).toEqual([
      {
        path: "/agents/a",
        event: {
          type: "events.iterate.com/ext/received",
          idempotencyKey: 'webhook:["events.iterate.com/ext/received","https://upstream.example/events","msg_123"]',
          payload: {
            source: "https://upstream.example/events",
            subId: "sub_7",
            body: { eventId: "e1", data: { ok: true } },
          },
        },
      },
    ]);

    const duplicate = await serveWebhook(
      signedPost(first.url, first.secret, { eventId: "e1" }),
      SIGNING_KEY,
      async () => {
        throw codedError("IDEMPOTENCY_CONFLICT", "already stored");
      },
    );
    expect(duplicate.status).toBe(200);
  });

  test("refuses platform-only types, reserved body field, bad signatures, and tampered tokens", async () => {
    const root = webhooksRoot({ path: "/" }, CONFIG);
    await expect(
      root.endpoint({ type: "events.iterate.com/mind/worker-updated", key: "k" }),
    ).rejects.toThrow();
    await expect(
      root.endpoint({ type: "events.iterate.com/ext/received", key: "k", payload: { body: 1 } }),
    ).rejects.toThrow();

    const { url, secret } = await root.endpoint({ type: "events.iterate.com/ext/received", key: "k" });
    expect((await serveWebhook(new Request(url, { method: "GET" }), SIGNING_KEY)).status).toBe(405);
    expect((await serveWebhook(new Request(`${url}x`, { method: "POST" }), SIGNING_KEY)).status).toBe(404);
    expect(
      (
        await serveWebhook(
          signedPost(url, `whsec_${btoa("wrong-secret-012345678901234567890123456789")}`, { ok: 1 }),
          SIGNING_KEY,
        )
      ).status,
    ).toBe(401);
    expect(secret.startsWith("whsec_")).toBe(true);
  });
});
