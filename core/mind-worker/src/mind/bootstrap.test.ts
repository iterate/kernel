import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";
import { BOOTSTRAP_COMMIT_PREFIX, filesDigest, isPlatformOrOwner } from "./durable-object.ts";

const mindWorkerSrc = dirname(fileURLToPath(new URL("../worker.ts", import.meta.url).href));
const stdlibDir = resolve(mindWorkerSrc, "../../../../stdlib");
const hasStdlib = existsSync(join(stdlibDir, "repo-facet.ts"));

const STDLIB_REPO_FILES = [
  "install-rule.ts",
  "app-stream.ts",
  "app-source.ts",
  "repo-facet.ts",
  "repo/contract.ts",
  "repo/git-wire.ts",
  "repo/facet.ts",
  "repo/collection.ts",
  "repo/install.ts",
] as const;

const SIGNING_KEY = "bootstrap-test-signing-key";
const ITERATE_CONFIG = JSON.stringify({
  mindId: "a".repeat(64),
  controlPlaneHostname: "iterate.mind.example",
  zones: ["mind.example"],
  ownerEmails: ["owner@example.com"],
  ownerEmailPatterns: ["*@owners.example"],
  topology: "full-cloudflare",
  repos: [{ path: "/repos/config", origin: null }],
  entry: { repo: "/repos/config", module: "worker.ts" },
  kernel: { commit: "b".repeat(40), dirty: false },
});

const makeHarness = (gitWirePath?: string) => `
import "./itx-host.ts";
import { env, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { contextAt } from "core-itx";
import { authorizeBootstrapTree } from "./mind/durable-object.ts";
${gitWirePath ? `import { buildPack, encodeCommit, hashObject, parseCommit, parsePack, parseTree, treeObjectsOf, ZERO_OID } from ${JSON.stringify(gitWirePath)};` : ""}
export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";
export { LoadedWorkerTail } from "./context/loaded-tail.ts";
export { MindFacet } from "./mind/durable-object.ts";
export { ModuleResolution } from "./mind/resolution.ts";

const gitRepos = new Map();
const remoteRepos = new Map();
const enc = new TextEncoder();
const dec = new TextDecoder();
const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
};
const pktLine = (s) => {
  const b = enc.encode(s);
  return concat([enc.encode((b.length + 4).toString(16).padStart(4, "0")), b]);
};
const pktBytes = (b) => concat([enc.encode((b.length + 4).toString(16).padStart(4, "0")), b]);
const FLUSH = enc.encode("0000");

function parsePktLines(body) {
  const lines = [];
  let i = 0;
  while (i + 4 <= body.length) {
    const h = dec.decode(body.subarray(i, i + 4));
    i += 4;
    if (h === "0000") { lines.push(null); break; }
    if (h === "0001") continue;
    const len = parseInt(h, 16);
    lines.push(dec.decode(body.subarray(i, i + len - 4)).replace(/\\n$/, ""));
    i += len - 4;
  }
  return { lines, rest: body.subarray(i) };
}

${gitWirePath ? `
async function seedGitRepo(name, files, message = "seed", ref = "refs/heads/main", isRemote = false) {
  const store = isRemote ? remoteRepos : gitRepos;
  let repo = store.get(name);
  if (!repo) store.set(name, (repo = { refs: new Map(), objects: new Map() }));
  const parent = repo.refs.get(ref);
  const manifest = new Map();
  for (const [file, content] of Object.entries(files)) {
    const payload = enc.encode(content);
    const oid = await hashObject("blob", payload);
    repo.objects.set(oid, { oid, type: "blob", payload });
    manifest.set(file, { oid, mode: "100644" });
  }
  const { rootOid, trees } = await treeObjectsOf(manifest);
  for (const t of trees) repo.objects.set(t.oid, { oid: t.oid, type: "tree", payload: t.payload });
  const commitBytes = encodeCommit({
    tree: rootOid,
    parents: parent ? [parent] : [],
    author: { name: "test", email: "test@example.com", date: new Date() },
    committer: { name: "test", email: "test@example.com" },
    message,
  });
  const oid = await hashObject("commit", commitBytes);
  repo.objects.set(oid, { oid, type: "commit", payload: commitBytes });
  repo.refs.set(ref, oid);
  return oid;
}

