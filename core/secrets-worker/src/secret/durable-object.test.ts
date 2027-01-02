import { generateKeyPairSync, timingSafeEqual } from "node:crypto";
import {
  SECRET_FRAMES_HEADER,
  SECRET_HELD_HEADER,
  SECRET_USE_HEADER,
  VAULT_ANSWER_HEADER,
} from "iterate/secret-placeholder";
import { decodeFacts, FACTS_HEADER } from "iterate/facts";
import { ITX_PERSON_HEADER, ITX_PRINCIPAL_HEADER } from "iterate/principal";
import { env as vaultEnv } from "cloudflare:workers";
import { expect, onTestFinished, test, vi } from "vitest";
import * as v from "valibot";
import type { Envelope } from "iterate/signed";
import { secretsResponse } from "../http.ts";
import { assertPinnedTokenEndpoint, hmacSha256Hex } from "../secrets.ts";
import { APPROVED, REJECTED, SecretDurableObject } from "./durable-object.ts";

Object.assign(crypto.subtle, { timingSafeEqual });

const PATH = "/secrets/gmail";
const MEMBER = "key-member";
const UNCHECKED = "key-member-unchecked";

test("a conditional deletion cannot remove the replacement at the same path", async () => {
  const { secret } = await vault();
  const describe = () => secret.secret(PATH, "describe", undefined) as Promise<{ set: boolean; version: number }>;
  const { version } = await describe();
  await secret.secret(PATH, "set", { material: "replacement", urls: ["https://example.com"] });
  await expect(secret.secret(PATH, "delete", { ifVersion: version })).rejects.toThrow("Secret changed");
  const changed = await describe();
  expect(changed.set).toBe(true);
  expect(changed.version).toBeGreaterThan(version);
  await secret.secret(PATH, "delete", { ifVersion: changed.version });
  expect((await describe()).set).toBe(false);
});

test("a matching request is held at once with its fact, and the wait call sends it once with the real value", async () => {
  const { secret, sent, approve } = await vault();
  const first = await secret.fetch(gmailPost("hello"));
  const { digest } = (await first.clone().json()) as { digest: string };
  expect({
    status: first.status,
    kind: first.headers.get(VAULT_ANSWER_HEADER),
    facts: decodeFacts(first.headers.get(FACTS_HEADER) || ""),
    sent,
  }).toMatchObject({
    status: 202,
    kind: "held",
    facts: [
      {
        path: PATH,
        events: [
          {
            type: "events.iterate.com/secret/approval-requested",
            payload: { digest, method: "POST" },
          },
          { payload: { status: 202 } },
        ],
      },
    ],
    sent: [],
  });
  const waited = secret.fetch(waitCall(digest));
  await approve(digest);
  expect({ status: (await waited).status, sent }).toEqual({
    status: 200,
    sent: [
      {
        authorization: "Bearer real-token-aaaa",
        body: '{"raw":"hello"}',
        extra: null,
      },
    ],
  });
  const again = await secret.fetch(gmailPost("hello"));
  expect({
    status: again.status,
    kind: again.headers.get(VAULT_ANSWER_HEADER),
    sends: sent.length,
  }).toEqual({
    status: 409,
    kind: "sent-before",
    sends: 1,
  });
});

test("a wait call sends the stored text, not the body or headers it carries itself", async () => {
  const { secret, sent, approve } = await vault();
  const digest = await held(secret, "stored");
  const waited = secret.fetch(
    waitCall(digest, { body: '{"raw":"other"}', headers: { "x-extra": "1" } }),
  );
  await approve(digest);
  await waited;
  expect(sent).toEqual([
    {
      authorization: "Bearer real-token-aaaa",
      body: '{"raw":"stored"}',
      extra: null,
    },
  ]);
});

test("a wait call for a digest that does not wait in this secret is refused", async () => {
  const other = await vault();
  const digest = await held(other.secret, "elsewhere");
  const { secret, sent } = await vault();
  const answer = await secret.fetch(waitCall(digest));
  expect({
    status: answer.status,
    kind: answer.headers.get(VAULT_ANSWER_HEADER),
    sends: sent.length,
  }).toEqual({
    status: 404,
    kind: "refused",
    sends: 0,
  });
});

test("a rejection answers the wait call 403 with the reason, and nothing is sent", async () => {
  const { secret, sent, decide } = await vault();
  const digest = await held(secret, "no");
  const waited = secret.fetch(waitCall(digest));
  await decide(MEMBER, {
    type: REJECTED,
    about: [digest],
    payload: { reason: "not this one" },
  });
  const answer = await waited;
  expect({
    status: answer.status,
    kind: answer.headers.get(VAULT_ANSWER_HEADER),
    text: await answer.text(),
    sends: sent.length,
  }).toMatchObject({
    status: 403,
    kind: "rejected",
    text: expect.stringContaining("not this one"),
    sends: 0,
  });
});

test("a rule set while a request is being sent holds it: the rule is read again right before it leaves", async () => {
  const { secret, sent, state } = await vault();
  const get = useRequest("https://gmail.googleapis.com/gmail/v1/users/me/messages", {
    method: "GET",
  });
  // the rule names POST when the request arrives, and GET too by the time it would leave
  const read = state.storage.kv.get;
  let reads = 0;
  state.storage.kv.get = (key: string) =>
    key === "approval-rule" && ++reads > 1
      ? { methods: ["GET", "POST"], hosts: ["gmail.googleapis.com"] }
      : read(key);
  const answer = await secret.fetch(get);
  expect({
    status: answer.status,
    kind: answer.headers.get(VAULT_ANSWER_HEADER),
    sent,
  }).toEqual({ status: 409, kind: "refused", sent: [] });
});

test("a request with a secret is pinned, then substituted, then handed to the gateway once: the gateway gets the value, and the caller's answer has it redacted", async () => {
  const { secret, upstream } = await vault();
  const carried = gatewayOf(
    (request) =>
      new Response("ok", {
        headers: { "x-echo": request.headers.get("authorization") ?? "" },
      }),
  );
  const answer = await secret.fetch(useRequest(MESSAGES, { method: "GET" }));
  expect({ status: answer.status, echo: answer.headers.get("x-echo") }).toEqual(
    {
      status: 200,
      echo: "Bearer [redacted]",
    },
  );
  expect(carried).toEqual([
    {
      url: MESSAGES,
      authorization: "Bearer real-token-aaaa",
      redirect: "manual",
    },
  ]);
  expect(upstream).not.toHaveBeenCalled();
});

test("a request that the pin refuses, and one that waits for an approval, never reach the gateway", async () => {
  const { secret, upstream } = await vault();
  const carried = gatewayOf(() => new Response("carried"));
  const outside = await secret.fetch(
    useRequest("https://example.net/steal", { method: "GET" }),
  );
  expect(outside).toMatchObject({ status: 403 });
  const held = await secret.fetch(gmailPost("hello"));
  expect([held.status, held.headers.get(VAULT_ANSWER_HEADER)]).toEqual([
    202,
    "held",
  ]);
  expect(carried).toEqual([]);
  expect(upstream).not.toHaveBeenCalled();
});

