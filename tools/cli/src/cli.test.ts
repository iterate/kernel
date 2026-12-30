import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { type Cloudflare, cloudflareToken } from "../../../core/alchemy/src/cf.ts";
import {
  INSTALLER_COMMAND,
  INSTALLER_TOKEN_PREFIX,
  installerEndStatement,
  installerGrantStatement,
  newInstallerToken,
} from "./installer.ts";
import { newTicket, recoveryStatements, zoneForRecovery } from "./recover.ts";

test("the CLI keeps positional arguments when converting schemas and omits removed deploy/cloudflare commands", () => {
  const bin = fileURLToPath(new URL("../bin/iterate.js", import.meta.url));
  const login = execFileSync(process.execPath, [bin, "login", "--help"], { encoding: "utf8" });
  expect(login).toContain("<address>");
  const help = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  expect(help).not.toMatch(/^\s+deploy\b/m);
  expect(help).not.toMatch(/^\s+cloudflare\b/m);
  expect(help).toContain("recover");
  expect(help).toContain("installer");
  expect(help).toContain("identity");
  expect(help).toContain("daemon");
});

test("cloudflareToken prefers CLOUDFLARE_API_TOKEN", async () => {
  const before = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = "cf-test-token";
  try {
    expect(await cloudflareToken()).toBe("cf-test-token");
  } finally {
    if (before === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = before;
  }
});

test("zoneForRecovery enforces single domain/account match", async () => {
  const cf =
    (result: unknown): Cloudflare =>
    async (_method, path) => ({
      status: 200,
      result,
      total: Array.isArray(result) ? result.length : 0,
      error: path,
    });

  await expect(zoneForRecovery(cf([]), "example.com")).rejects.toThrow("0 domains named example.com");
  await expect(zoneForRecovery(cf([]), "example.com", "acc-1")).rejects.toThrow("in account acc-1");
  await expect(
    zoneForRecovery(
      cf([
        { id: "z1", account: { id: "a1" } },
        { id: "z2", account: { id: "a2" } },
      ]),
      "example.com",
    ),
  ).rejects.toThrow("pass --account <id>");
  expect(
    await zoneForRecovery(cf([{ id: "z1", account: { id: "a1" } }]), "example.com", "a1"),
  ).toEqual({ id: "z1", account: { id: "a1" } });
});

test("recover and installer statements hash secrets and clamp bounds", () => {
  const { ticket, hash } = newTicket();
  expect(createHash("sha256").update(ticket).digest("hex")).toBe(hash);
  const stmts = recoveryStatements({ owner: "a@example.com", ticketHash: hash, at: 1_000 });
  expect(stmts).toHaveLength(2);
  expect(stmts[0]!.params).toEqual([1_000, "a@example.com"]);
  expect(stmts[1]!.params).toEqual([hash, "a@example.com", 1_000 + 24 * 3600_000]);

  const inst = newInstallerToken();
  expect(inst.token.startsWith(INSTALLER_TOKEN_PREFIX)).toBe(true);
  expect(createHash("sha256").update(inst.token).digest("hex")).toBe(inst.hash);
  const grant = installerGrantStatement({ hash: inst.hash, at: 5_000, minutes: 999, by: "ops" });
  expect(grant.params).toEqual([inst.hash, `${INSTALLER_COMMAND}: ops`, 5_000, 5_000 + 120 * 60_000]);
  expect(installerEndStatement(9_000).params).toEqual([9_000, INSTALLER_COMMAND]);
});
