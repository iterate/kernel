import { timingSafeEqual } from "node:crypto";
import {
  SECRET_HELD_HEADER,
  SECRET_USE_HEADER,
  VAULT_ANSWER_HEADER,
} from "iterate/secret-placeholder";
import { decodeFacts, FACTS_HEADER } from "iterate/facts";
import { env as vaultEnv } from "cloudflare:workers";
import { expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import type { Envelope } from "iterate/signed";
import { hmacSha256Hex } from "../secrets.ts";
import { encryptSecretMaterial } from "../secret-at-rest.ts";
import {
  APPROVED,
  HOLD_MS,
  MAX_WAITING,
  REJECTED,
  RULE_CONFIGURED,
  SecretDurableObject,
} from "./durable-object.ts";
import { PinnedOutbound } from "./exchange-jail.ts";

// workerd's own comparison, which Node's Web Crypto has not got
Object.assign(crypto.subtle, { timingSafeEqual });

const PATH = "/secrets/gmail";
const MEMBER = "key-member";
const UNCHECKED = "key-member-unchecked";
const GMAIL = ["https://gmail.googleapis.com"];

/** A sealed cell in this code's shape that another vault's key sealed: its value opens nowhere
 *  here. */
const cellOfAnotherVault = {
  cell: {
    context: PATH,
    urls: GMAIL,
    refresh: null,
    version: 1,
    nonce: "nonce-of-the-other-vault",
    material: {
      algorithm: "AES-256-GCM+SECRET-V1",
      iv: "AAAA",
      ciphertext: "AAAA",
    },
    placement: "header",
    operations: [],
    lendTo: [],
  },
};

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
  const get = useRequest(
    "https://gmail.googleapis.com/gmail/v1/users/me/messages",
    {
      method: "GET",
    },
  );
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
    `That takes your key, whether the rules for mail and calls are locked or not: go back, and press "Save with passkey" in the block of ${PATH}`,
  );
  await decide(MEMBER, {
    type: "events.iterate.com/secret/approval-rule-configured",
    payload: { rule: null },
  });
  expect(await secret.approvals(PATH)).toEqual({ rule: null, held: [] });
});

test("a refresh endpoint over http is refused when a secret is set", async () => {
  const { secret } = await vault();
  await expect(
    secret.secret(PATH, "set", {
      material: { refreshToken: "r", clientId: "c" },
      urls: ["http://provider.example"],
      refresh: {
        kind: "oauth-refresh-token",
        tokenEndpoint: "http://provider.example/token",
      },
    }),
  ).rejects.toThrow("must be an https URL");
});

/** What a request is told that would open a WebSocket with a secret that has a rule. */
const NO_WEBSOCKET = `itx.fetch: ${PATH} has an approval rule, so it opens no WebSocket\n`;

/** A request whose headers say what it is, for a secret with a rule: what the secret holds when
 *  a plain token is not enough, and what the request is told. */
/** The Worker's variables: the config of a mind at `iterate.example.com`, and an at-rest key. */
const VARS = {
  ITERATE: JSON.stringify({
    mindId: "a".repeat(64),
    controlPlaneHostname: "iterate.example.com",
    zones: ["example.com", "second.example"],
    ownerEmails: ["owner@example.net"],
    topology: "full-cloudflare",
  }),
  ITERATE__AT_REST_KEY: "at-rest-key-for-tests-only",
  // a stack whose deploy made no OAuth client at Cloudflare (../stack-client.test.ts has one)
  // a stack whose deploy made no SFU app or TURN key (../stack-secrets.test.ts has them)
  ITERATE__CLOUDFLARE_REALTIME: JSON.stringify({
    sfu: { refusal: "Authentication error" },
    turn: { refusal: "Authentication error" },
  }),
};

/** A vault with one secret and its rule. With `cloud`, the secret is one connected through the
 *  client `github` of the Cloud at that origin, which the secret's record keeps, and the stack
 *  signs what it asks of that Cloud. No variable of the Worker names a Cloud. */