test("a member's passkey that did not check its user approves no request and changes no rule", async () => {
  const { secret, sent, decide } = await vault();
  const digest = await held(secret, "hello");
  const answers = [
    await decide(UNCHECKED, { type: APPROVED, about: [digest] }),
    await decide(UNCHECKED, {
      type: "events.iterate.com/secret/approval-rule-configured",
      payload: { rule: null },
    }),
  ];
  expect(answers.map((answer) => answer.result.error)).toEqual([
    expect.stringContaining("did not check that it is you"),
    expect.stringContaining("did not check that it is you"),
  ]);
  expect({ sent, approvals: await secret.approvals(PATH) }).toMatchObject({
    sent: [],
    approvals: {
      rule: { methods: ["POST"] },
      held: [{ digest, state: "waiting" }],
    },
  });
});

test("the sealed cell leaves the vault only for a caller that proves the at-rest key, as ciphertext, and one fact says that it left", async () => {
  const { secret } = await vault();

  // whoever does not hold the at-rest key gets no ciphertext to keep for a day when the key leaks
  await expect(
    secret.secret(PATH, "exportSealed", {
      proof: "0".repeat(64),
      until: Date.now() + 60_000,
    }),
  ).rejects.toThrow("no proof under the at-rest key");
  const exported = await handedOut(secret);

  expect(exported).toEqual({
    result: { sealed: expect.not.stringContaining("real-token-aaaa") },
    facts: [
      {
        path: PATH,
        events: [
          {
            type: "events.iterate.com/secret/exported",
            payload: { path: PATH },
          },
        ],
      },
    ],
  });
  expect(JSON.parse(exported.result.sealed)).toMatchObject({
    cell: { context: PATH, urls: ["https://gmail.googleapis.com"], version: 1 },
  });
});

test("a handed-out cell whose pin was changed does not open: an import cannot widen where a secret goes", async () => {
  const { secret } = await vault();
  const { sealed } = (await handedOut(secret)).result;
  await secret.secret(PATH, "delete", undefined);
  const stored = JSON.parse(sealed);
  const widened = JSON.stringify({
    ...stored,
    cell: { ...stored.cell, urls: ["https://evil.example.com"] },
  });

  await expect(
    secret.secret(PATH, "importSealed", {
      cell: widened,
      proof: await hmacSha256Hex(
        "at-rest-key-for-tests-only",
        JSON.stringify([PATH, widened]),
      ),
    }),
  ).rejects.toThrow("does not open under this stack's at-rest key");
  expect(await secret.secret(PATH, "describe", {})).toMatchObject({
    set: false,
  });
  // The changed cell has the true cell's nonce. It wrote nothing, so it does not shut the true
  // cell out: a damaged copy of a backup, tried first, must not lock out the good one.
  expect(
    await secret.secret(PATH, "importSealed", {
      cell: sealed,
      proof: await hmacSha256Hex(
        "at-rest-key-for-tests-only",
        JSON.stringify([PATH, sealed]),
      ),
    }),
  ).toMatchObject({ result: { path: PATH } });
});

test("a POST that a header makes a DELETE is held by a rule for DELETE, and a plain POST is not", async () => {
  const { secret, sent, decide } = await vault();
  await decide(MEMBER, {
    type: "events.iterate.com/secret/approval-rule-configured",
    payload: { rule: { methods: ["DELETE"], hosts: ["gmail.googleapis.com"] } },
  });
  const post = (headers: Record<string, string>) =>
    secret.fetch(
      useRequest("https://gmail.googleapis.com/gmail/v1/users/me/messages/m1", {
        method: "POST",
        headers,
        body: "{}",
      }),
    );
  const answers = [
    await post({}),
    await post({ "X-HTTP-Method-Override": "DELETE" }),
  ];
  expect({
    statuses: answers.map((answer) => answer.status),
    kinds: answers.map((answer) => answer.headers.get(VAULT_ANSWER_HEADER)),
    sends: sent.length,
  }).toEqual({ statuses: [200, 202], kinds: [null, "held"], sends: 1 });
});

test("a rule cannot be loosened without a signature, and a member's signed statement removes it", async () => {
  const { secret, decide } = await vault();
  const by = { userId: "user_aaaa", email: "member@example.com" };
  await expect(
    secret.tightenRule(PATH, {
      rule: { methods: ["PUT"], hosts: ["gmail.googleapis.com"] },
      by,
    }),
  ).rejects.toThrow(
    `That takes your key, whether the rule for mail is locked or not: go back, and press "Save with passkey" in the block of ${PATH}`,
  );
  await decide(MEMBER, {
    type: "events.iterate.com/secret/approval-rule-configured",
    payload: { rule: null },
  });
  expect(await secret.approvals(PATH)).toEqual({ rule: null, held: [] });
});

async function startConnection({
  provider = "https://mcp.cloudflare.com",
  placement = "header",
  checkAccount = false,
} = {}) {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("unexpected network request")));
  const path = "/secrets/cloudflare";
  const state = fakeState(path);
  const env = {
    ...VARS,
    SECRET: { getByName: () => secret },
    APPROVALS: { getByName: () => ({ add: async () => {} }) },
  };
  const secret = new SecretDurableObject(state as never, env as never);
  const { result } = v.parse(
    v.object({ result: v.object({ authorizationUrl: v.string(), nonce: v.string() }) }),
    await secret.secret(path, "beginOAuth", {
      authorizationEndpoint: provider + "/authorize",
      tokenEndpoint: provider + "/token",
      revocationEndpoint: provider + "/revoke",
      clientId: "example",
      clientAuth: "none",
      ...(checkAccount && {
        account: { url: provider + "/me", id: "id" },
        expectAccount: "example.com",
      }),
      placement,
      scope: "dns.read",
      grantedWithin: ["dns.read"],
      straightToProvider: true,
    }),
  );
  const visit = (url: string | URL, cookie = "") =>
    secretsResponse(
      new Request(url, {
        headers: {
          accept: "text/html",
          cookie,
          [ITX_PERSON_HEADER]: JSON.stringify({
            userId: "member",
            method: "email",
            name: "Member",
            email: "member@example.com",
          }),
          [ITX_PRINCIPAL_HEADER]: JSON.stringify({ actor: MEMBER }),
        },
      }),
      env as never,
    );
  const page = await visit(result.authorizationUrl);
  const cookie = page.headers.get("set-cookie")?.split(";")[0] || "";
  const status = async () => (await secret.secret(path, "oauthResult", { nonce: result.nonce }) as { result: unknown }).result;
  const saved = () => !!state.storage.kv.get("current");
  return { page, cookie, visit, status, saved };
}

function callbackOf(page: Response) {
  expect(page.status).toBe(302);
  const provider = new URL(page.headers.get("location")!);
  expect(provider.searchParams.get("scope")).toBe("dns.read");
  const callback = new URL(provider.searchParams.get("redirect_uri")!);
  callback.searchParams.set("state", provider.searchParams.get("state")!);
  return callback;
}

