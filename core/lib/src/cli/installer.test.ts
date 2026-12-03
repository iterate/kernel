import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import {
  INSTALLER_TOKEN_PREFIX,
  installerEndStatement,
  installerGrantStatement,
  newInstallerToken,
} from "./installer.ts";

test("a token has the auth Worker's prefix and 32 random bytes, and the database gets its SHA-256 in hex", () => {
  const { token, hash } = newInstallerToken();
  expect(token.startsWith(INSTALLER_TOKEN_PREFIX)).toBe(true);
  expect(
    Buffer.from(token.slice(INSTALLER_TOKEN_PREFIX.length), "base64url"),
  ).toHaveLength(32);
  expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
  expect(
    readFileSync(
      new URL("../../../auth-worker/src/installer.ts", import.meta.url),
      "utf8",
    ),
  ).toContain(
    `export const INSTALLER_TOKEN_PREFIX = "${INSTALLER_TOKEN_PREFIX}";`,
  );
});

test("the statements write a row as the auth Worker reads it, for at most two hours, and end every live one", () => {
  const db = new DatabaseSync(":memory:");
  const migrations = new URL(
    "../../../auth-worker/migrations/",
    import.meta.url,
  ).pathname;
  for (const name of readdirSync(migrations).sort())
    db.exec(readFileSync(`${migrations}${name}`, "utf8"));
  const at = 1_800_000_000_000;
  const run = ({ sql, params }: { sql: string; params: (string | number)[] }) =>
    db.prepare(sql).run(...params);
  run(installerGrantStatement({ hash: "h1", at, minutes: 30, by: "run 1" }));
  run(installerGrantStatement({ hash: "h2", at, minutes: 100_000 }));
  expect(
    db.prepare("select * from installer_grants order by hash").all(),
  ).toEqual([
    {
      hash: "h1",
      made_by: "installer-command: run 1",
      made_at: at,
      expires_at: at + 30 * 60_000,
      ended_at: null,
      ended_by: null,
    },
    {
      hash: "h2",
      made_by: "installer-command",
      made_at: at,
      expires_at: at + 120 * 60_000,
      ended_at: null,
      ended_by: null,
    },
  ]);
  run(installerEndStatement(at + 5));
  expect(
    db.prepare("select ended_at, ended_by from installer_grants").all(),
  ).toEqual([
    { ended_at: at + 5, ended_by: "installer-command" },
    { ended_at: at + 5, ended_by: "installer-command" },
  ]);
});
