import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { fetchBirthTree } from "./birth-seed.ts";

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeBareRepo(
  baseDir: string,
  name: string,
  files: Record<string, string | Uint8Array>,
  branch = "main",
): { url: string; commit: string } {
  const work = join(baseDir, `work-${name}`);
  const bare = join(baseDir, name);
  mkdirSync(work, { recursive: true });
  git(work, ["init", "--quiet", "-b", branch]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(work, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(work, ["add", "."]);
  git(work, ["commit", "--quiet", "-m", "initial"]);
  const commit = git(work, ["rev-parse", "HEAD"]);
  git(baseDir, ["clone", "--quiet", "--bare", work, bare]);
  git(bare, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
  rmSync(work, { recursive: true, force: true });
  return { url: pathToFileURL(bare).href, commit };
}

void test("fetchBirthTree reads entry and sibling @repos/* imports via ordinary git with real SHAs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iterate-birth-seed-test-"));
  try {
    const binary = Uint8Array.from([0x00, 0x01, 0x02, 0xff]);
    const configRepo = makeBareRepo(dir, "config-template", {
      "package.json": JSON.stringify({
        dependencies: {
          "@repos/stdlib": "../stdlib",
          "@repos/ui": "../ui",
          zod: "^4.0.0",
        },
      }),
      "worker.ts": 'import { helper } from "@repos/stdlib/helper.ts"; export default () => helper();',
      "asset.bin": binary,
    });
    const stdlibRepo = makeBareRepo(dir, "stdlib", {
      "package.json": JSON.stringify({ dependencies: { valibot: "^1.0.0" } }),
      "helper.ts": "export const helper = () => ({ fetch() {}, processEvent() {} });",
      "helper.test.ts": "export const skipped = true;",
      "app/package.json": JSON.stringify({ iterate: { importable: false } }),
      "app/private.ts": "export const excluded = true;",
    });

    const { commits, files } = await fetchBirthTree({
      repos: [{ path: "/repos/config", origin: configRepo.url }],
      entry: { repo: "/repos/config", module: "worker.ts" },
    });

    assert.deepEqual(commits, {
      "/repos/config": configRepo.commit,
      "/repos/stdlib": stdlibRepo.commit,
    });
    assert.equal(typeof files["config/worker.ts"], "string");
    assert.equal(typeof files["stdlib/helper.ts"], "string");
    assert.deepEqual(files["config/asset.bin"], { base64: Buffer.from(binary).toString("base64") });
    // Test files and non-importable subpackages are excluded by mergedTree
    assert.equal("stdlib/helper.test.ts" in files, false);
    assert.equal("stdlib/app/private.ts" in files, false);
    // Unimported /repos/ui was not fetched
    assert.equal("/repos/ui" in commits, false);
    const mergedPkg = JSON.parse(String(files["package.json"]));
    assert.equal(mergedPkg.main, "config/worker.ts");
    assert.deepEqual(mergedPkg.dependencies, { valibot: "^1.0.0", zod: "^4.0.0" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("fetchBirthTree honors explicit branch and commit SHA refs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iterate-birth-seed-ref-"));
  try {
    const branchRepo = makeBareRepo(
      dir,
      "config-branch",
      {
        "package.json": JSON.stringify({}),
        "worker.ts": "export default () => ({ fetch() {}, processEvent() {} });",
      },
      "custom",
    );
    const byBranch = await fetchBirthTree({
      repos: [{ path: "/repos/config", origin: branchRepo.url, ref: "refs/heads/custom" }],
      entry: { repo: "/repos/config", module: "worker.ts" },
    });
    assert.equal(byBranch.commits["/repos/config"], branchRepo.commit);

    const bySha = await fetchBirthTree({
      repos: [{ path: "/repos/config", origin: branchRepo.url, ref: branchRepo.commit }],
      entry: { repo: "/repos/config", module: "worker.ts" },
    });
    assert.equal(bySha.commits["/repos/config"], branchRepo.commit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