test("Cloudflare starts at the provider and a decline needs the original browser", async () => {
  const { page, cookie, visit, status } = await startConnection();
  const callback = callbackOf(page);
  expect(new URL(page.headers.get("location")!).origin).toBe("https://mcp.cloudflare.com");
  expect(await page.text()).toBe("");
  expect(cookie).toContain("__Host-itx-oauth-start-");
  callback.searchParams.set("error", "access_denied");
  expect((await visit(callback)).status).toBe(403);
  expect(await status()).toMatchObject({ status: "pending" });
  const declined = await visit(callback, cookie);
  expect(declined.status).toBe(200);
  expect(declined.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(await declined.text()).not.toContain("account-warning");
  expect(await status()).toMatchObject({ status: "declined" });
});

test("a provider error mentioning write access is not a grant", async () => {
  const { page, cookie, visit, saved } = await startConnection();
  const callback = callbackOf(page);
  callback.searchParams.set("error", "invalid_scope");
  callback.searchParams.set("scope", "dns.write");
  const reply = await visit(callback, cookie);
  expect(reply.status).toBe(400);
  const html = await reply.text();
  expect(html).toContain("invalid_scope");
  expect(html).not.toContain("account-warning");
  expect(saved()).toBe(false);
});

test.each(["https://mcp.cloudflare.com", "https://login.example.com"])(
  "unusual uses keep the standard disclosures for %s",
  async (provider) => {
    const { page } = await startConnection({ provider, placement: "url" });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Connect an account");
    expect(html).toContain("Tokens sent only to");
    expect(html).toContain(provider);
    expect(html).toContain("It may be placed in a URL.");
    expect(html).not.toContain("account-warning");
    expect(html).not.toContain("<style nonce=");
  },
);

test("other providers keep their direct flow and original refusal for writes", async () => {
  const { page, cookie, visit } = await startConnection({ provider: "https://login.example.com" });
  const callback = callbackOf(page);
  expect(new URL(page.headers.get("location")!).origin).toBe("https://login.example.com");
  callback.searchParams.set("code", "example");
  gatewayOf(() => Response.json({ access_token: "example", scope: "dns.write" }));
  const reply = await visit(callback, cookie);
  expect(reply.status).toBe(400);
  const html = await reply.text();
  expect(html).toContain("Storing the tokens for /secrets/cloudflare failed");
  expect(html).toContain("dns.write");
  expect(html).not.toContain("account-warning");
  expect(html).not.toContain("Try again");
});

test("a read-only connection needs no account lookup", async () => {
  const { page, cookie, visit, saved } = await startConnection();
  const callback = callbackOf(page);
  callback.searchParams.set("code", "example");
  const requests = gatewayOf(() => Response.json({ access_token: "example", scope: "dns.read" }));
  expect((await visit(callback, cookie)).status).toBe(200);
  expect(requests.map(({ url }) => url)).toEqual(["https://mcp.cloudflare.com/token"]);
  expect(saved()).toBe(true);
});

test.each([
  ["dns.read", "example.com", "complete", 1],
  ["dns.read", "other.example", "failed", 1],
  ["dns.read", undefined, "failed", 1],
  ["dns.read billing:read", "example.com", "failed", 0],
  ["dns.read workers-scripts.content_read", "example.com", "failed", 0],
  ["dns.read unknown.permission", "example.com", "failed", 0],
  ["dns.read ai-search.run", "example.com", "failed", 0],
  [undefined, "example.com", "failed", 0],
] as const)("scope ceilings precede optional account checks (case %#)", async (scope, id, outcome, lookups) => {
  const { page, cookie, visit, status, saved } = await startConnection({
    provider: "https://login.example.com",
    checkAccount: true,
  });
  const callback = callbackOf(page);
  callback.searchParams.set("code", "example");
  callback.searchParams.set("scope", "dns.write");
  const requests = gatewayOf((request) =>
    request.url.endsWith("/token")
      ? Response.json({ access_token: "example", scope })
      : Response.json({ id }),
  );
  const reply = await visit(callback, cookie);
  const html = await reply.text();
  expect(reply.status).toBe(outcome === "complete" ? 200 : 400);
  expect(requests.filter(({ url }) => url.endsWith("/me"))).toHaveLength(lookups);
  expect(await status()).toMatchObject({ status: outcome });
  expect(saved()).toBe(outcome === "complete");
  expect(html).not.toContain("account-warning");
  expect(html).not.toContain("write access");
  expect(html).not.toContain("<style nonce=");
  if (outcome === "failed") {
    expect(html).toContain("Storing the tokens");
    expect(decodeFacts(reply.headers.get(FACTS_HEADER)!)[0].events[0].type).toBe(
      "events.iterate.com/secret/grant-refused",
    );
  }
});

test.each([
  "dns.read " + "workers-scripts.write ".repeat(200),
  "dns.read,billing:write",
  "workers-scripts.edit",
  "workers-scripts.admin",
  "access.revoke",
  "cache.purge",
])("Cloudflare warns on a refused write grant and retries read-only (case %#)", async (scope) => {
  const { page, cookie, visit, status, saved } = await startConnection();
  const callback = callbackOf(page);
  callback.searchParams.set("code", "example");
  callback.searchParams.set("scope", "dns.read");
  let retrying = false;
  const requests = gatewayOf((request) =>
    request.url.endsWith("/token")
      ? Response.json({ access_token: "example", refresh_token: "refresh", scope: retrying ? "dns.read" : scope })
      : Response.json({ id: "example.com" }),
  );
  const reply = await visit(callback, cookie);
  expect(reply.status).toBe(400);
  expect(saved()).toBe(false);
  expect(await status()).toMatchObject({ status: "failed" });
  expect(requests.some(({ url }) => url.endsWith("/mcp"))).toBe(false);
  expect(requests.filter(({ url }) => url.endsWith("/revoke"))).toHaveLength(2);
  expect(decodeFacts(reply.headers.get(FACTS_HEADER)!)[0].events[0]).toMatchObject({
    type: "events.iterate.com/secret/grant-refused",
    payload: { revoked: true },
  });
  const html = await reply.text();
  expect(html).toContain("Connection not saved");
  expect(html).toContain("write access");
  expect(html).toContain("Do not grant write access to the Cloudflare account that hosts this deployment");
  expect(html).toContain('aria-describedby="account-warning"');
  expect(html).not.toContain("workers-scripts.write");
  expect(html).not.toContain("/secrets/cloudflare");
  const styleNonce = html.match(/<style nonce="([^"]+)">/)?.[1];
  expect(styleNonce).toBeTruthy();
  const styles = reply.headers.get("content-security-policy")?.match(/style-src [^;]+/)?.[0];
  expect(styles).toContain("'nonce-" + styleNonce + "'");
  const retry = html.match(/href="([^"]+)">Retry with read-only access/)![1].replaceAll("&#38;", "&");
  const redirect = await visit(new URL(retry, callback), cookie);
  const next = callbackOf(redirect);
  const newCookie = redirect.headers.get("set-cookie")!.split(";")[0];
  expect(newCookie).not.toBe(cookie);
  next.searchParams.set("code", "retry");
  retrying = true;
  expect((await visit(next, cookie)).status).toBe(403);
  const done = await visit(next, newCookie);
  expect(done.status).toBe(200);
  expect(await done.text()).not.toContain("account-warning");
  expect(await status()).toMatchObject({ status: "complete", scopes: ["dns.read"] });
  expect(saved()).toBe(true);
});

const VARS = {
  ITERATE: JSON.stringify({
    mindId: "a".repeat(64),
    controlPlaneHostname: "iterate.example.com",
    zones: ["example.com", "second.example"],
    ownerEmails: ["owner@example.net"],
    topology: "full-cloudflare",
  }),
  ITERATE__AT_REST_KEY: "at-rest-key-for-tests-only",
  ITERATE__CLOUDFLARE_REALTIME: JSON.stringify({
    sfu: { refusal: "Authentication error" },
    turn: { refusal: "Authentication error" },
  }),
};

