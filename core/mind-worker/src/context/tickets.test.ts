import { describe, expect, test } from "vitest";
import { serveTicketRedeem, ticketsRoot, verifyTicketSession } from "./tickets.ts";

const SIGNING_KEY = "test-mind-signing-key-0123456789";

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      get: async (key: string) => store.get(key) ?? null,
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
    } as unknown as KVNamespace,
  };
}

describe("golden tickets primitive", () => {
  test("creates, lists without token, redeems with CORS, enforces maxUses, and revokes both redeem and active sessions", async () => {
    const { kv } = fakeKv();
    const deps = { signingKey: { exposeSecret: () => SIGNING_KEY }, kv };
    const meet = ticketsRoot(
      { path: "/apps/meet", caller: () => ({ principal: { actor: "user_jonas" } }) },
      deps,
    );
    const other = ticketsRoot({ path: "/apps/other" }, deps);

    const created = await meet.create({
      label: "Standup",
      maxUses: 2,
      expiresInSeconds: 3600,
    });
    expect(created.id.startsWith("tkt_")).toBe(true);
    expect(created.token.startsWith("itkt_")).toBe(true);
    expect(created.path).toBe("/apps/meet");
    expect(created.createdBy).toBe("user_jonas");

    // list() returns active summary and NEVER includes token
    const listed = await meet.list();
    expect(listed).toEqual([
      {
        id: created.id,
        path: "/apps/meet",
        createdBy: "user_jonas",
        label: "Standup",
        maxUses: 2,
        uses: 0,
        expiresAt: created.expiresAt,
      },
    ]);
    expect("token" in listed[0]!).toBe(false);

    // OPTIONS preflight returns CORS *
    const preflight = await serveTicketRedeem(
      new Request("https://iterate.example.com/api/ticket", { method: "OPTIONS" }),
      deps,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

    // First redeem succeeds and mints verifiable itgs_ guest session
    const r1 = await serveTicketRedeem(
      new Request("https://iterate.example.com/api/ticket", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: created.token, name: "Ada" }),
      }),
      deps,
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("access-control-allow-origin")).toBe("*");
    expect(r1.headers.get("cache-control")).toBe("no-store");
    const b1 = (await r1.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      guest: { userId: string; name: string; method: string; ticket: Record<string, unknown> };
    };
    expect(b1.token_type).toBe("Bearer");
    expect(b1.access_token.startsWith("itgs_")).toBe(true);
    expect(b1.guest).toMatchObject({
      name: "Ada",
      method: "guest",
      ticket: { id: created.id, path: "/apps/meet", createdBy: "user_jonas", label: "Standup" },
    });

    const verified = await verifyTicketSession(b1.access_token, deps);
    expect(verified).toMatchObject({
      person: { userId: b1.guest.userId, email: "", name: "Ada", method: "guest" },
      ticket: { id: created.id, path: "/apps/meet", createdBy: "user_jonas", label: "Standup" },
    });

    // Second redeem succeeds with default name "Guest", third hits maxUses (403)
    const r2 = await serveTicketRedeem(
      new Request("https://iterate.example.com/api/ticket", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: created.token }),
      }),
      deps,
    );
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as { guest: { name: string } }).guest.name).toBe("Guest");

    const r3 = await serveTicketRedeem(
      new Request("https://iterate.example.com/api/ticket", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: created.token }),
      }),
      deps,
    );
    expect(r3.status).toBe(403);

    // Wrong-path revoke is refused
    await expect(other.revoke(created.id)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Same-path revoke invalidates list, future redemptions, AND active sessions immediately
    expect(await meet.revoke(created.id)).toEqual({ ok: true });
    expect(await meet.list()).toEqual([]);
    expect(await verifyTicketSession(b1.access_token, deps)).toBeNull();
    const afterRevoke = await serveTicketRedeem(
      new Request("https://iterate.example.com/api/ticket", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: created.token }),
      }),
      deps,
    );
    expect(afterRevoke.status).toBe(403);
  });
});
