import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { z } from "zod";
import { packageVersionOf, profileFlagIn } from "./cli.ts";

test("--config before the command picks a profile; after the command it is the command's own flag", () => {
  expect(profileFlagIn(["--config", "lab", "whoami"])).toEqual({
    profile: "lab",
    rest: ["whoami"],
  });

  const birth = ["deploy", "--config", "https://git.mindlew.com/repos/config-template"];
  expect(profileFlagIn(birth)).toEqual({ profile: undefined, rest: birth });

  expect(() => profileFlagIn(["--config"])).toThrow("--config requires a value");
});

test("iterate --version and -v print the package version and exit 0", () => {
  const pkg = z
    .object({ version: z.string().min(1) })
    .parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")));
  expect(packageVersionOf()).toBe(pkg.version);

  const bin = fileURLToPath(new URL("../../bin/iterate.js", import.meta.url));
  for (const flag of ["--version", "-v", "-V"]) {
    const result = spawnSync(process.execPath, [bin, flag], { encoding: "utf8" });
    expect({ flag, status: result.status, stdout: result.stdout.trim() }).toEqual({
      flag,
      status: 0,
      stdout: pkg.version,
    });
  }
});