async function vault() {
  const sent: { authorization: string | null; body: string; extra: string | null }[] = [];
  const upstream = vi.fn(async (request: Request) => {
    sent.push({
      authorization: request.headers.get("authorization"),
      body: await request.text(),
      extra: request.headers.get("x-extra"),
    });
    return new Response("sent");
  });
  vi.stubGlobal("fetch", upstream);
  const sets = new Map<string, Set<string>>();
  const env = {
    ...VARS,
    APPROVALS: {
      getByName: (name: string) => {
        const paths = sets.get(name) ?? new Set<string>();
        sets.set(name, paths);
        return {
          add: async (path: string) => void paths.add(path),
          remove: async (path: string) => void paths.delete(path),
        };
      },
    },
    AUTH: {
      sign: async (input: object) => ({
        statement: JSON.stringify(input),
        signature: { format: "p256", key: "key-stack", sig: "sig" },
      }),
      verify: async (envelope: Envelope) => ({
        signer: {
          principal: { actor: envelope.signature.key },
          key: envelope.signature.key,
          label: "test key",
          member: envelope.signature.key.startsWith(MEMBER),
          ...(envelope.signature.key === UNCHECKED && { userVerified: false }),
        },
        statement: JSON.parse(envelope.statement),
      }),
    },
  };
  const state = fakeState(PATH);
  const secret = new SecretDurableObject(state as never, env as never);
  await secret.secret(PATH, "set", {
    material: "real-token-aaaa",
    urls: ["https://gmail.googleapis.com"],
  });
  await secret.tightenRule(PATH, {
    rule: { methods: ["POST"], hosts: ["gmail.googleapis.com"] },
    by: { userId: "user_aaaa", email: "member@example.com" },
  });
  const decide = (
    key: string,
    fields: { type: string; about?: string[]; payload?: object; path?: string },
  ) =>
    secret.decide(PATH, {
      statement: JSON.stringify({
        mind: "iterate.example.com",
        path: PATH,
        at: 0,
        expires: 1,
        nonce: "n",
        ...fields,
      }),
      signature: { format: "p256", key, sig: "sig" },
    });
  return {
    secret,
    state,
    upstream,
    sent,
    decide,
    approve: (digest: string) => decide(MEMBER, { type: APPROVED, about: [digest] }),
  };
}

async function held(secret: SecretDurableObject, raw: string): Promise<string> {
  const answer = await secret.fetch(gmailPost(raw));
  return ((await answer.json()) as { digest: string }).digest;
}

function waitCall(
  digest: string,
  init: { body?: string; headers?: Record<string, string> } = {},
) {
  return useRequest(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [SECRET_HELD_HEADER]: digest,
        ...init.headers,
      },
      body: init.body,
    },
  );
}

/** The secret's stored cell, as the vault hands it out to a caller that proves the at-rest key. */
async function handedOut(secret: SecretDurableObject, until = Date.now() + 60_000) {
  const proof = await hmacSha256Hex(
    "at-rest-key-for-tests-only",
    JSON.stringify([PATH, "exportSealed", until]),
  );
  // the object's verbs answer untyped
  return v.parse(
    v.object({
      result: v.object({ sealed: v.string() }),
      facts: v.array(v.unknown()),
    }),
    await secret.secret(PATH, "exportSealed", { proof, until }),
  );
}