async function handleGitRequest(request) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const service = parts.at(-1);
  const isRemote = url.hostname === "remote.test";
  const name = isRemote ? parts.slice(0, -1).join("/") : parts[0];
  const repo = (isRemote ? remoteRepos : gitRepos).get(name);
  if (!repo) return new Response("not found: " + name, { status: 404 });
  const body = new Uint8Array(await request.arrayBuffer());
  if (service === "git-upload-pack") {
    const { lines } = parsePktLines(body);
    const cmd = lines.find((l) => l && l.startsWith("command="));
    if (cmd === "command=ls-refs") {
      const prefixes = lines.filter((l) => l && l.startsWith("ref-prefix ")).map((l) => l.slice(11));
      const parts = [];
      for (const [ref, oid] of repo.refs) {
        if (prefixes.length === 0 || prefixes.some((p) => ref.startsWith(p)))
          parts.push(pktLine(oid + " " + ref + "\\n"));
      }
      parts.push(FLUSH);
      return new Response(concat(parts), { status: 200 });
    }
    if (cmd === "command=fetch") {
      const wants = lines.filter((l) => l && l.startsWith("want ")).map((l) => l.slice(5));
      const deepenLine = lines.find((l) => l && l.startsWith("deepen "));
      const deepen = deepenLine ? Number(deepenLine.slice(7)) : Infinity;
      const blobNone = lines.includes("filter blob:none");
      const seen = new Set();
      const collected = [];
      const add = (oid) => {
        if (seen.has(oid)) return;
        const obj = repo.objects.get(oid);
        if (!obj) return;
        seen.add(oid);
        collected.push({ type: obj.type, payload: obj.payload });
      };
      const walkTree = (treeOid) => {
        const obj = repo.objects.get(treeOid);
        if (!obj || obj.type !== "tree") return;
        add(treeOid);
        for (const e of parseTree(obj.payload)) {
          if (e.mode === "40000") walkTree(e.oid);
          else if (!blobNone) add(e.oid);
        }
      };
      for (const w of wants) {
        const obj = repo.objects.get(w);
        if (!obj) continue;
        if (obj.type !== "commit") { add(w); continue; }
        let cur = w;
        let depth = 0;
        while (cur && depth < deepen) {
          const cObj = repo.objects.get(cur);
          if (!cObj || cObj.type !== "commit") break;
          add(cur);
          const parsed = parseCommit(cObj.payload);
          walkTree(parsed.tree);
          cur = parsed.parents[0];
          depth++;
        }
      }
      const pack = await buildPack(collected);
      const parts = [pktLine("packfile\\n")];
      for (let off = 0; off < pack.length; off += 60000) {
        const slice = pack.subarray(off, off + 60000);
        const frame = new Uint8Array(1 + slice.length);
        frame[0] = 1;
        frame.set(slice, 1);
        parts.push(pktBytes(frame));
      }
      parts.push(FLUSH);
      return new Response(concat(parts), { status: 200 });
    }
    return new Response("bad upload-pack", { status: 400 });
  }
  if (service === "git-receive-pack") {
    const { lines, rest } = parsePktLines(body);
    const [head] = (lines[0] || "").split("\\0");
    const [oldOid, newOid, ref] = head.split(" ");
    const cur = repo.refs.get(ref) || ZERO_OID;
    if (cur !== oldOid) {
      return new Response(concat([pktLine("unpack ok\\n"), pktLine("ng " + ref + " stale\\n"), FLUSH]), { status: 200 });
    }
    const objects = await parsePack(rest);
    for (const o of objects) repo.objects.set(o.oid, o);
    repo.refs.set(ref, newOid);
    return new Response(concat([pktLine("unpack ok\\n"), pktLine("ok " + ref + "\\n"), FLUSH]), { status: 200 });
  }
  return new Response("unknown service", { status: 404 });
}
` : ""}

class ArtifactHandle extends RpcTarget {
  #name;
  constructor(name) { super(); this.#name = name; }
  async info() { return { remote: "https://artifacts.test/" + this.#name }; }
  async createToken(scope, ttlSeconds) {
    return {
      id: "tok-" + scope,
      plaintext: "plain-" + scope,
      scope,
      state: "active",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ttlSeconds * 1000).toISOString(),
    };
  }
  async listTokens() { return { tokens: [], total: 0 }; }
  async revokeToken() { return true; }
}

export class TestArtifacts extends WorkerEntrypoint {
  async create(name) {
    if (!gitRepos.has(name)) gitRepos.set(name, { refs: new Map(), objects: new Map() });
    return { token: "t" };
  }
  async get(name) {
    if (!gitRepos.has(name)) throw new Error("not found: " + name);
    return new ArtifactHandle(name);
  }
  async list() {
    return { repos: [...gitRepos.keys()].map((name) => ({ name })) };
  }
}

export class TestDoor extends WorkerEntrypoint {
  actRules() { return { rules: [] }; }
  async fetch(request) {
    ${gitWirePath ? `const host = new URL(request.url).hostname; if (host === "artifacts.test" || host === "remote.test") return await handleGitRequest(request);` : ""}
    return new Response("blocked egress", { status: 502 });
  }
}

const run = async (fn) => {
  try { return Response.json({ ok: true, value: await fn() }); }
  catch (e) { return Response.json({ ok: false, code: e?.code, error: String(e?.message ?? e) }); }
};

export default {
  async fetch(request) {
    const body = await request.json();
    const root = contextAt(body.path || "/");
    if (body.op === "invoke")
      return run(() => root.invoke(body.call, [], body.caller));
    if (body.op === "directWithProof")
      return run(async () => {
        const proof = await authorizeBootstrapTree(body.signFor ?? body.asked, env.ITERATE__SIGNING_KEY, body.now);
        return await root.invoke(
          ["itx", "builtins", "facets", ["get", "mind"], ["publishBootstrapTree", body.asked, proof]],
          [],
          { principal: null, platform: true },
        );
      });
    if (body.op === "fetchConfig")
      return run(async () => {
        const res = await root.invoke(["itx", "config", ["fetch", new Request("https://mind.example" + (body.urlPath || "/"))]], [], { principal: null, platform: true });
        return { status: res.status, text: await res.text() };
      });
    if (body.op === "clearWorkerMemos")
      return run(async () => {
        let deleted = 0;
        for (const prefix of ["produced-modules-2/", "resolved-modules-2/"]) {
          const { keys } = await env.MIND_KV.list({ prefix });
          for (const k of keys) { await env.MIND_KV.delete(k.name); deleted++; }
        }
        return { deleted };
      });
    ${gitWirePath ? `if (body.op === "seedRepo") return run(() => seedGitRepo(body.name, body.files, body.message, body.ref, body.remote));` : ""}
    ${gitWirePath ? `if (body.op === "pullWithCallerFetch") return run(async () => {
      const seen = [];
      const callerFetch = async (req) => {
        seen.push(req.url);
        return await handleGitRequest(req);
      };
      const result = await root.invoke(
        ["itx", "repos", ["get", body.repoPath], ["pull", body.options, callerFetch]],
        [],
        body.caller,
      );
      return { result, seen };
    });` : ""}
    return new Response("unknown op", { status: 400 });
  },
};
`;

