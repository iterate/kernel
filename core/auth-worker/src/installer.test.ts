// installer.test.ts — THE OPERATOR'S WAY IN (./installer.ts): whoever holds the mind's Cloudflare
// account writes a row to `installer_grants` through D1's API (`iterate installer`), and the token
// whose hash it holds acts in the mind as a member with no address, with nobody's sign-in. On a dev
// mind this is how the dev account's operator enters, as on any other mind.
import { mindApiUrlOf, mindMcpUrlOf } from "iterate/mind-api";
import { expect, test } from "vitest";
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
  expect(await liveInstallers(env)).toHaveLength(1);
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
  expect(await liveInstallers(env)).toEqual([]);
});

test("a member can list and revoke a manual installer grant", async () => {
  const { env, token } = await grantedMind({});
  const [live] = await liveInstallers(env);
  expect(live).toMatchObject({ madeBy: "installer-command" });
  expect(await endInstallers(env, "owner@example.net", live!.id)).toBe(1);
  expect(await whoIs(env, token, mindApiUrlOf(MIND))).toBeNull();
  expect(await liveInstallers(env)).toEqual([]);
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