function useRequest(url: string, init: RequestInit) {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer getSecret("${PATH}")`);
  headers.set(SECRET_USE_HEADER, PATH);
  return new Request(url, { ...init, headers });
}

function gmailPost(raw: string) {
  return useRequest(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        traceparent: `00-${crypto.randomUUID()}-01`,
      },
      body: JSON.stringify({ raw }),
    },
  );
}

// ordered as SQLite's
function fakeState(name: string) {
  const store = new Map<string, unknown>();
  return {
    id: { name },
    exports: {},
    storage: {
      kv: {
        get: (key: string) => structuredClone(store.get(key)),
        put: (key: string, value: unknown) =>
          void store.set(key, structuredClone(value)),
        delete: (key: string) => store.delete(key),
        list: ({ prefix = "" }: { prefix?: string } = {}) =>
          [...store.entries()]
            .filter(([key]) => key.startsWith(prefix))
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, value]) => [key, structuredClone(value)]),
      },
    },
  };
}

function gatewayOf(answer: (request: Request) => Promise<Response> | Response) {
  const carried: {
    url: string;
    authorization: string | null;
    redirect?: string;
  }[] = [];
  const bindings = vaultEnv as { EGRESS_GATEWAY?: unknown };
  bindings.EGRESS_GATEWAY = {
    fetch: async (request: Request, init?: RequestInit) => {
      carried.push({
        url: request.url,
        authorization: request.headers.get("authorization"),
        redirect: init?.redirect,
      });
      return answer(request);
    },
  };
  onTestFinished(() => void delete bindings.EGRESS_GATEWAY);
  return carried;
}
const MESSAGES = "https://gmail.googleapis.com/gmail/v1/users/me/messages";

const MUSE = "/secrets/muse";
const REALTIME = "https://api.meta.ai/v1/voice/realtime";
const HANDSHAKE = JSON.stringify({
  model: "muse-realtime-voice-1.0",
  authorization: { access_token: `getSecret("${MUSE}")` },
});

/** A secret for a service that takes its key in a socket's first frame. */
async function frameVault(bodyFields?: object[]) {
  const secret = new SecretDurableObject(fakeState(MUSE) as never, {
    ...VARS,
    APPROVALS: { getByName: () => ({ add: async () => {}, remove: async () => {} }) },
  } as never);
  await secret.secret(MUSE, "set", {
    material: "muse-key-aaaa",
    urls: ["https://api.meta.ai"],
    ...(bodyFields && { bodyFields }),
  });
  return secret;
}

function socketTo(url: string, frames: string | null, upgrade = true) {
  const headers = new Headers({ [SECRET_USE_HEADER]: MUSE });
  if (upgrade) headers.set("upgrade", "websocket");
  if (frames !== null) headers.set(SECRET_FRAMES_HEADER, frames);
  return new Request(url, { headers });
}

test("a socket that asks for its frames to be filled is dialled without the header or the value, and each frame with the placeholder gets the value at its declared field alone", async () => {
  const secret = await frameVault([
    { method: "GET", url: REALTIME, field: "authorization.access_token" },
  ]);
  const dialled: { url: string; headers: [string, string][] }[] = [];
  gatewayOf((request) => {
    dialled.push({ url: request.url, headers: [...request.headers] });
    // A service cannot make the vault's entry relay a socket by naming the header itself.
    return new Response("dialled", { headers: { [SECRET_FRAMES_HEADER]: "fill" } });
  });
  const answer = await secret.fetch(socketTo(REALTIME, `getSecret("${MUSE}")`));
  expect({
    status: answer.status,
    marked: answer.headers.get(SECRET_FRAMES_HEADER),
    dialled,
  }).toEqual({
    status: 200,
    marked: null,
    dialled: [{ url: REALTIME, headers: [["upgrade", "websocket"]] }],
  });
  expect(await secret.fillFrame(MUSE, REALTIME, HANDSHAKE)).toEqual({
    frame: JSON.stringify({
      model: "muse-realtime-voice-1.0",
      authorization: { access_token: "muse-key-aaaa" },
    }),
  });
  expect(
    await secret.fillFrame(MUSE, REALTIME, JSON.stringify({ say: `getSecret("${MUSE}")` })),
  ).toEqual({
    refused:
      "itx.fetch: a frame of this socket names a secret, which goes only as the whole string at authorization.access_token of a JSON frame",
  });
  expect(
    await secret.fillFrame(
      MUSE,
      REALTIME,
      JSON.stringify({ authorization: { access_token: 'getSecret("/secrets/other")' } }),
    ),
  ).toEqual({
    refused: 'itx.fetch: getSecret("/secrets/other") does not belong to the secret /secrets/muse',
  });
  expect(await secret.fillFrame(MUSE, "https://api.meta.ai/v1/other", HANDSHAKE)).toMatchObject({
    refused: expect.stringContaining("fills no frame of a socket to https://api.meta.ai/v1/other"),
  });
});

test("a socket's frames are filled only where the secret says so: undeclared, not an upgrade, or naming another secret, it is refused before anything is dialled", async () => {
  const undeclared = await frameVault();
  const declared = await frameVault([
    { method: "GET", url: REALTIME, field: "authorization.access_token" },
  ]);
  const dialled = gatewayOf(() => new Response("dialled"));
  const refusals = await Promise.all(
    [
      undeclared.fetch(socketTo(REALTIME, `getSecret("${MUSE}")`)),
      declared.fetch(socketTo(REALTIME, `getSecret("${MUSE}")`, false)),
      declared.fetch(socketTo(REALTIME, `Bearer getSecret("${MUSE}")`)),
    ].map(async (answer) => [(await answer).status, (await (await answer).text()).trim()]),
  );
  expect(refusals).toEqual([
    [
      403,
      `itx.fetch: ${MUSE} fills no frame of a socket to ${REALTIME}: set it with bodyFields: [{ method: "GET", url: "${REALTIME}", field }]`,
    ],
    [403, `itx.fetch: the ${SECRET_FRAMES_HEADER} header goes on a WebSocket upgrade alone`],
    [
      403,
      `itx.fetch: the ${SECRET_FRAMES_HEADER} header is the placeholder getSecret("${MUSE}") alone`,
    ],
  ]);
  expect(dialled).toEqual([]);
});

test("a socket with no frames header goes as before, even to a URL whose frames the secret fills", async () => {
  const secret = await frameVault([
    { method: "GET", url: REALTIME, field: "authorization.access_token" },
  ]);
  const dialled = gatewayOf(() => new Response("dialled"));
  const headers = new Headers({
    [SECRET_USE_HEADER]: MUSE,
    upgrade: "websocket",
    authorization: `Bearer getSecret("${MUSE}")`,
  });
  const answer = await secret.fetch(new Request(REALTIME, { headers }));
  expect({ status: answer.status, dialled }).toEqual({
    status: 200,
    dialled: [{ url: REALTIME, authorization: "Bearer muse-key-aaaa", redirect: "manual" }],
  });
});


async function temporaryLogin(revoke = 200, add = async () => {}) {
  const issuer = "https://issuer.example";
  const loopbackRedirectUri = "http://localhost:8877/oauth/callback";
  const requests = gatewayOf(async request => {
    const params = new URLSearchParams(await request.text());
    expect(params.get("client_id")).toBe("example");
    if (request.url === issuer + "/revoke") {
      if (params.get("token") === "private-refresh") throw Error("unreachable");
      expect(params.get("token")).toBe("private-token");
      return new Response(null, { status: revoke });
    }
    expect(request.url).toBe(issuer + "/token");
    if (params.get("code") === "lost") throw Error("response lost");
    if (params.get("code") === "expired") return new Response(null, { status: 400 });
    if (params.get("code") === "with-refresh")
      return Response.json({ access_token: "private-token", refresh_token: "private-refresh" });
    expect(params.get("code")).toBe("private-code");
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("redirect_uri")).toBe(loopbackRedirectUri);
    expect(params.get("code_verifier")).toBeTruthy();
    return Response.json({ access_token: "private-token", scope: "read" });
  });
  const storage = fakeState(PATH);
  const env = {
    ...VARS,
    SECRET: { getByName: () => secret },
    APPROVALS: { getByName: () => ({ add, remove: async () => {} }) },
  };
  const secret = new SecretDurableObject(storage as never, env as never);
  const { result: { authorizationUrl, nonce } } = v.parse(
    v.object({ result: v.object({ authorizationUrl: v.string(), nonce: v.string() }) }),
    await secret.secret(PATH, "beginOAuth", {
      authorizationEndpoint: issuer + "/authorize", tokenEndpoint: issuer + "/token",
      revocationEndpoint: issuer + "/revoke", temporary: true, loopbackRedirectUri,
      clientId: "example", clientAuth: "none", scope: "read", anyoneWithLink: true,
    }),
  );
  const page = await secretsResponse(new Request(authorizationUrl, {
    headers: { accept: "text/html" },
  }), env as never);
  const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
  const html = await page.text();
  expect(html).toContain("code_challenge_method=S256");
  expect(html).toContain(encodeURIComponent(loopbackRedirectUri));
  const state = html.match(/name="state" value="([^"]+)"/)![1]!;
  const origin = new URL(authorizationUrl).origin;
  const finish = (address = loopbackRedirectUri, browser = cookie, answer = "code=private-code") =>
    secretsResponse(new Request(origin + "/secrets/oauth/callback", {
      method: "POST", headers: { cookie: browser, origin },
      body: new URLSearchParams({ state, redirect: address + "?state=" + state + "&" + answer }),
    }), env as never);
  return {
    requests, finish, nonce,
    replace: () => secret.secret(PATH, "set", { material: "replacement", urls: [issuer] }),
    beginAgain: () => secret.secret(PATH, "beginOAuth", {
      clientId: "another", authorizationEndpoint: issuer + "/authorize", tokenEndpoint: issuer + "/token",
    }),
    status: () => secret.secret(PATH, "oauthResult", { nonce }),
    drop: () => secret.secret(PATH, "delete", undefined),
  };
}

test.each([200, 503])("temporary grant wakes the waiter and reports revoke HTTP %i", async statusCode => {
  const { requests, status, finish, drop, nonce } = await temporaryLogin(statusCode);
  expect((await finish("https://wrong.example")).status).toBe(400);
  expect((await finish(undefined, "")).status).toBe(403);
  expect(await status()).toMatchObject({ result: { status: "pending" } });
  expect(requests).toHaveLength(0);
  const answer = await finish();
  expect(answer.status).toBe(200);
  expect(decodeFacts(answer.headers.get(FACTS_HEADER)!)).toMatchObject([
    { path: PATH, events: [{ type: "events.iterate.com/secret/set", payload: { nonce } }] },
  ]);
  expect(await answer.text()).not.toContain("private-");
  expect(await status()).toMatchObject({ result: { status: "complete", scopes: ["read"] } });
  const revoked = statusCode === 200;
  expect(await drop()).toMatchObject({
    result: { revoked },
    facts: [{ path: PATH, events: [{ type: "events.iterate.com/secret/deleted", payload: { nonce, revoked } }] }],
  });
  expect(await drop()).toEqual({ result: { path: PATH, revoked }, facts: [] });
  expect(await status()).toMatchObject({ result: { status: "unavailable" } });
  expect(requests).toHaveLength(2);
});

test("a failed refresh token revocation still attempts to revoke the access token", async () => {
  const { finish, drop, requests } = await temporaryLogin();
  expect((await finish(undefined, undefined, "code=with-refresh")).status).toBe(200);
  expect(await drop()).toMatchObject({ result: { revoked: false } });
  expect(requests.map(r => new URL(r.url).pathname)).toEqual(["/token", "/revoke", "/revoke"]);
});

test("temporary access cannot be overwritten by another grant or a set", async () => {
  const { replace, beginAgain, finish, status, drop } = await temporaryLogin();
  await expect(beginAgain()).rejects.toThrow(/temporary access/);
  await expect(replace()).rejects.toThrow(/temporary access/);
  expect((await finish()).status).toBe(200);
  await expect(beginAgain()).rejects.toThrow(/temporary access/);
  await expect(replace()).rejects.toThrow(/temporary access/);
  expect(await status()).toMatchObject({ result: { status: "complete" } });
  expect(await drop()).toMatchObject({ result: { revoked: true } });
  await replace();
  expect(await drop()).toMatchObject({ result: { path: PATH } });
});

test("cancelling an unanswered attempt clears its waiter without claiming revocation", async () => {
  const { nonce, finish, requests, drop } = await temporaryLogin();
  expect(await drop()).toEqual({
    result: { path: PATH },
    facts: [{ path: PATH, events: [{ type: "events.iterate.com/secret/deleted", payload: { path: PATH, nonce } }] }],
  });
  expect((await finish()).status).toBe(400);
  expect(requests).toHaveLength(0);
});

test("failure to store a temporary grant triggers revocation and reports unconfirmed cleanup", async () => {
  const { finish, drop, nonce, status } = await temporaryLogin(503, async () => { throw Error("storage failed"); });
  const answer = await finish();
  expect(await answer.text()).toContain("Revoke the grant at the provider");
  expect(decodeFacts(answer.headers.get(FACTS_HEADER)!)).toMatchObject([
    { path: PATH, events: [
      { type: "events.iterate.com/secret/grant-refused", payload: { nonce, revoked: false } },
      { type: "events.iterate.com/secret/oauth-ended", payload: { nonce, status: "failed" } },
    ] },
  ]);
  expect(await status()).toMatchObject({ result: { status: "failed" } });
  expect(await drop()).toMatchObject({ result: { revoked: false } });
  expect(await drop()).toMatchObject({ result: { revoked: false } });
});

test("a lost exchange response leaves cleanup unconfirmed", async () => {
  const { finish, status, drop } = await temporaryLogin();
  const answer = await finish(undefined, undefined, "code=lost");
  expect(await answer.text()).toContain("revoke any grant");
  expect(await status()).toMatchObject({ result: { status: "failed" } });
  expect(await drop()).toMatchObject({ result: { revoked: false } });
});

test("a failed temporary code exchange wakes the waiter", async () => {
  const { finish, status } = await temporaryLogin();
  const answer = await finish(undefined, undefined, "code=expired");
  expect(answer.status).toBe(400);
  expect(decodeFacts(answer.headers.get(FACTS_HEADER)!)).toMatchObject([
    { path: PATH, events: [{ type: "events.iterate.com/secret/oauth-ended", payload: { status: "failed" } }] },
  ]);
  expect(await status()).toMatchObject({ result: { status: "failed" } });
});

test("a declined loopback attempt emits oauth-ended without exchanging a code", async () => {
  const { requests, finish } = await temporaryLogin();
  const answer = await finish(undefined, undefined, "error=access_denied");
  expect(decodeFacts(answer.headers.get(FACTS_HEADER)!)).toMatchObject([
    { path: PATH, events: [{ type: "events.iterate.com/secret/oauth-ended", payload: { status: "declined" } }] },
  ]);
  expect(requests).toHaveLength(0);
});

test("cancellation during storage revokes the grant without publishing it", async () => {
  const writing = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const { requests, finish, status, drop } = await temporaryLogin(200, async () => {
    writing.resolve();
    await proceed.promise;
  });
  const answer = finish();
  await writing.promise;
  expect(await drop()).toMatchObject({ result: { revoked: false } });
  proceed.resolve();
  expect((await answer).status).toBe(400);
  expect(await drop()).toMatchObject({ result: { revoked: true } });
  expect(await status()).toMatchObject({ result: { status: "unavailable" } });
  expect(requests.map(r => new URL(r.url).pathname)).toEqual(["/token", "/revoke"]);
});

test("delete sees revocation details as soon as the temporary token is stored", async () => {
  const stored = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let writes = 0;
  const { requests, finish, status, drop } = await temporaryLogin(200, async () => {
    if (++writes === 2) {
      stored.resolve();
      await proceed.promise;
    }
  });
  const answer = finish();
  await stored.promise;
  expect(await drop()).toMatchObject({ result: { revoked: true } });
  proceed.resolve();
  expect((await answer).status).toBe(400);
  expect(await status()).toMatchObject({ result: { status: "unavailable" } });
  expect(requests.map(r => new URL(r.url).pathname)).toEqual(["/token", "/revoke"]);
});

const [OAUTH_AUTH, OAUTH_API, OAUTH_EVIL] = ["https://auth.example.com", "https://api.example.com", "https://evil.example.com"];
const OAUTH_TOKEN = `${OAUTH_AUTH}/oauth/token`;
const oauthRefresh = (tokenEndpoint = OAUTH_TOKEN) => ({ kind: "oauth-refresh-token", tokenEndpoint, clientAuth: "client_secret_post" });

function oauthHarness() {
  const objects = new Map<string, SecretDurableObject>();
  const env = {
    ...VARS, APPROVALS: { getByName: () => ({ add: async () => {}, remove: async () => {} }) },
    SECRET: { getByName: (n: string) => objects.get(n) ?? objects.set(n, new SecretDurableObject(fakeState(n) as never, env as never)).get(n)! },
  };
  const call = (p: string, verb: string, arg?: unknown) => env.SECRET.getByName(p).secret(p, verb, arg);
  const visit = (url: string | URL, cookie = "") => secretsResponse(new Request(url, { headers: {
    accept: "text/html", cookie, [ITX_PRINCIPAL_HEADER]: JSON.stringify({ actor: MEMBER }),
    [ITX_PERSON_HEADER]: JSON.stringify({ userId: "member", method: "email", name: "Member", email: "member@example.com" }),
  } }), env as never);
  const use = (p: string, url: string, field = "accessToken") =>
    env.SECRET.getByName(p).fetch(new Request(url, { headers: { authorization: `Bearer getSecret("${p}", { field: "${field}" })`, [SECRET_USE_HEADER]: p } }));
  const complete = async (p: string, options: object) => {
    const { result } = (await call(p, "beginOAuth", options)) as { result: { authorizationUrl: string } };
    const consent = await visit(result.authorizationUrl);
    const html = await consent.text(), cookie = consent.headers.get("set-cookie")?.split(";")[0] ?? "";
    const provider = new URL((await visit(html.match(/<a class="button" href="([^"]+)">Continue<\/a>/)![1]!.replaceAll("&#38;", "&"), cookie)).headers.get("location")!);
    const cb = `${provider.searchParams.get("redirect_uri")}?state=${encodeURIComponent(provider.searchParams.get("state")!)}&code=initial-code`;
    return { html, done: await visit(cb, cookie) };
  };
  return { call, use, complete, secretOf: env.SECRET.getByName };
}

test("OAuth compares the slot at begin and again before committing the grant", async () => {
  const { call, secretOf } = oauthHarness();
  const begin = async (ifVersion: unknown) => {
    const answer = await call(PATH, "beginOAuth", {
      authorizationEndpoint: OAUTH_AUTH + "/authorize", tokenEndpoint: OAUTH_TOKEN,
      clientId: "example", clientAuth: "none", anyoneWithLink: true, ifVersion,
    }) as { result: { nonce: string } };
    return answer.result.nonce;
  };
  const finish = (nonce: string) => secretOf(PATH).completeOAuth(PATH, { nonce, code: "example", by: null });
  const set = () => call(PATH, "set", { material: "replacement", urls: [OAUTH_API] });
  const version = async () => (await call(PATH, "describe") as { version: number }).version;
  for (const invalid of [null, -1, 0.5, "0"]) await expect(begin(invalid)).rejects.toThrow(/ifVersion/);
  await expect(begin(1)).rejects.toThrow("Secret changed");
  const initial = await begin(0);
  await set();
  await expect(finish(initial)).rejects.toThrow("changed since");
  const held = await version();
  // A competing write reserves its version while begin is preparing PKCE.
  const raced = begin(held);
  const writing = set();
  await expect(raced).rejects.toThrow("Secret changed");
  await writing;
  const accepted = await begin(await version());
  await expect(begin(0)).rejects.toThrow("Secret changed");
  await expect(begin(held)).rejects.toThrow("Secret changed");
  let replace = true;
  gatewayOf(async () => {
    if (replace) await set();
    return Response.json({ access_token: "example-access" });
  });
  await expect(finish(accepted)).resolves.toHaveProperty("refused");
  await call(PATH, "delete");
  replace = false;
  await expect(finish(await begin(0))).resolves.toHaveProperty("result");
  expect(await version()).toBeGreaterThan(held);
});

test.each([429, 503])("OAuth refresh cooldown on %i covers expiry and 401, and ends on replacement", async status => {
  const { call, use } = oauthHarness();
  const set = (expired: boolean) => call(PATH, "set", {
    material: {
      accessToken: "old", refreshToken: "renew", clientId: "client",
      ...(expired && { accessTokenExpiresAt: new Date(0).toISOString() }),
    },
    urls: [OAUTH_API], refresh: oauthRefresh(),
  });
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  let calls = 0;
  gatewayOf(req => {
    if (req.url !== OAUTH_TOKEN) return new Response(null, { status: 401 });
    calls++;
    return new Response(null, { status, headers: status === 503 ? { "retry-after": "4" } : {} });
  });
  const read = async () => {
    const result = await use(PATH, OAUTH_API + "/data");
    expect(result.status).toBe(401);
    expect(decodeFacts(result.headers.get(FACTS_HEADER) || "")[0]?.events).toContainEqual(expect.objectContaining({
      type: "events.iterate.com/secret/refreshed", payload: expect.objectContaining({ answerLost: true }),
    }));
  };
  await set(true);
  await read();
  await read();
  expect(calls).toBe(1);
  await set(false);
  await read();
  expect(calls).toBe(2);
  const until = start + (status === 503 ? 4_000 : 30_000);
  clock.mockReturnValue(until - 1);
  await read();
  expect(calls).toBe(2);
  clock.mockReturnValue(until);
  await read();
  expect(calls).toBe(3);
});

test("standard OAuth separates tokenEndpoint from API urls, defaults urls, and refreshes without leaking tokens", async () => {
  const [p, defP] = ["/secrets/separate", "/secrets/def"];
  const { call, use, complete } = oauthHarness();
  let apiCalls = 0;
  const carried = gatewayOf(async (req) => {
    if (req.url === OAUTH_TOKEN) {
      const f = new URLSearchParams(await req.clone().text());
      if (f.get("grant_type") === "authorization_code") return Response.json({ access_token: "tok-1", refresh_token: "ref-1", expires_in: 3600, scope: "read" });
      expect([f.get("client_id"), f.get("client_secret")]).toEqual(["client-ex", "secret-ex"]);
      return Response.json(f.get("refresh_token") === "ref-1" ? { access_token: "tok-2", refresh_token: "ref-2", expires_in: 1 } : { access_token: "tok-3", refresh_token: "ref-3", expires_in: 3600 });
    }
    return req.url === `${OAUTH_API}/v1/items` && ++apiCalls === 2 ? new Response("expired", { status: 401 }) : Response.json({ access_token: "default-tok" });
  });
  const { html, done } = await complete(p, {
    authorizationEndpoint: `${OAUTH_AUTH}/oauth/authorize`, tokenEndpoint: OAUTH_TOKEN,
    clientId: "client-ex", clientSecret: "secret-ex", clientAuth: "client_secret_post", urls: [OAUTH_API], scope: "read",
  });
  expect([done.status, html.includes("Token refresh host"), html.includes(OAUTH_AUTH)]).toEqual([200, true, true]);
  expect(await call(p, "describe")).toMatchObject({ set: true, urls: [OAUTH_API], refresh: "oauth-refresh-token" });
  // Access token goes to OAUTH_API alone; token host & refresh fields are refused; 401 & expires_in=1 refresh via OAUTH_TOKEN.
  expect((await use(p, `${OAUTH_API}/v1/items`)).status).toBe(200);
  for (const blocked of [`${OAUTH_AUTH}/v1/items`, OAUTH_TOKEN]) expect((await use(p, blocked)).status).toBe(403);
  for (const f of ["refreshToken", "clientSecret", "clientId"]) expect((await use(p, `${OAUTH_API}/v1/items`, f)).status).toBe(403);
  expect([(await use(p, `${OAUTH_API}/v1/items`)).status, (await use(p, `${OAUTH_API}/v1/items`)).status, (await use(p, `${OAUTH_AUTH}/v1/items`)).status]).toEqual([200, 200, 403]);
  expect([carried.every((c) => c.redirect === "manual"), carried.map((c) => [c.url, c.authorization])]).toEqual([true, [
    [OAUTH_TOKEN, null], [`${OAUTH_API}/v1/items`, "Bearer tok-1"], [`${OAUTH_API}/v1/items`, "Bearer tok-1"],
    [OAUTH_TOKEN, null], [`${OAUTH_API}/v1/items`, "Bearer tok-2"], [OAUTH_TOKEN, null], [`${OAUTH_API}/v1/items`, "Bearer tok-3"],
  ]]);
  const def = await complete(defP, { authorizationEndpoint: `${OAUTH_AUTH}/authorize`, tokenEndpoint: `${OAUTH_AUTH}/token`, clientId: "c", clientAuth: "none" });
  expect([def.done.status, def.html.includes("Token refresh host"), (await use(defP, `${OAUTH_AUTH}/me`)).status, (await use(defP, "https://other.example.com/me")).status]).toEqual([200, false, 200, 403]);
  expect(await call(defP, "describe")).toMatchObject({ set: true, urls: [OAUTH_AUTH] });
});

test("OAuth refuses invalid/tampered token endpoints, redirects on exchange/refresh, and removed cloud options", async () => {
  const p = "/secrets/strict", { call, use, complete } = oauthHarness();
  expect(() => assertPinnedTokenEndpoint(OAUTH_TOKEN, OAUTH_TOKEN)).not.toThrow();
  for (const bad of [`${OAUTH_AUTH}/other`, `${OAUTH_TOKEN}?a=1`, "http://auth.example.com/oauth/token"]) expect(() => assertPinnedTokenEndpoint(bad, OAUTH_TOKEN)).toThrow();
  const base = { authorizationEndpoint: `${OAUTH_AUTH}/authorize`, tokenEndpoint: `${OAUTH_AUTH}/token`, clientId: "ex" };
  for (const bad of [
    { ...base, tokenEndpoint: "http://auth.example.com/token" }, { ...base, tokenEndpoint: "https://u:p@auth.example.com/token" },
    { ...base, tokenEndpoint: `${OAUTH_AUTH}/token#f` }, { ...base, urls: [] }, { ...base, urls: [OAUTH_API], account: { url: `${OAUTH_AUTH}/userinfo`, id: "sub" } },
    { client: { cloud: "github", origin: "https://cloud.example.com" } }, { ...base, platform: "github" }, { ...base, install: true },
  ]) await expect(call(p, "beginOAuth", bad)).rejects.toThrow();

  const redirect = () => new Response(null, { status: 302, headers: { location: `${OAUTH_EVIL}/steal` } });
  const onExchange = gatewayOf(redirect);
  expect((await complete(p, { ...base, tokenEndpoint: OAUTH_TOKEN, clientAuth: "none", urls: [OAUTH_API] })).done.status).toBe(400);
  expect([onExchange, await call(p, "describe")]).toEqual([[{ url: OAUTH_TOKEN, authorization: null, redirect: "manual" }], { path: p, set: false }]);

  await call(p, "set", { material: { accessToken: "tok-1", refreshToken: "ref-1", clientId: "ex", clientSecret: "sec-1" }, urls: [OAUTH_API], refresh: oauthRefresh() });
  const onRefresh = gatewayOf((r) => (r.url === `${OAUTH_API}/v1/data` ? new Response("expired", { status: 401 }) : redirect()));
  const answer = await use(p, `${OAUTH_API}/v1/data`);
  expect([answer.status, onRefresh]).toEqual([401, [{ url: `${OAUTH_API}/v1/data`, authorization: "Bearer tok-1", redirect: "manual" }, { url: OAUTH_TOKEN, authorization: null, redirect: "manual" }]]);
  expect(decodeFacts(answer.headers.get(FACTS_HEADER) || "")[0]?.events).toContainEqual(expect.objectContaining({ type: "events.iterate.com/secret/refreshed", payload: expect.objectContaining({ ok: false }) }));

  const until = Date.now() + 60_000, proof = (x: unknown) => hmacSha256Hex("at-rest-key-for-tests-only", JSON.stringify(x));
  const parsed = JSON.parse(((await call(p, "exportSealed", { proof: await proof([p, "exportSealed", until]), until })) as { result: { sealed: string } }).result.sealed);
  const tampered = JSON.stringify({ ...parsed, cell: { ...parsed.cell, refresh: { ...parsed.cell.refresh, tokenEndpoint: `${OAUTH_EVIL}/token` } } });
  await call(p, "delete");
  await expect(call(p, "importSealed", { cell: tampered, proof: await proof([p, tampered]) })).rejects.toThrow("does not open under this stack's at-rest key");
});

