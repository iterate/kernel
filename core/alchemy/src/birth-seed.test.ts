import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
): { url: string; bare: string; commit: string } {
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
  return { url: pathToFileURL(bare).href, bare, commit };
}

function addCommit(
  baseDir: string,
  bare: string,
  name: string,
  branch: string,
  files: Record<string, string | Uint8Array>,
): string {
  const work = join(baseDir, `work-${name}-${branch}-${Math.random().toString(16).slice(2)}`);
  git(baseDir, ["clone", "--quiet", bare, work]);
  git(work, ["checkout", "--quiet", "-B", branch]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(work, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  git(work, ["add", "."]);
  git(work, ["commit", "--quiet", "-m", `commit on ${branch}`]);
  const commit = git(work, ["rev-parse", "HEAD"]);
  git(work, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
  rmSync(work, { recursive: true, force: true });
  return commit;
}

async function startGitHttpServer(
  reposDir: string,
  hooks?: {
    onInfoRefs?: (repo: string) => Promise<void> | void;
    onPackSent?: (repo: string) => void;
  },
): Promise<{ baseUrl: string; fetches: Map<string, number>; close: () => Promise<void> }> {
  const fetches = new Map<string, number>();
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://127.0.0.1");
    const match = /^\/([^/]+)\/(info\/refs|git-upload-pack)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const [, repo, endpoint] = match;
    const bare = join(reposDir, repo!);
    if (req.method === "GET" && endpoint === "info/refs" && url.searchParams.get("service") === "git-upload-pack") {
      fetches.set(repo!, (fetches.get(repo!) ?? 0) + 1);
      try {
        await hooks?.onInfoRefs?.(repo!);
      } catch (err) {
        res.writeHead(500).end(String(err));
        return;
      }
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
      res.write("001e# service=git-upload-pack\n0000");
      spawn("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", bare]).stdout.pipe(res);
      return;
    }
    if (req.method === "POST" && endpoint === "git-upload-pack") {
      res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
      const child = spawn("git", ["upload-pack", "--stateless-rpc", bare]);
      let sentPack = false;
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.includes("PACK")) sentPack = true;
      });
      req.pipe(child.stdin);
      child.stdout.pipe(res);
      res.on("finish", () => {
        if (sentPack) hooks?.onPackSent?.(repo!);
      });
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    fetches,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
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

void test("fetchBirthTree reads sibling repos in parallel and pins deterministic SHAs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iterate-birth-seed-parallel-"));
  const arrived = new Set<string>();
  const completionOrder: string[] = [];
  let releaseBoth!: () => void;
  let releaseBetaDone!: () => void;
  const bothArrived = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for parallel sibling fetches")), 5000);
    timer.unref();
    releaseBoth = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  const betaDone = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for beta pack")), 5000);
    timer.unref();
    releaseBetaDone = () => {
      clearTimeout(timer);
      resolve();
    };
  });
  const server = await startGitHttpServer(dir, {
    onInfoRefs: async repo => {
      if (repo !== "alpha" && repo !== "beta") return;
      arrived.add(repo);
      if (arrived.size === 2) releaseBoth();
      await bothArrived;
      // Hold alpha until beta finishes sending its pack; commits/files must still be deterministic.
      if (repo === "alpha") await betaDone;
    },
    onPackSent: repo => {
      if (repo === "beta") releaseBetaDone();
      if (repo === "alpha" || repo === "beta") completionOrder.push(repo);
    },
  });
  try {
    const configRepo = makeBareRepo(dir, "config", {
      "package.json": JSON.stringify({
        dependencies: { "@repos/alpha": "../alpha", "@repos/beta": "../beta" },
      }),
      "worker.ts": [
        'import { a } from "@repos/alpha/a.ts";',
        'import { b } from "@repos/beta/b.ts";',
        "export default () => [a, b];",
      ].join("\n"),
    });
    const alphaRepo = makeBareRepo(dir, "alpha", {
      "package.json": JSON.stringify({ dependencies: { zod: "^4.0.0" } }),
      "a.ts": 'export const a = "v1";',
    });
    // Advance alpha/main to a newer commit while pinning /repos/alpha to v1's SHA.
    addCommit(dir, alphaRepo.bare, "alpha", "main", { "a.ts": 'export const a = "v2";' });
    const betaRepo = makeBareRepo(dir, "beta", {
      "package.json": JSON.stringify({ dependencies: { valibot: "^1.0.0" } }),
      "b.ts": 'export const b = "beta";',
    });

    const { commits, files } = await fetchBirthTree({
      repos: [
        { path: "/repos/config", origin: `${server.baseUrl}/config` },
        { path: "/repos/alpha", origin: `${server.baseUrl}/alpha`, ref: alphaRepo.commit },
      ],
      entry: { repo: "/repos/config", module: "worker.ts" },
    });

    assert.deepEqual([...arrived].sort(), ["alpha", "beta"]);
    assert.deepEqual(completionOrder, ["beta", "alpha"]);
    assert.deepEqual(Object.keys(commits), ["/repos/config", "/repos/alpha", "/repos/beta"]);
    assert.deepEqual(commits, {
      "/repos/config": configRepo.commit,
      "/repos/alpha": alphaRepo.commit,
      "/repos/beta": betaRepo.commit,
    });
    assert.equal(files["alpha/a.ts"], 'export const a = "v1";');
    assert.equal(files["beta/b.ts"], 'export const b = "beta";');
    assert.equal(server.fetches.get("config"), 1);
    assert.equal(server.fetches.get("alpha"), 1);
    assert.equal(server.fetches.get("beta"), 1);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("fetchBirthTree avoids duplicate fetches for identical origin and ref", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iterate-birth-seed-dedup-"));
  const server = await startGitHttpServer(dir);
  try {
    const configRepo = makeBareRepo(dir, "config", {
      "package.json": JSON.stringify({
        dependencies: {
          "@repos/first": "../shared",
          "@repos/second": "../shared",
          "@repos/third": "../shared",
          "@repos/v2": "../shared",
        },
      }),
      "worker.ts": [
        'import { x } from "@repos/first/mod.ts";',
        'import { y } from "@repos/second/leaf.ts";',
        'import { v2 } from "@repos/v2/leaf.ts";',
        "export default () => [x, y, v2];",
      ].join("\n"),
    });
    const sharedRepo = makeBareRepo(dir, "shared", {
      "package.json": JSON.stringify({}),
      "mod.ts": 'import { y } from "@repos/third/leaf.ts"; export const x = y;',
      "leaf.ts": 'export const y = "main"; export const v2 = "main";',
    });
    const v2Commit = addCommit(dir, sharedRepo.bare, "shared", "v2", {
      "leaf.ts": 'export const y = "v2"; export const v2 = "v2";',
    });

    const { commits, files } = await fetchBirthTree({
      repos: [
        { path: "/repos/config", origin: `${server.baseUrl}/config` },
        // Explicit default ref + trailing slash should share the exact same fetch as ../shared
        { path: "/repos/second", origin: `${server.baseUrl}/shared/`, ref: "refs/heads/main" },
        // Different ref on the same origin must fetch its own commit
        { path: "/repos/v2", origin: `${server.baseUrl}/shared`, ref: "refs/heads/v2" },
      ],
      entry: { repo: "/repos/config", module: "worker.ts" },
    });

    assert.deepEqual(commits, {
      "/repos/config": configRepo.commit,
      "/repos/first": sharedRepo.commit,
      "/repos/second": sharedRepo.commit,
      "/repos/v2": v2Commit,
      "/repos/third": sharedRepo.commit,
    });
    assert.equal(files["first/leaf.ts"], 'export const y = "main"; export const v2 = "main";');
    assert.equal(files["second/leaf.ts"], 'export const y = "main"; export const v2 = "main";');
    assert.equal(files["third/leaf.ts"], 'export const y = "main"; export const v2 = "main";');
    assert.equal(files["v2/leaf.ts"], 'export const y = "v2"; export const v2 = "v2";');
    // 1 fetch for shared@refs/heads/main (reused by first, second, third across rounds) + 1 for shared@refs/heads/v2
    assert.equal(server.fetches.get("config"), 1);
    assert.equal(server.fetches.get("shared"), 2);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