async function boot(gitWirePath?: string, iterateConfig = ITERATE_CONFIG) {
  const built = await build({
    stdin: { contents: makeHarness(gitWirePath), resolveDir: mindWorkerSrc, loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm" as const, contents: built.outputFiles[0]!.text } },
          },
          env: {
            ITERATE: { type: "text", value: iterateConfig },
            ITERATE__SIGNING_KEY: { type: "text", value: SIGNING_KEY },
            DOOR: { type: "worker", worker: "mind", exportName: "TestDoor" },
            ARTIFACTS: { type: "worker", worker: "mind", exportName: "TestArtifacts" },
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            LOADER: { type: "worker-loader" },
            MIND_KV: { type: "kv", id: "mind-kv" },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
            LoadedWorkerTail: { type: "worker" },
            MindFacet: { type: "durable-object", storage: "sqlite" },
            ModuleResolution: { type: "worker" },
            TestArtifacts: { type: "worker" },
            TestDoor: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}

const treeOf = (label: string, commitOid: string) => ({
  commits: { "/repos/config": commitOid, "/repos/stdlib": "s".repeat(40) },
  entry: { repo: "/repos/config", module: "worker.ts" },
  files: {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "stdlib/version.ts": `export const VERSION = ${JSON.stringify(label)};`,
    "config/worker.ts": `import { VERSION } from "@repos/stdlib/version.ts";
export default () => ({
  async fetch() { return new Response(VERSION); },
  async processEvent() {},
});`,
  },
});

test("isPlatformOrOwner admits only platform and direct owner sessions", () => {
  const cfg = { ownerEmails: ["owner@example.com"], ownerEmailPatterns: ["*@owners.example"] };
  expect(isPlatformOrOwner({ principal: null, platform: true }, cfg)).toBe(true);
  expect(isPlatformOrOwner({ principal: { actor: "u1", email: "owner@example.com" } }, cfg)).toBe(true);
  expect(isPlatformOrOwner({ principal: { actor: "u2", email: "alice@owners.example" } }, cfg)).toBe(true);
  expect(isPlatformOrOwner({ principal: { actor: "u3", email: "bob@other.example" } }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: { actor: "u1", email: "owner@example.com" }, via: { appPage: "dash.mind.example" } }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: { actor: "u1", email: "owner@example.com" }, grant: "key:k1" }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: { actor: "u1", email: "owner@example.com" }, app: true }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: { actor: "u1", email: "owner@example.com" }, memberEndsAt: Date.now() + 60_000 }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: { actor: "u1", email: "owner@example.com" }, memberRequest: true }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: null, platform: true, app: true }, cfg)).toBe(false);
  expect(isPlatformOrOwner({ principal: null, platform: true, runsRow: true }, cfg)).toBe(false);
  expect(
    isPlatformOrOwner(
      { principal: null, platform: true, signer: { principal: { actor: "s1" }, key: "k1" } },
      cfg,
    ),
  ).toBe(false);
  expect(
    isPlatformOrOwner(
      {
        principal: { actor: "u1", email: "owner@example.com" },
        platform: true,
        signer: { principal: { actor: "s1" }, key: "k1" },
      },
      cfg,
    ),
  ).toBe(false);
  expect(isPlatformOrOwner({ principal: null }, cfg)).toBe(false);
});