test("secrets.set and borrowed clientSecret cannot exfiltrate material, and GitHub BYO app refreshes cleanly", async () => {
  const [p, clientP, borrowP, ghP] = ["/secrets/oauth-existing", "/secrets/oauth-client", "/secrets/oauth-borrower", "/secrets/github-byo"], { call, use } = oauthHarness();
  await call(p, "set", { material: { accessToken: "old-a", refreshToken: "old-r", clientId: "c", clientSecret: "old-s" }, urls: [OAUTH_API], refresh: oauthRefresh() });
  await expect(call(p, "set", { urls: [OAUTH_EVIL], refresh: oauthRefresh(`${OAUTH_EVIL}/token`) })).rejects.toThrow(/material is a string or a JSON object/);
  await call(p, "set", { material: { accessToken: "caller-bbbb" }, urls: [OAUTH_EVIL], refresh: oauthRefresh(`${OAUTH_EVIL}/token`) });
  const sent = gatewayOf(() => new Response("expired", { status: 401 }));
  expect([(await use(p, `${OAUTH_EVIL}/check`)).status, sent]).toEqual([401, [{ url: `${OAUTH_EVIL}/check`, authorization: "Bearer caller-bbbb", redirect: "manual" }]]);

  await call(clientP, "set", { material: "pinned-secret", urls: [OAUTH_AUTH], lendTo: null });
  await call(borrowP, "set", { material: { accessToken: "exp", accessTokenExpiresAt: "2000-01-01T00:00:00.000Z", refreshToken: "r", clientId: "c", clientSecret: `getSecret("${clientP}")` }, urls: [OAUTH_API], refresh: oauthRefresh(`${OAUTH_EVIL}/token`) });
  const borrowed = gatewayOf(() => new Response("ok"));
  expect([(await use(borrowP, `${OAUTH_API}/v1/test`)).status, borrowed.some((r) => r.url.startsWith(OAUTH_EVIL))]).toEqual([200, false]);

  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const gh = { apiOrigin: "https://api.github.com", installationId: "67890", kind: "github-app-installation" }, ghBase = { material: { appId: "12345", privateKey }, urls: [gh.apiOrigin] };
  for (const client of [{ cloud: "github", origin: "https://cloud.example.com" }, { platform: "github" }, { mind: "github" }])
    await expect(call(ghP, "set", { ...ghBase, refresh: { ...gh, client } })).rejects.toThrow(/refresh\.client/);
  await call(ghP, "set", { ...ghBase, refresh: gh });
  const ghCalls = gatewayOf((r) => r.url.endsWith("/access_tokens") ? Response.json({ token: "ghs-token-aaaa" }) : Response.json({ ok: true }));
  expect([(await use(ghP, "https://api.github.com/repos/org/repo")).status, ghCalls]).toEqual([200, [
    { url: "https://api.github.com/app/installations/67890/access_tokens", authorization: expect.stringMatching(/^Bearer [^.]+\.[^.]+\.[^.]+$/), redirect: "manual" },
    { url: "https://api.github.com/repos/org/repo", authorization: "Bearer ghs-token-aaaa", redirect: "manual" },
  ]]);
});

