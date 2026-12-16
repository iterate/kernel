import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("the CLI keeps positional arguments and negatable flags when converting schemas", () => {
  const bin = fileURLToPath(new URL("../bin/iterate.js", import.meta.url));
  const login = execFileSync(process.execPath, [bin, "login", "--help"], { encoding: "utf8" });
  expect(login).toContain("<address>");
  const deploy = execFileSync(process.execPath, [bin, "deploy", "--help"], { encoding: "utf8" });
  expect(deploy).toContain("--gadget-storage");
  expect(deploy).toContain("--no-setup");
  expect(deploy).toContain("--no-sign-in");
});