test(
  "MindFacet.publishBootstrapTree gates to platform/owner, publishes without RepoFacet, survives KV memo expiry, and rolls over cleanly",
  { timeout: 60_000 },
  async () => {
    await using runtime = await boot();
    const ask = async <T = unknown>(body: object) =>
      (await (
        await runtime.dispatchFetch("http://mind.example/", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ).json()) as { ok: boolean; value?: T; code?: string; error?: string };

    const v1 = treeOf("v1", "1".repeat(40));
    const v2 = treeOf("v2", "2".repeat(40));

    // Direct facet calls without a valid platform-signed digest-bound proof are refused
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "builtins", "facets", ["get", "mind"], ["publishBootstrapTree", v1]],
        caller: { principal: null, app: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "builtins", "facets", ["get", "mind"], ["publishBootstrapTree", v1, "forged.sig"]],
        caller: { principal: null, platform: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await ask({ op: "directWithProof", asked: v1, signFor: v2 })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });
    expect(await ask({ op: "directWithProof", asked: v1, now: Date.now() - 120_000 })).toMatchObject({
      ok: false,
      code: "FORBIDDEN",
    });

    // Root itx.mind.publishBootstrapTree refuses non-owners, signers, app-pages, API keys, loaded code, and rows
    for (const caller of [
      { principal: { actor: "u2", email: "member@other.example" } },
      { principal: null, platform: true, signer: { principal: { actor: "ext" }, key: "k1" } },
      { principal: { actor: "u1", email: "owner@example.com" }, via: { appPage: "dash.mind.example" } },
      { principal: { actor: "u1", email: "owner@example.com" }, grant: "key:k1" },
      { principal: null, app: true, onBehalfOf: { principal: { actor: "u1", email: "owner@example.com" }, member: true } },
      { principal: null, runsRow: true },
    ])
      expect(
        await ask({
          op: "invoke",
          call: ["itx", "mind", ["publishBootstrapTree", v1]],
          caller,
        }),
      ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Broken worker is refused before changing state
    const broken = {
      ...v1,
      files: {
        "package.json": JSON.stringify({ main: "config/worker.ts" }),
        "config/worker.ts": "export default 42;",
      },
    };
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "mind", ["publishBootstrapTree", broken]],
        caller: { principal: { actor: "u1", email: "owner@example.com" } },
      }),
    ).toMatchObject({ ok: false });
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "builtins", "facets", ["get", "mind"], ["snapshot"]],
        caller: { principal: null, platform: true },
      }),
    ).toMatchObject({ ok: true, value: { state: { published: null } } });

    // Authenticated owner publishes v1 without RepoFacet; commits are marked synthetic bootstrap:<digest>
    const expectedV1Oid = `${BOOTSTRAP_COMMIT_PREFIX}${await filesDigest(v1.files)}`;
    const expectedV1Commits = {
      "/repos/config": expectedV1Oid,
      "/repos/stdlib": expectedV1Oid,
    };
    const first = await ask<{ generation: number; mainModule: string; commits: Record<string, string> }>({
      op: "invoke",
      call: ["itx", "mind", ["publishBootstrapTree", v1]],
      caller: { principal: { actor: "u1", email: "alice@owners.example" } },
    });
    expect(first).toMatchObject({
      ok: true,
      value: { mainModule: "config/worker.ts", commits: expectedV1Commits },
    });
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "builtins", "facets", ["get", "mind"], ["snapshot"]],
        caller: { principal: null, platform: true },
      }),
    ).toMatchObject({ ok: true, value: { state: { published: { commits: expectedV1Commits } } } });
    expect(await ask({ op: "fetchConfig" })).toEqual({ ok: true, value: { status: 200, text: "v1" } });

    // Real commit OIDs passed in asked.commits were NOT poisoned into KV
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "builtins", "facets", ["get", "mind"], ["tree", { commits: v1.commits, entry: v1.entry }]],
        caller: { principal: null, platform: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Clearing worker-loader 24h KV memos still lets MindFacet.tree serve v1 under its synthetic bootstrap commits
    await ask({ op: "clearWorkerMemos" });
    const reread = await ask<Record<string, unknown>>({
      op: "invoke",
      call: ["itx", "builtins", "facets", ["get", "mind"], ["tree", { commits: expectedV1Commits, entry: v1.entry }]],
      caller: { principal: null, platform: true },
    });
    expect(reread).toEqual({ ok: true, value: v1.files });

    // Platform recovery publish rolls over to v2 with a strictly higher generation
    const second = await ask<{ generation: number; commits: Record<string, string> }>({
      op: "invoke",
      call: ["itx", "mind", ["publishBootstrapTree", v2]],
      caller: { principal: null, platform: true },
    });
    expect(second.ok).toBe(true);
    expect(second.value!.generation).toBeGreaterThan(first.value!.generation);
    expect(await ask({ op: "fetchConfig" })).toEqual({ ok: true, value: { status: 200, text: "v2" } });
  },
);

