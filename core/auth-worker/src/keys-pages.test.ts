import { base64url, keyIdOf, signedP256, statementText } from "iterate/signed";
import { expect, onTestFinished, test, vi } from "vitest";
import { sessionCookie } from "./cookies.ts";
import { allowsExactly, enrolPayloadOf, serviceKeyRequestOf, statementRows } from "./key-rules.ts";
import { keysPagesResponse } from "./keys-pages.ts";
import { KEY_ADDED } from "./signed-change.ts";
import { statementsResponse } from "./statements.ts";
import { sqliteStack } from "./test-support/index.ts";
import { userOf } from "./users.ts";

const ISSUER = "https://iterate.example.com";
const MIND = "iterate.example.com";

async function p256KeyPair() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = base64url(new Uint8Array((await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer));
  return { key: await keyIdOf(publicKey), publicKey, privateKey: pair.privateKey };
}

async function memberFixture() {
  const stack = sqliteStack();
  const user = await userOf(stack.env.DB, "owner@example.net");
  const memberKey = await p256KeyPair();
  stack.db
    .prepare(
      `insert into keys (id, user_id, public_key, format, label, added_via, added_by, added_at)
       values (?1, ?2, ?3, 'p256', 'Owner key', 'keys-page', ?2, ?4)`,
    )
    .run(memberKey.key, user.id, memberKey.publicKey, Date.now());
  const cookie = (await sessionCookie(stack.env, new Request(ISSUER), user, memberKey.key)).setCookie.split(";")[0]!;
  const enrol = async (service: Awaited<ReturnType<typeof p256KeyPair>>, label: string) => {
    const ask = { actor: "iterate-cloud", label, publicKey: service.publicKey, paths: ["/integrations/webhooks"] };
    const at = Date.now();
    const signed = await signedP256(
      statementText({ mind: MIND, path: "/", type: KEY_ADDED, payload: enrolPayloadOf(service.key, ask), at, expires: at + 60_000 }),
      memberKey.privateKey,
      memberKey.key,
    );
    const form = new FormData();
    for (const [k, v] of Object.entries({ ...ask, paths: ask.paths.join(","), cloud: "https://cloud.example.com", decision: "allow", signed: JSON.stringify(signed) }))
      form.set(k, v);
    return keysPagesResponse(stack.env, new Request(`${ISSUER}/keys/enrol`, { method: "POST", headers: { origin: ISSUER, cookie }, body: form }));
  };
  return { ...stack, cookie, enrol };
}

test("service key rules treat iterate-cloud and cloud params with no special privilege", async () => {
  const service = await p256KeyPair();
  const ask = serviceKeyRequestOf(new URLSearchParams({
    actor: "iterate-cloud", label: "Generic service", publicKey: service.publicKey,
    paths: "/integrations/webhooks", cloud: "https://cloud.example.com",
  }));
  expect(ask).toEqual({ actor: "iterate-cloud", label: "Generic service", publicKey: service.publicKey, paths: ["/integrations/webhooks"] });
  if ("refused" in ask) throw new Error(ask.refused);

  const payload = enrolPayloadOf(service.key, ask);
  expect(payload).toEqual({ key: service.key, actor: "iterate-cloud", label: "Generic service", paths: ["/integrations/webhooks"], provide: null });
  expect(allowsExactly(payload, service.key, ask)).toBe(true);

  const rows = statementRows(ask, { mind: MIND, key: service.key, person: "owner@example.net" });
  expect(rows.some((r) => r.label === "Published by")).toBe(false);
  expect(rows.find((r) => r.label === "Belongs to")).toMatchObject({ value: [{ text: "“Generic service”", from: "link" }] });
  expect(rows.find((r) => r.label === "Adds events at")?.note).toContainEqual({ text: "iterate-cloud", from: "link" });
});

test("enrolling service keys makes no outbound fetch, allows multiple keys per actor, and verifies signed events", async () => {
  const { env, db, cookie, enrol } = await memberFixture();
  const [first, second] = await Promise.all([p256KeyPair(), p256KeyPair()]);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("unexpected outbound fetch"); });
  onTestFinished(() => fetchSpy.mockRestore());

  const query = new URLSearchParams({
    actor: "iterate-cloud", label: "Webhook relay", publicKey: first.publicKey,
    paths: "/integrations/webhooks", cloud: "https://cloud.example.com",
  });
  const page = await keysPagesResponse(env, new Request(`${ISSUER}/keys/enrol?${query}`, { headers: { cookie } }));
  expect(page?.status).toBe(200);
  const html = await page!.text();
  expect(html).toContain("Add a service key");
  expect(html).not.toContain('name="cloud"');

  // Enrol, re-submit idempotently, and enrol a second key under the same actor.
  expect((await enrol(first, "Webhook relay"))?.status).toBe(200);
  expect((await enrol(first, "Webhook relay"))?.status).toBe(200);
  expect((await enrol(second, "Second relay"))?.status).toBe(200);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(db.prepare("select id from keys where actor is not null").all()).toHaveLength(2);

  const keysList = await keysPagesResponse(env, new Request(`${ISSUER}/keys`, { headers: { cookie } }));
  expect(keysList?.status).toBe(200);
  const keysHtml = await keysList!.text();
  expect(keysHtml).toContain("Webhook relay");
  expect(keysHtml).not.toContain("published by");

  const at = Date.now();
  const envelope = await signedP256(
    statementText({ mind: MIND, path: "/integrations/webhooks/github", type: "events.iterate.com/github/webhook-received", payload: { ok: true }, at, expires: at + 60_000 }),
    first.privateKey,
    first.key,
  );
  const admitted = await statementsResponse(env, new Request(`${ISSUER}/statements`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope),
  }));
  expect(admitted.status).toBe(200);
  expect(await admitted.json()).toMatchObject({ path: "/integrations/webhooks/github", type: "events.iterate.com/github/webhook-received" });
});
