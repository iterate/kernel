import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the CLI keeps positional arguments when converting schemas and omits removed deploy command", () => {
  const bin = fileURLToPath(new URL("../bin/iterate.js", import.meta.url));
  const login = execFileSync(process.execPath, [bin, "login", "--help"], { encoding: "utf8" });
  expect(login).toContain("<address>");
  const help = execFileSync(process.execPath, [bin, "--help"], { encoding: "utf8" });
  expect(help).not.toMatch(/^\s+deploy\b/m);
  expect(help).toContain("recover");
  expect(help).toContain("installer");
  expect(help).toContain("identity");
  expect(help).toContain("daemon");
});