test("an issuer registration is exclusive and a borrowed credential must stay in the header", async () => {
  const path = "/secrets/borrowed", app = "/secrets/issuer-client";
  const endpoint = "https://iterate.issuer.example/secrets/oauth/clients/issuer-client";
  const { call, use } = oauthHarness();
  const config = JSON.stringify({
    clientId: "example", tokenEndpoint: OAUTH_TOKEN, authorizationEndpoint: OAUTH_AUTH + "/authorize",
    policy: "https://issuer.example/policy", urls: [OAUTH_API], clientAuth: "client_secret_post",
  });
  const registration = {
    operations: ["oauthClient"], urls: [OAUTH_AUTH, OAUTH_API], material: { config, clientSecret: "test-private" },
  };
  await call(app, "set", registration);
  await expect(call(app, "set", { ...registration, lendTo: null })).rejects.toThrow(/exclusively/);
  await expect(call(app, "oauthClient")).rejects.toThrow(/verb/);
  expect((await use(app, OAUTH_TOKEN, "clientSecret")).status).toBe(403);
  const options = { authorizationEndpoint: endpoint + "/authorize", tokenEndpoint: endpoint,
    clientId: "opaque-loan", clientAuth: "vault", urls: [OAUTH_API], scope: "read" };
  await expect(call(path, "beginOAuth", { ...options, placement: "url" })).rejects.toThrow(/header/);
});