async function vault(
  options: {
    cloud?: string;
    /** A cell that no connect writes: its token endpoint is at this origin, not at `cloud`. */
    broker?: string;
    rule?: { methods: string[]; hosts: string[] };
    /** What the secret holds, when a plain token is not enough: a grant's tokens. */
    material?: Record<string, string>;
  } = {},
) {
  const sent: {
    authorization: string | null;
    body: string;
    extra: string | null;
  }[] = [];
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
  const list: { calls: number; wait?: (call: number) => Promise<void> } = {
    calls: 0,
  };
  const env = {
    ...VARS,
    // the vault's sets of paths, by name: "index" (a rule or a held request) and "set"
    APPROVALS: {
      getByName: (name: string) => {
        const paths = sets.get(name) ?? new Set<string>();
        sets.set(name, paths);
        // A call of the list is a call of another object: it lets another call of the secret's
        // object in. A test holds one call open to put a set or a delete into that moment.
        const called = async () => {
          list.calls += 1;
          await list.wait?.(list.calls);
        };
        return {
          add: async (path: string) => {
            await called();
            paths.add(path);
          },
          remove: async (path: string) => {
            await called();
            paths.delete(path);
          },
        };
      },
    },
    // believes the statement: who signed is the key the envelope names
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
          // a passkey says whether it checked its user; this one did not
          ...(envelope.signature.key === UNCHECKED && { userVerified: false }),
        },
        statement: JSON.parse(envelope.statement),
      }),
    },
  };
  // the cast: the object reads only the bindings above
  const state = fakeState(PATH);
  const secret = new SecretDurableObject(state as never, env as never);
  await secret.secret(PATH, "set", {
    material: options.material || "real-token-aaaa",
    urls: ["https://gmail.googleapis.com"],
  });
  if (options.cloud) {
    // Only a connect through the Cloud's own page makes such a secret (`set` refuses a client):
    // the stored cell is given what that connect writes: the client's name, its Cloud's origin
    // and its broker.
    // The value is sealed again with it: a cell opens only as the thing it was sealed as.
    // the cast: the stored cell, as the object's own seal wrote it a moment ago
    const current = state.storage.kv.get("current") as {
      cell: {
        context: string;
        urls: string[];
        version: number;
        nonce: string;
        material: unknown;
        refresh: unknown;
        placement: string;
        operations: string[];
        lendTo: string[] | null;
      };
    };
    const {
      context,
      urls,
      version,
      nonce,
      material: _sealed,
      refresh: _none,
      ...use
    } = current.cell;
    const refresh = {
      kind: "oauth-refresh-token" as const,
      tokenEndpoint: `${options.broker || options.cloud}/clients/github/token`,
      client: { cloud: "github", origin: options.cloud },
    };
    const material = await encryptSecretMaterial(
      options.material || "real-token-aaaa",
      { context, urls, refresh, version, nonce, use },
      env.ITERATE__AT_REST_KEY,
    );
    state.storage.kv.put("current", {
      ...current,
      cell: { ...current.cell, refresh, material },
    });
  }
  await secret.tightenRule(PATH, {
    rule: options.rule || {
      methods: ["POST"],
      hosts: ["gmail.googleapis.com"],
    },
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
    approve: (digest: string) =>
      decide(MEMBER, { type: APPROVED, about: [digest] }),
    /** The paths in the vault's set of secrets that are set. */
    listedAsSet: () => [...(sets.get("set") ?? [])],
    /** Holds the list's call that is `after` calls from now open. Answers a promise that settles
     *  when that call has come, with the function that lets it go on. */
    holdListCall: (after: number) => {
      const at = list.calls + after;
      return new Promise<() => void>((reached) => {
        list.wait = (call) =>
          call === at
            ? new Promise<void>((go) => reached(go))
            : Promise.resolve();
      });
    },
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
async function handedOut(
  secret: SecretDurableObject,
  until = Date.now() + 60_000,
) {
  const proof = await hmacSha256Hex(
    "at-rest-key-for-tests-only",
    JSON.stringify([PATH, "exportSealed", until]),
  );
  // the object's verbs answer untyped
  return z
    .object({
      result: z.object({ sealed: z.string() }),
      facts: z.array(z.unknown()),
    })
    .parse(await secret.secret(PATH, "exportSealed", { proof, until }));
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

const CLOUD_OF_GRANTS = "https://cloud.example.com";
/** A person's grant as a connect through the Cloud leaves it: the tokens and the client's id. */
const GRANT = {
  accessToken: "old-access",
  refreshToken: "old-refresh",
  clientId: "Iv1.client",
};
const REFRESHED = (ok: boolean) => ({
  type: "events.iterate.com/secret/refreshed",
  payload: { kind: "oauth-refresh-token", ok },
});

/** The stack's deploy named an egress gateway: the vault's `EGRESS_GATEWAY` for one test. It says
 *  what it was handed, and answers `answer`. */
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
