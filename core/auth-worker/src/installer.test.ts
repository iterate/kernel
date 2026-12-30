// installer.test.ts — THE OPERATOR'S WAY IN (./installer.ts): whoever holds the mind's Cloudflare
// account writes a row to `installer_grants` through D1's API (`iterate installer`), and the token
// whose hash it holds acts in the mind as a member with no address, with nobody's sign-in. On a dev
// mind this is how the dev account's operator enters, as on any other mind.
import { mindApiUrlOf, mindMcpUrlOf } from "iterate/mind-api";
import { expect, test } from "vitest";
import { authConfigOf } from "./config.ts";
import { sha256Hex } from "./gadget/protocol.ts";
import { authResponse } from "./http.ts";
import { endInstallers, INSTALLER_END_PATH, liveInstallers } from "./installer.ts";
import { sqliteStack } from "./test-support/index.ts";
import { whoIs } from "./who-is.ts";

const MIND = "iterate.example.com";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

test("a token whose row the account's holder wrote acts as the installer on the API and MCP, as a member", async () => {
  const { env, token } = await grantedMind({ devMind: true });
  for (const resource of [mindApiUrlOf(MIND), mindMcpUrlOf(MIND)])
    expect(await whoIs(env, token, resource)).toMatchObject({
      principal: { actor: "iterate-installer" },
      member: true,
    });
  expect(await whoIs(env, token, "https://elsewhere.example.org/api")).toBeNull();
  expect(await whoIs(env, `${token}x`, mindApiUrlOf(MIND))).toBeNull();
});

test("the token acts for two hours at most, whatever its row says", async () => {
  const { env, token } = await grantedMind({}, { madeAt: Date.now() - 3 * 3600_000, minutes: 240 });
  expect(await whoIs(env, token, mindApiUrlOf(MIND))).toBeNull();
});

test("its holder ends it with POST /installer/end, and then it acts no more", async () => {
  const { env, token } = await grantedMind({ devMind: true });
  const ended = await authResponse(
    new Request(`https://${MIND}${INSTALLER_END_PATH}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
    env,
    ctx,
  );
  expect(await ended.json()).toEqual({ ended: true });
  expect(await whoIs(env, token, mindApiUrlOf(MIND))).toBeNull();
});

test("a bootstrap grant from auth config inserts once on first use, stays visible, and never resurrects after end", async () => {
  const token = `iterate-installer.${"b".repeat(43)}`;
  const hash = await sha256Hex(token);
  const madeAt = Date.now();
  const installer = { hash, madeAt, expiresAt: madeAt + 30 * 60_000, run: "abcdef012345" };
  const { env, envOf } = sqliteStack({ installer });

  let inserts = 0;
  const origPrepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = ((sql: string) => {
    if (/^\s*insert\b/i.test(sql)) inserts++;
    return origPrepare(sql);
  }) as typeof env.DB.prepare;

  // First use inserts once via INSERT OR IGNORE; subsequent RPCs do not insert.
  expect(await whoIs(env, token, mindApiUrlOf(MIND))).toMatchObject({
    principal: { actor: "iterate-installer" },
    grant: `installer:${hash.slice(0, 16)}`,
    member: true,
  });
  expect(inserts).toBe(1);
  expect(await whoIs(env, token, mindMcpUrlOf(MIND))).toMatchObject({
    principal: { actor: "iterate-installer" },
    member: true,
  });
  expect(await whoIs(env, "not-an-installer-token", mindApiUrlOf(MIND))).toBeNull();
  expect(inserts).toBe(1);

  // Visible via liveInstallers with normal shape.
  expect(await liveInstallers(env)).toEqual([
    { id: hash.slice(0, 16), madeBy: "installer-bootstrap:abcdef012345", endsAt: madeAt + 30 * 60_000 },
  ]);
  expect(inserts).toBe(1);

  // Ending revokes it permanently; even a fresh DB wrapper (cold start) never resurrects it.
  expect(await endInstallers(env, "owner@example.net", hash.slice(0, 16))).toBe(1);
  expect(await whoIs(env, token, mindApiUrlOf(MIND))).toBeNull();
  expect(await liveInstallers(env)).toEqual([]);

  const coldEnv = { ...envOf(), DB: { ...env.DB, prepare: origPrepare } } as typeof env;
  expect(await whoIs(coldEnv, token, mindApiUrlOf(MIND))).toBeNull();
  expect(await liveInstallers(coldEnv)).toEqual([]);
});

test("a bootstrap grant is capped at 2h, rejected when expired, and config rejects bare secrets", async () => {
  const token = `iterate-installer.${"c".repeat(43)}`;
  const hash = await sha256Hex(token);

  const old = Date.now() - 3 * 3600_000;
  const expired = sqliteStack({
    installer: { hash, madeAt: old, expiresAt: old + 2 * 3600_000, run: "112233445566" },
  });
  expect(await whoIs(expired.env, token, mindApiUrlOf(MIND))).toBeNull();
  expect(await liveInstallers(expired.env)).toEqual([]);

  const now = Date.now();
  const capped = sqliteStack({
    installer: { hash, madeAt: now, expiresAt: now + 4 * 3600_000, run: "112233445566" },
  });
  expect(() => authConfigOf(capped.env)).toThrow();

  // Auth config rejects bare secrets or extra fields.
  const bad = sqliteStack({
    installer: { hash: token, madeAt: now, expiresAt: now + 60_000, run: "112233445566" },
  });
  expect(() => authConfigOf(bad.env)).toThrow();
});

/** A mind with one installer's row, as `iterate installer` writes it through D1's API. */
async function grantedMind(
  config: { devMind?: true },
  { madeAt = Date.now(), minutes = 30 } = {},
) {
  const { env } = sqliteStack(config);
  const token = `iterate-installer.${"a".repeat(43)}`;
  await env.DB.prepare(
    `insert into installer_grants (hash, made_by, made_at, expires_at) values (?1, ?2, ?3, ?4)`,
  )
    .bind(await sha256Hex(token), "installer-command", madeAt, madeAt + minutes * 60_000)
    .run();
  return { env, token };
}