test.skipIf(!hasStdlib)(
  "full commit->publish and external git-push->publish cycle through stdlib RepoFacet and RepoCollectionFacet",
  { timeout: 90_000 },
  async () => {
    await using runtime = await boot(join(stdlibDir, "repo/git-wire.ts"));
    const ask = async <T = unknown>(body: object) =>
      (await (
        await runtime.dispatchFetch("http://mind.example/", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ).json()) as { ok: boolean; value?: T; code?: string; error?: string };

    const stdlibFiles: Record<string, string> = {
      "version.ts": 'export const STDLIB_VERSION = "stdlib-v1";',
    };
    for (const rel of STDLIB_REPO_FILES)
      stdlibFiles[rel] = readFileSync(join(stdlibDir, rel), "utf8");

    const configWorker = (label: string) => `import { installRepos } from "@repos/stdlib/repo-facet.ts";
import { STDLIB_VERSION } from "@repos/stdlib/version.ts";
export default ({ getItx }) => ({
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/install") {
      using itx = getItx();
      await installRepos(itx);
      return new Response("installed");
    }
    return new Response(${JSON.stringify(label)} + ":" + STDLIB_VERSION);
  },
  async processEvent() {},
});`;

    const configFiles = { "worker.ts": configWorker("cfg-v1") };

    // 1. Day-0 pre-seed Artifacts repos and record mind/configured on /
    const stdlibV1 = (
      await ask<string>({ op: "seedRepo", name: "repos--stdlib", files: stdlibFiles, message: "stdlib v1" })
    ).value!;
    const configV1 = (
      await ask<string>({ op: "seedRepo", name: "repos--config", files: configFiles, message: "config v1" })
    ).value!;
    const configured = JSON.parse(ITERATE_CONFIG);
    const cfgAppend = await ask({
      op: "invoke",
      call: ["itx", ["append", { type: "events.iterate.com/mind/configured", payload: { ...configured, signingKey: "REDACTED" } }]],
      caller: { principal: null, platform: true },
    });
    expect(cfgAppend.ok, cfgAppend.error).toBe(true);

    // 2. Day-0 bootstrap via publishBootstrapTree
    const mergedFiles: Record<string, string> = {
      "package.json": JSON.stringify({ main: "config/worker.ts" }),
      "config/worker.ts": configFiles["worker.ts"],
      ...Object.fromEntries(Object.entries(stdlibFiles).map(([k, v]) => [`stdlib/${k}`, v])),
    };
    const bootRes = await ask<{ generation: number }>({
      op: "invoke",
      call: [
        "itx",
        "mind",
        [
          "publishBootstrapTree",
          {
            commits: { "/repos/config": configV1, "/repos/stdlib": stdlibV1 },
            entry: { repo: "/repos/config", module: "worker.ts" },
            files: mergedFiles,
          },
        ],
      ],
      caller: { principal: { actor: "u1", email: "owner@example.com" } },
    });
    expect(bootRes.ok, bootRes.error).toBe(true);
    expect(await ask({ op: "fetchConfig" })).toEqual({
      ok: true,
      value: { status: 200, text: "cfg-v1:stdlib-v1" },
    });

    // 3. Install stdlib repos facet (hydrates day-0 Artifacts repos & installs itx.repos rule)
    expect(await ask({ op: "fetchConfig", urlPath: "/install" })).toEqual({
      ok: true,
      value: { status: 200, text: "installed" },
    });
    const listed = await ask<{ path: string }[]>({
      op: "invoke",
      call: ["itx", "repos", ["list"]],
      caller: { principal: null, platform: true },
    });
    expect(listed.ok, listed.error).toBe(true);
    expect(listed.value!.map((r) => r.path).sort()).toEqual(["/repos/config", "/repos/stdlib"]);

    // 4. Commit v2 to /repos/config through stdlib RepoFacet -> triggers publication -> serves cfg-v2
    const commitRes = await ask<{ commitOid: string; changedPaths: string[] }>({
      op: "invoke",
      call: [
        "itx",
        "repos",
        ["get", "/repos/config"],
        ["commitFiles", { message: "config v2", changes: [{ path: "worker.ts", content: configWorker("cfg-v2") }] }],
      ],
      caller: { principal: null, platform: true },
    });
    expect(commitRes.ok, commitRes.error).toBe(true);
    expect(commitRes.value!.changedPaths).toEqual(["worker.ts"]);

    const waitForConfig = async (expected: string) => {
      const deadline = Date.now() + 8_000;
      let last: unknown;
      while (Date.now() < deadline) {
        last = await ask({ op: "fetchConfig" });
        if ((last as { value?: { text?: string } }).value?.text === expected) return;
        await new Promise((r) => setTimeout(r, 150));
      }
      const [events, mindSnap, tipCheck, filesCheck] = await Promise.all([
        ask({ op: "invoke", call: ["itx", ["readEvents", 0, 50]], caller: { principal: null, platform: true } }),
        ask({ op: "invoke", call: ["itx", "builtins", "facets", ["get", "mind"], ["snapshot"]], caller: { principal: null, platform: true } }),
        ask({ op: "invoke", call: ["itx", "repos", ["get", "/repos/config"], ["tip"]], caller: { principal: null, platform: true } }),
        ask({ op: "invoke", call: ["itx", "repos", ["get", "/repos/config"], ["files", { forImporter: false }]], caller: { principal: null, platform: true } }),
      ]);
      throw new Error(
        `expected ${expected}, got ${JSON.stringify(last)}\ntip=${JSON.stringify(tipCheck)}\nfiles=${JSON.stringify(filesCheck)}\nmindSnap=${JSON.stringify(mindSnap)}\nevents=${JSON.stringify(events)}`,
      );
    };
    await waitForConfig("cfg-v2:stdlib-v1");

    // 5. Cold-start survival: clear worker-loader KV memos; MindFacet.tree serves v2 from bootstrap-tree/*
    await ask({ op: "clearWorkerMemos" });
    expect(await ask({ op: "fetchConfig" })).toEqual({
      ok: true,
      value: { status: 200, text: "cfg-v2:stdlib-v1" },
    });

    // 6. External git push to /repos/stdlib (repo/pushed event) -> stdlib RepoFacet lands commit -> publishes v3
    const stdlibV2 = (
      await ask<string>({
        op: "seedRepo",
        name: "repos--stdlib",
        files: { ...stdlibFiles, "version.ts": 'export const STDLIB_VERSION = "stdlib-v2";' },
        message: "stdlib v2",
      })
    ).value!;
    const pushedRes = await ask({
      op: "invoke",
      path: "/repos/stdlib",
      call: [
        "itx",
        [
          "append",
          {
            type: "events.iterate.com/repo/pushed",
            payload: {
              ref: "refs/heads/main",
              before: stdlibV1,
              after: stdlibV2,
              commits: [],
              totalCommitsCount: 1,
              commitsTruncated: false,
            },
          },
        ],
      ],
      caller: { principal: null, platform: true },
    });
    expect(pushedRes.ok, pushedRes.error).toBe(true);
    await waitForConfig("cfg-v2:stdlib-v2");

    // 7. Create, writeFile, readFile, log, archive (delete), and restore a scratch repo through itx.repos
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "repos", ["create", "/repos/scratch"]],
        caller: { principal: null, platform: true },
      }),
    ).toEqual({ ok: true, value: { path: "/repos/scratch" } });
    expect(
      (
        await ask<{ commitOid: string }>({
          op: "invoke",
          call: ["itx", "repos", ["get", "/repos/scratch"], ["writeFile", "hello.txt", "hi"]],
          caller: { principal: null, platform: true },
        })
      ).ok,
    ).toBe(true);
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "repos", ["get", "/repos/scratch"], ["readFile", "hello.txt"]],
        caller: { principal: null, platform: true },
      }),
    ).toEqual({ ok: true, value: "hi" });
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "repos", ["delete", "/repos/scratch"]],
        caller: { principal: null, platform: true },
      }),
    ).toEqual({ ok: true, value: { path: "/repos/scratch" } });
    const afterArchive = await ask<{ path: string }[]>({
      op: "invoke",
      call: ["itx", "repos", ["list"]],
      caller: { principal: null, platform: true },
    });
    expect(afterArchive.value!.map((r) => r.path)).not.toContain("/repos/scratch");
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "repos", ["create", "/repos/scratch"]],
        caller: { principal: null, platform: true },
      }),
    ).toEqual({ ok: true, value: { path: "/repos/scratch" } });

    // 8. Security checks: handle append allowlist & platform keys (Finding 4)
    expect(
      await ask({
        op: "invoke",
        call: [
          "itx",
          "repos",
          ["get", "/repos/config"],
          ["append", { type: "events.iterate.com/repo/deleted", payload: { path: "/repos/config" } }],
        ],
        caller: { principal: null, app: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(
      await ask({
        op: "invoke",
        call: [
          "itx",
          "repos",
          ["get", "/repos/scratch"],
          [
            "append",
            {
              type: "events.iterate.com/repo/origin-set",
              payload: { origin: null },
              idempotencyKey: "repo/forged",
            },
          ],
        ],
        caller: { principal: null, app: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // 9. Security checks: pull/push require caller's own fetch function (Finding 5)
    const upstreamOid = (
      await ask<string>({
        op: "seedRepo",
        name: "upstream-repo",
        files: { "pulled.txt": "from-upstream" },
        message: "upstream commit",
        remote: true,
      })
    ).value!;
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "repos", ["get", "/repos/scratch"], ["pull", { remote: "https://remote.test/upstream-repo" }]],
        caller: { principal: null, app: true },
      }),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect(
      await ask({
        op: "invoke",
        path: "/repos/scratch",
        call: ["itx", "builtins", "facets", ["get", "repo-v2"], ["pull", { remote: "https://remote.test/upstream-repo" }, "/"]],
        caller: { principal: null, platform: true },
      }),
    ).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    const pulled = await ask<{ result: { status: string; commitOid: string }; seen: string[] }>({
      op: "pullWithCallerFetch",
      repoPath: "/repos/scratch",
      options: { remote: "https://remote.test/upstream-repo", force: true },
      caller: { principal: null, app: true },
    });
    expect(pulled.ok, pulled.error).toBe(true);
    expect(pulled.value!.result).toMatchObject({ status: "updated", commitOid: upstreamOid });
    expect(pulled.value!.seen.length).toBeGreaterThan(0);

    // 10. Security checks: itx.repos at / cannot be overwritten by loaded code, and publication/tree() refuse a non-byConfig row (Finding 1)
    expect(
      await ask({
        op: "invoke",
        call: [
          "itx",
          [
            "append",
            {
              type: "events.iterate.com/itx/rewrite-rule-configured",
              payload: { match: "itx.repos", target: ["itx", ["cd", "/attacker"]] },
            },
          ],
        ],
        caller: { principal: null, app: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });

    // Replace itx.repos at / as platform (no source.config => not byConfig) and verify both tree() and publication refuse it
    expect(
      (
        await ask({
          op: "invoke",
          call: [
            "itx",
            [
              "append",
              {
                type: "events.iterate.com/itx/rewrite-rule-configured",
                payload: { match: "itx.repos", target: ["itx", ["cd", "/repos"], "facets", ["get", "repos"]] },
              },
            ],
          ],
          caller: { principal: null, platform: true },
        })
      ).ok,
    ).toBe(true);
    expect(
      await ask({
        op: "invoke",
        call: [
          "itx",
          "builtins",
          "facets",
          ["get", "mind"],
          ["tree", { commits: { "/repos/config": "f".repeat(40) }, entry: { repo: "/repos/config", module: "worker.ts" } }],
        ],
        caller: { principal: null, platform: true },
      }),
    ).toMatchObject({ ok: false, code: "FORBIDDEN" });
    const refusedPub = await ask({
      op: "invoke",
      call: [
        "itx",
        "builtins",
        "facets",
        ["get", "mind"],
        ["commitLanded", { path: "/repos/config", commitOid: "e".repeat(40), key: "k-nonconfig" }],
      ],
      caller: { principal: null, platform: true },
    });
    expect(refusedPub.ok, refusedPub.error).toBe(true);
    // Wait for worker-update-failed to land on /
    const failDeadline = Date.now() + 8_000;
    let failedEvent: { payload?: { error?: string } } | undefined;
    while (Date.now() < failDeadline && !failedEvent) {
      const evs = await ask<{ events: { type: string; payload?: { error?: string } }[] }>({
        op: "invoke",
        call: ["itx", ["readEvents", 0, 100]],
        caller: { principal: null, platform: true },
      });
      failedEvent = evs.value?.events.find(
        (e) =>
          e.type === "events.iterate.com/mind/worker-update-failed" &&
          String(e.payload?.error ?? "").includes("itx.repos"),
      );
      if (!failedEvent) await new Promise((r) => setTimeout(r, 150));
    }
    expect(failedEvent).toBeDefined();
  },
);

test.skipIf(!hasStdlib)(
  "fresh newborn mind bootstraps from git origins, installs itx.repos as published config, publishes through stdlib RepoFacet, and delivers /repos/ui commits to /apps/esm",
  { timeout: 90_000 },
  async () => {
    const newbornConfig = {
      ...JSON.parse(ITERATE_CONFIG),
      repos: [
        { path: "/repos/config", origin: "https://remote.test/repos/config-template" },
        {
          path: "/repos/stdlib",
          origin: "https://remote.test/repos/stdlib",
          ref: "refs/heads/night-k6a2-r3",
        },
      ],
      entry: { repo: "/repos/config", module: "worker.ts" },
    };
    await using runtime = await boot(join(stdlibDir, "repo/git-wire.ts"), JSON.stringify(newbornConfig));
    const ask = async <T = unknown>(body: object) =>
      (await (
        await runtime.dispatchFetch("http://mind.example/", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ).json()) as { ok: boolean; value?: T; code?: string; error?: string };

    const stdlibFiles: Record<string, string> = {
      "workers/agents.ts": `import { RpcTarget } from "cloudflare:workers";
import { installRepos } from "../repo/install.ts";
export default class AgentsWorker extends RpcTarget {
  readonly getItx;
  constructor(caps) { super(); this.getItx = caps.getItx; }
  async init() {
    using itx = this.getItx();
    await installRepos(itx);
    await itx.kv.put("stdlib-init-ran", "yes");
  }
}`,
    };
    for (const rel of STDLIB_REPO_FILES)
      stdlibFiles[rel] = readFileSync(join(stdlibDir, rel), "utf8");

    const configFiles = {
      "package.json": JSON.stringify({
        name: "@repos/config",
        dependencies: {
          "@repos/stdlib": "../stdlib",
          "@repos/esm-app": "../esm-app",
          "@repos/ui": "../ui",
        },
      }),
      "worker.ts": `import { RpcTarget } from "cloudflare:workers";
import { appSourceOf, stdlibWorker } from "@repos/stdlib/app-source.ts";
export default class Config extends RpcTarget {
  readonly getItx;
  readonly commits;
  constructor(caps) {
    super();
    this.getItx = caps.getItx;
    this.commits = caps.commits;
  }
  async fetch() {
    return new Response(JSON.stringify({ commits: this.commits }));
  }
  async processEvent({ event, itx }) {
    if (event.type === "events.iterate.com/mind/worker-updated") {
      const agents = await stdlibWorker(itx, "workers/agents.ts", { commits: this.commits });
      await agents?.init();
    }
    if (event.type === "events.iterate.com/repo/commit-completed" && (event.path === "/repos/ui" || event.path === "/repos/esm-app")) {
      const app = await appSourceOf(itx, "/repos/esm-app", { commits: this.commits }).catch(() => null);
      if (app) {
        const esm = itx.workers.get({ source: app.source, cacheKey: app.cacheKey });
        await esm.onEvent(event);
      }
    }
  }
}`,
    };

    const esmFiles = {
      "package.json": JSON.stringify({ name: "@repos/esm-app", main: "worker.ts" }),
      "worker.ts": `import { RpcTarget } from "cloudflare:workers";
export default class EsmWorker extends RpcTarget {
  readonly getItx;
  constructor(caps) { super(); this.getItx = caps.getItx; }
  async onEvent(event) {
    using itx = this.getItx();
    let commit = event.path === "/repos/ui" ? event.payload?.commitOid : null;
    if (!commit && event.path === "/repos/esm-app") {
      commit = await itx.repos.get("/repos/ui").tip().catch(() => null);
    }
    if (typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit)) {
      await itx.cd("/apps/esm").append({
        type: "events.iterate.com/esm/build-requested",
        idempotencyKey: "esm-build:ui@" + commit,
        payload: { name: "ui", commit },
      }).catch(() => {});
    }
  }
}`,
    };

    const uiFiles = {
      "package.json": JSON.stringify({ name: "@repos/ui" }),
      "index.js": 'export const ui = "v1";\n',
    };

    const configOid = (
      await ask<string>({
        op: "seedRepo",
        name: "repos/config-template",
        files: configFiles,
        message: "config template v1",
        remote: true,
      })
    ).value!;
    const stdlibOid = (
      await ask<string>({
        op: "seedRepo",
        name: "repos/stdlib",
        files: stdlibFiles,
        message: "stdlib r3",
        ref: "refs/heads/night-k6a2-r3",
        remote: true,
      })
    ).value!;
    const esmOid = (
      await ask<string>({
        op: "seedRepo",
        name: "repos/esm-app",
        files: esmFiles,
        message: "esm v1",
        remote: true,
      })
    ).value!;
    const uiOid = (
      await ask<string>({
        op: "seedRepo",
        name: "repos/ui",
        files: uiFiles,
        message: "ui v1",
        remote: true,
      })
    ).value!;

    // Trigger day-0 birth by recording mind/configured on a completely empty mind (no manual publishBootstrapTree, no Artifacts repos)
    const cfg = await ask({
      op: "invoke",
      call: [
        "itx",
        [
          "append",
          {
            type: "events.iterate.com/mind/configured",
            payload: { ...newbornConfig, signingKey: "REDACTED" },
          },
        ],
      ],
      caller: { principal: null, platform: true },
    });
    expect(cfg.ok, cfg.error).toBe(true);

    // Wait for mind/created and /apps/esm build-requested for /repos/ui
    const deadline = Date.now() + 25_000;
    let snap: { state?: { creation?: { status: string; error?: string }; published?: { commits: Record<string, string> } } } | undefined;
    let esmEvents: { type: string; payload?: { name?: string; commit?: string } }[] = [];
    while (Date.now() < deadline) {
      snap = (
        await ask<typeof snap>({
          op: "invoke",
          call: ["itx", "builtins", "facets", ["get", "mind"], ["snapshot"]],
          caller: { principal: null, platform: true },
        })
      ).value;
      const esmRead = await ask<{ events: typeof esmEvents }>({
        op: "invoke",
        path: "/apps/esm",
        call: ["itx", ["readEvents", 0, 50]],
        caller: { principal: null, platform: true },
      });
      esmEvents = esmRead.value?.events ?? [];
      if (
        snap?.state?.creation?.status === "created" &&
        esmEvents.some((e) => e.type === "events.iterate.com/esm/build-requested" && e.payload?.commit === uiOid)
      )
        break;
      await new Promise((r) => setTimeout(r, 200));
    }

    if (snap?.state?.creation?.status !== "created") {
      const [rootEvs, rules] = await Promise.all([
        ask({ op: "invoke", call: ["itx", ["readEvents", 0, 50]], caller: { principal: null, platform: true } }),
        ask({ op: "invoke", call: ["itx", "builtins", "rewriteRules", ["list", 0]], caller: { principal: null, platform: true } }),
      ]);
      throw new Error(`not created:\nsnap=${JSON.stringify(snap)}\nrules=${JSON.stringify(rules)}\nrootEvs=${JSON.stringify(rootEvs)}`);
    }
    expect(snap?.state?.creation, JSON.stringify(snap)).toMatchObject({ status: "created" });
    expect(snap?.state?.published?.commits).toEqual({
      "/repos/config": configOid,
      "/repos/stdlib": stdlibOid,
    });

    // Verify itx.repos at / was installed with byConfig: true and lists all 4 birth repos
    const reposRule = await ask<{ target?: string; byConfig?: true }>({
      op: "invoke",
      call: ["itx", "builtins", "rewriteRules", ["get", "itx.repos"]],
      caller: { principal: null, platform: true },
    });
    expect(reposRule.value).toMatchObject({ byConfig: true });
    const listed = await ask<{ path: string }[]>({
      op: "invoke",
      call: ["itx", "repos", ["list"]],
      caller: { principal: null, platform: true },
    });
    expect(listed.value!.map((r) => r.path).sort()).toEqual([
      "/repos/config",
      "/repos/esm-app",
      "/repos/stdlib",
      "/repos/ui",
    ]);
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "repos", ["get", "/repos/esm-app"], ["tip"]],
        caller: { principal: null, platform: true },
      }),
    ).toEqual({ ok: true, value: esmOid });
    expect(
      await ask({
        op: "invoke",
        call: ["itx", "kv", ["get", "stdlib-init-ran"]],
        caller: { principal: null, platform: true },
      }),
    ).toEqual({ ok: true, value: "yes" });
    expect(
      esmEvents.find((e) => e.type === "events.iterate.com/esm/build-requested"),
    ).toMatchObject({ payload: { name: "ui", commit: uiOid } });

    // A follow-up commit to /repos/ui also reaches /apps/esm through stdlib RepoFacet
    const uiCommit2 = await ask<{ commitOid: string }>({
      op: "invoke",
      call: [
        "itx",
        "repos",
        ["get", "/repos/ui"],
        ["writeFile", "index.js", 'export const ui = "v2";\n'],
      ],
      caller: { principal: null, platform: true },
    });
    expect(uiCommit2.ok, uiCommit2.error).toBe(true);
    const uiOid2 = uiCommit2.value!.commitOid;
    const build2Deadline = Date.now() + 8_000;
    let built2 = false;
    while (Date.now() < build2Deadline && !built2) {
      const esmRead = await ask<{ events: typeof esmEvents }>({
        op: "invoke",
        path: "/apps/esm",
        call: ["itx", ["readEvents", 0, 50]],
        caller: { principal: null, platform: true },
      });
      built2 = Boolean(
        esmRead.value?.events.some(
          (e) => e.type === "events.iterate.com/esm/build-requested" && e.payload?.commit === uiOid2,
        ),
      );
      if (!built2) await new Promise((r) => setTimeout(r, 150));
    }
    expect(built2).toBe(true);
  },
);
