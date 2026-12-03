import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import type { Env } from "./env.ts";
import {
  endInstallers,
  INSTALLER_END_PATH,
  installerEndResponse,
  installerIdentity,
  liveInstallers,
} from "./installer.ts";
import { sqliteStack } from "./test-support.ts";
import { whoIs } from "./who-is.ts";

const MIND = "iterate.example.com";
const API = `https://${MIND}/api`;
const TOKEN = `iterate-installer.${"a".repeat(43)}`;
const hashOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** A stack with one row, written as the command writes it through D1's API. */
function stack(
  row: { token?: string; madeAt?: number; expiresAt?: number } = {},
) {
  const made = sqliteStack();
  const env = made.env as unknown as Env;
  const at = row.madeAt ?? Date.now();
  made.db
    .prepare(
      `insert into installer_grants (hash, made_by, made_at, expires_at) values (?, ?, ?, ?)`,
    )
    .run(
      hashOf(row.token ?? TOKEN),
      "installer-command: run 1",
      at,
      row.expiresAt ?? at + 30 * 60_000,
    );
  return { env, db: made.db };
}

test("the token of a live row is a member with no address, at the API and the MCP server alone", async () => {
  const { env } = stack();
  const identity = {
    principal: { actor: "iterate-installer" },
    grant: `installer:${hashOf(TOKEN).slice(0, 16)}`,
    expiresAt: expect.any(Number),
    member: true,
  };
  expect(await installerIdentity(env, TOKEN, API)).toEqual(identity);
  expect(await whoIs(env, TOKEN, API)).toEqual(identity);
  expect(await installerIdentity(env, TOKEN, `https://${MIND}/mcp`)).toEqual(
    identity,
  );
  // never a hostname of the mind, the right to hand in a mind, or anything outside
  expect(
    await installerIdentity(env, TOKEN, "https://git.example.com"),
  ).toBeNull();
  expect(
    await installerIdentity(env, TOKEN, `${API}/provide-connect`),
  ).toBeNull();
  expect(await installerIdentity(env, TOKEN, "https://example.org")).toBeNull();
  // another token, and the hash itself, are nobody
  expect(
    await installerIdentity(env, `iterate-installer.${"b".repeat(43)}`, API),
  ).toBeNull();
  expect(await installerIdentity(env, hashOf(TOKEN), API)).toBeNull();
});

test("a row counts until its end, and never for more than two hours after it was made", async () => {
  const past = stack({ expiresAt: Date.now() - 1 });
  expect(await installerIdentity(past.env, TOKEN, API)).toBeNull();
  const at = Date.now();
  const long = stack({ madeAt: at, expiresAt: at + 30 * 24 * 3600_000 });
  const identity = await installerIdentity(long.env, TOKEN, API);
  expect(identity!.expiresAt).toBe(Math.floor((at + 2 * 3600_000) / 1000));
  const old = stack({ madeAt: at - 3 * 3600_000, expiresAt: at + 3600_000 });
  expect(await installerIdentity(old.env, TOKEN, API)).toBeNull();
  expect(await liveInstallers(old.env)).toEqual([]);
});

test("the holder ends its own with the token, a member ends one by its id, and an ended token is nobody", async () => {
  const { env, db } = stack();
  expect(await liveInstallers(env)).toEqual([
    {
      id: hashOf(TOKEN).slice(0, 16),
      madeBy: "installer-command: run 1",
      endsAt: expect.any(Number),
    },
  ]);
  const ask = (token: string) =>
    installerEndResponse(
      env,
      new Request(`https://${MIND}${INSTALLER_END_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }),
    );
  expect((await ask("iterate-installer.nobody")).status).toBe(401);
  expect(await installerIdentity(env, TOKEN, API)).not.toBeNull();
  expect(await (await ask(TOKEN)).json()).toEqual({ ended: true });
  expect(await installerIdentity(env, TOKEN, API)).toBeNull();
  expect((await ask(TOKEN)).status).toBe(401);
  expect(db.prepare("select ended_by from installer_grants").all()).toEqual([
    { ended_by: "iterate-installer" },
  ]);

  const second = stack();
  expect(
    await endInstallers(second.env, "owner@example.com", "0000000000000000"),
  ).toBe(0);
  expect(
    await endInstallers(
      second.env,
      "owner@example.com",
      hashOf(TOKEN).slice(0, 16),
    ),
  ).toBe(1);
  expect(await installerIdentity(second.env, TOKEN, API)).toBeNull();
});
