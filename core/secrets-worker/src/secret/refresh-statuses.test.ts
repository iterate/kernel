// A REFRESH THAT NAMES STATUSES (iterate/api `SecretRefresh`, `statuses`), AT THE SECRET'S OBJECT
// (./durable-object.ts): a provider that answers a token it has ended with a status that is not
// 401 (OpenAI: a cancelled ChatGPT plan token is a 400). Such an answer starts one refresh, and
// the next ones of ten minutes start none: the status may be the request's own fault.
import { timingSafeEqual } from "node:crypto";
import { decodeFacts, FACTS_HEADER } from "iterate/facts";
import { SECRET_USE_HEADER } from "iterate/secret-placeholder";
import { expect, onTestFinished, test, vi } from "vitest";
import { SecretDurableObject } from "./durable-object.ts";

// workerd's own comparison, which Node's Web Crypto has not got
Object.assign(crypto.subtle, { timingSafeEqual });

const PATH = "/secrets/plan";
const API = "https://api.example.com";
const TOKEN_URL = `${API}/token`;

test("a status that the secret's refresh names starts a refresh and one retry, once in ten minutes", async () => {
  const { stored, sent, use } = await vault([400], (call) =>
    call.url === TOKEN_URL
      ? Response.json({ access_token: `new-access-${sent.length}` })
      : new Response("Bad Request", { status: call.authorization === "Bearer old-access" ? 400 : 200 }),
  );
  expect((await use()).status).toBe(200);
  expect(sent).toEqual([
    { url: `${API}/models`, authorization: "Bearer old-access" },
    { url: TOKEN_URL, authorization: null },
    { url: `${API}/models`, authorization: "Bearer new-access-2" },
  ]);

  // a 400 for a token that is good is the request's own: it comes back as it is, with no refresh
  sent.length = 0;
  const bad = () => new Response("Bad Request", { status: 400 });
  expect((await use(bad)).status).toBe(400);
  expect(sent.map((call) => call.url)).toEqual([`${API}/models`]);

  // ten minutes on, one more refresh is tried for such an answer
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  vi.setSystemTime(Date.now() + 11 * 60_000);
  sent.length = 0;
  expect((await use(bad)).status).toBe(400);
  expect(sent.map((call) => call.url)).toEqual([`${API}/models`, TOKEN_URL, `${API}/models`]);
  // the secret is as it was made: its refresh still names the status
  expect(stored()).toMatchObject({ kind: "oauth-refresh-token", statuses: [400] });
});

test("a refresh that the provider refuses after such a status is a fact of the use, and the answer comes back as it was", async () => {
  const { sent, use } = await vault([400], (call) =>
    call.url === TOKEN_URL
      ? new Response("refresh_token_invalidated", { status: 401 })
      : new Response("Bad Request", { status: 400 }),
  );
  const answer = await use();
  expect({
    status: answer.status,
    text: await answer.text(),
    facts: decodeFacts(answer.headers.get(FACTS_HEADER) || ""),
  }).toMatchObject({
    status: 400,
    text: "Bad Request",
    facts: [
      {
        path: PATH,
        events: [
          { type: "events.iterate.com/secret/used", payload: { status: 400 } },
          {
            type: "events.iterate.com/secret/refreshed",
            payload: {
              kind: "oauth-refresh-token",
              ok: false,
              answerLost: false,
              error: expect.stringContaining("answered 401"),
            },
          },
        ],
      },
    ],
  });
  // the refused refresh token is not sent again by each request that follows
  await use();
  expect(sent.map((call) => call.url)).toEqual([`${API}/models`, TOKEN_URL, `${API}/models`]);
});

test("a 400 starts no refresh for a secret whose refresh names no status, and a 401 starts one each time", async () => {
  const { sent, use } = await vault(undefined, (call) =>
    call.url === TOKEN_URL
      ? Response.json({ access_token: "new-access" })
      : new Response("no", { status: 400 }),
  );
  expect((await use()).status).toBe(400);
  expect(sent.map((call) => call.url)).toEqual([`${API}/models`]);
  const unauthorized = () => new Response("no", { status: 401 });
  await use(unauthorized);
  await use(unauthorized);
  expect(sent.filter((call) => call.url === TOKEN_URL)).toHaveLength(2);
});

test("a secret's refresh keeps the statuses that it names in order, and refuses what is no error status", async () => {
  const set = (statuses: unknown) =>
    vault(statuses, () => new Response("sent")).then(({ stored }) => stored());
  // a 401 starts a refresh for every secret, so it is not kept
  expect(await set([429, 400, 401, 400])).toMatchObject({ statuses: [400, 429] });
  expect(await set([401])).not.toHaveProperty("statuses");
  for (const statuses of [[200], ["400"], 400, [400.5], Array.from({ length: 9 }, (_, i) => 500 + i)])
    await expect(set(statuses)).rejects.toThrow("refresh.statuses is a list of at most 8 statuses");
});

type Call = { url: string; authorization: string | null };

/** A vault with one OAuth grant pinned to `API`, whose refresh names `statuses`. The pinned host
 *  answers with `answer`, or with what one `use` gives for its own calls, and `sent` has each
 *  request that it got. */
async function vault(statuses: unknown, answer: (call: Call) => Response) {
  const sent: Call[] = [];
  let answers = answer;
  vi.stubGlobal("fetch", async (request: Request) => {
    const call = { url: request.url, authorization: request.headers.get("authorization") };
    sent.push(call);
    return answers(call);
  });
  const env = {
    ITERATE: JSON.stringify({
      mindId: "a".repeat(64),
      controlPlaneHostname: "iterate.example.com",
      zones: ["example.com"],
      ownerEmails: ["owner@example.net"],
      topology: "full-cloudflare",
    }),
    ITERATE__AT_REST_KEY: "at-rest-key-for-tests-only",
    ITERATE__CLOUDFLARE_REALTIME: JSON.stringify({
      sfu: { refusal: "Authentication error" },
      turn: { refusal: "Authentication error" },
    }),
    // the vault's lists of paths: nothing here reads them
    APPROVALS: { getByName: () => ({ add: async () => {}, remove: async () => {} }) },
  };
  // the cast: the object reads only the bindings above
  const state = fakeState(PATH);
  const secret = new SecretDurableObject(state as never, env as never);
  await secret.secret(PATH, "set", {
    material: { accessToken: "old-access", refreshToken: "refresh-aaaa", clientId: "client-aaaa" },
    urls: [API],
    refresh: { kind: "oauth-refresh-token", tokenEndpoint: TOKEN_URL, statuses },
  });
  const use = async (host?: (call: Call) => Response) => {
    answers = host ? (call) => (call.url === TOKEN_URL ? answer(call) : host(call)) : answer;
    return secret.fetch(
      new Request(`${API}/models`, {
        headers: {
          authorization: `Bearer getSecret("${PATH}", { field: "accessToken" })`,
          [SECRET_USE_HEADER]: PATH,
        },
      }),
    );
  };
  /** The refresh of the cell that the object stores now. */
  const stored = () => (state.storage.kv.get("current") as { cell: { refresh: object } }).cell.refresh;
  return { stored, sent, use };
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
        put: (key: string, value: unknown) => void store.set(key, structuredClone(value)),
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
