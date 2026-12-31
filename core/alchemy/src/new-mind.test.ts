import assert from "node:assert/strict";
import { test } from "node:test";
import { simpleMindIdOf } from "iterate/simple-identity";
import { cfAuthLogger, type Cloudflare, type Answer } from "./cf.ts";
import { assertFreshZone, checkInstallResume, newMind, stageNameOf } from "./new-mind.ts";

const ACCOUNT_ID = "a".repeat(32);
const SHA_A = "1".repeat(40);

void test("stageNameOf generates stable stack names for normal, digit-leading, and long domains", () => {
  assert.equal(stageNameOf("example.com"), "example-com");
  assert.equal(stageNameOf("Example.COM"), "example-com");
  assert.equal(stageNameOf("123.example.com"), "z123-example-com");
  assert.equal(stageNameOf("a-very-long-subdomain-name.example.com"), "a-very-long-subdomain-name-examp");
  assert.equal(stageNameOf("a-very-long-subdomain-name-1234.example.com"), "a-very-long-subdomain-name-1234");
});

void test("newMind builds a valid MindConfig with default config-template when no revision is given", async () => {
  const config = await newMind({
    domain: "Example.COM",
    accountId: ACCOUNT_ID,
    owner: "Ada@Example.ORG",
  });

  assert.equal(config.mindId, await simpleMindIdOf("iterate.example.com"));
  assert.equal(config.identity, "simple");
  assert.equal(config.controlPlaneHostname, "iterate.example.com");
  assert.deepEqual(config.ownerEmails, ["ada@example.org"]);
  assert.equal(config.devMind, undefined);
  assert.equal(config.topology, "full-cloudflare");
  assert.deepEqual(config.repos, [
    { path: "/repos/config", origin: "https://git.iterate.com/repos/config-template" },
  ]);
  assert.deepEqual(config.entry, { repo: "/repos/config", module: "worker.ts" });
  assert.deepEqual(config.alchemy, { stageName: "example-com" });
  assert.deepEqual(config.cloudflare, { accountId: ACCOUNT_ID, zones: ["example.com"] });
});

void test("newMind pins /repos/kernel to the local build, and sets devMind only when true", async () => {
  const config = await newMind({
    domain: "fresh.example",
    accountId: ACCOUNT_ID,
    owner: "ada@example.org",
    devMind: true,
    kernelRef: SHA_A,
  });

  assert.equal(config.devMind, true);
  assert.deepEqual(config.repos, [
    { path: "/repos/config", origin: "https://git.iterate.com/repos/config-template" },
    { path: "/repos/kernel", origin: "https://git.iterate.com/repos/kernel", ref: SHA_A },
  ]);

  const notDev = await newMind({
    domain: "fresh.example",
    accountId: ACCOUNT_ID,
    owner: "ada@example.org",
    devMind: false,
  });
  assert.equal("devMind" in notDev, false);
});

void test("newMind rejects invalid inputs via MindConfig schema", async () => {
  await assert.rejects(
    newMind({ domain: "example.com", accountId: ACCOUNT_ID, owner: "ada@example.com" }),
  );
  await assert.rejects(
    newMind({ domain: "example.com", accountId: "not-hex", owner: "ada@example.org" }),
  );
  await assert.rejects(
    newMind({
      domain: "example.com",
      accountId: ACCOUNT_ID,
      owner: "ada@example.org",
      kernelRef: "short-sha",
    }),
  );
});

type Reply = Pick<Answer, "status"> & Partial<Answer>;
function mockCf(overrides: Record<string, Reply> = {}): Cloudflare {
  const defaults: Record<string, Reply> = {
    [`GET /accounts/${ACCOUNT_ID}/workers/scripts/iterate-example-com-boundary/settings`]: { status: 404 },
    "GET /zones/zone-1/dns_records": { status: 200, result: [] },
    "GET /zones/zone-1/workers/routes": { status: 200, result: [] },
  };
  const table = { ...defaults, ...overrides };
  return async (method, path) => {
    const key = `${method} ${path}`;
    if (!(key in table)) throw new Error(`unexpected cf call: ${key}`);
    return { error: "", total: 0, result: undefined, ...table[key]! };
  };
}

void test("assertFreshZone succeeds on a clean zone with no existing mind and no extra zone fetch", async () => {
  await assert.doesNotReject(assertFreshZone(mockCf(), "zone-1", ACCOUNT_ID, "example-com"));
});

void test("assertFreshZone refuses when zoneId is empty", async () => {
  await assert.rejects(assertFreshZone(mockCf(), "", ACCOUNT_ID, "example-com"), /Missing Cloudflare zone id/);
});

void test("assertFreshZone refuses when an existing mind exists on the stage or checking fails", async () => {
  await assert.rejects(
    assertFreshZone(
      mockCf({
        [`GET /accounts/${ACCOUNT_ID}/workers/scripts/iterate-example-com-boundary/settings`]: {
          status: 200,
          result: { bindings: [] },
        },
      }),
      "zone-1",
      ACCOUNT_ID,
      "example-com",
    ),
    /already has a deployed mind/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({
        [`GET /accounts/${ACCOUNT_ID}/workers/scripts/iterate-example-com-boundary/settings`]: {
          status: 500,
          error: "Internal error",
        },
      }),
      "zone-1",
      ACCOUNT_ID,
      "example-com",
    ),
    /failed checking existing mind.*500/,
  );
});

void test("assertFreshZone refuses when DNS records or Worker routes exist or fail to read", async () => {
  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/dns_records": { status: 200, result: [{ id: "rec-1" }] } }),
      "zone-1",
      ACCOUNT_ID,
      "example-com",
    ),
    /existing DNS record/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/dns_records": { status: 500, error: "DNS error" } }),
      "zone-1",
      ACCOUNT_ID,
      "example-com",
    ),
    /failed reading DNS records/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/workers/routes": { status: 200, result: [{ id: "route-1" }] } }),
      "zone-1",
      ACCOUNT_ID,
      "example-com",
    ),
    /existing Worker route/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/workers/routes": { status: 403, error: "Denied" } }),
      "zone-1",
      ACCOUNT_ID,
      "example-com",
    ),
    /failed reading Worker routes/,
  );
});

void test("cfAuthLogger writes log and debug output to stderr rather than stdout", () => {
  let stdout = "";
  let stderr = "";
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    cfAuthLogger.log("oauth-log");
    cfAuthLogger.debug("oauth-debug");
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
  assert.equal(stdout, "");
  assert.match(stderr, /oauth-log/);
  assert.match(stderr, /oauth-debug/);
});

void test("resume checks the active account and saved config even before both routes exist", async () => {
  const domain = "example.com";
  const config = await newMind({ domain, accountId: ACCOUNT_ID, owner: "owner@example.org", kernelRef: SHA_A });
  const zone = { id: "zone", name: domain, status: "active", account: { id: ACCOUNT_ID } };
  const other = "b".repeat(32);
  const placeholder = {
    tags: ["alchemy:stack:mind", "alchemy:stage:example-com", "alchemy:id:Boundary"],
    bindings: [{ type: "durable_object_namespace", name: "Context" }],
  };
  const deployed = (m: typeof config) => ({
    bindings: Object.entries({ ITERATE: { ...m, zones: [domain] }, DEPLOY_CONFIG: m })
      .map(([name, value]) => ({ name, type: "plain_text", text: JSON.stringify(value) })),
  });
  const resume = (
    settings?: unknown,
    zones = [zone],
    account = ACCOUNT_ID,
    routes: unknown[] = [],
    dns: Answer = { status: 200, result: [], total: 0, error: "" },
  ) =>
    checkInstallResume(async (method, path) => {
      assert.equal(method, "GET");
      if (path === "/zones/zone/dns_records") return dns;
      const result = path.startsWith("/zones?") ? zones
        : path === "/zones/zone/workers/routes" ? routes
        : path === `/accounts/${ACCOUNT_ID}/workers/scripts/iterate-example-com-boundary/settings` ? settings
        : assert.fail(path);
      return { status: result === undefined ? 404 : 200, result, total: Array.isArray(result) ? result.length : 0, error: "" };
    }, config, domain, SHA_A, account);
  const existingDns = { status: 200, result: [{ id: "rec-1", name: domain, type: "A" }], total: 1, error: "" };

  await resume();
  await resume(placeholder);
  await resume(deployed(config), [zone], ACCOUNT_ID, [], existingDns);
  await resume(deployed(config), [zone], ACCOUNT_ID, [{ pattern: domain + "/*", script: "iterate-example-com-boundary" }], existingDns);
  await assert.rejects(
    checkInstallResume(async (_, path) => assert.fail(path), config, domain, "2".repeat(40), ACCOUNT_ID),
    new RegExp(`KERNEL_SHA=${SHA_A}`),
  );
  await assert.rejects(resume(undefined, [zone], ACCOUNT_ID, [], existingDns), /existing DNS records/);
  await assert.rejects(resume(placeholder, [zone], ACCOUNT_ID, [], existingDns), /existing DNS records/);
  await assert.rejects(resume(undefined, [zone], ACCOUNT_ID, [], { status: 200, result: [], total: 1, error: "" }), /existing DNS records/);
  await assert.rejects(resume(placeholder, [zone], ACCOUNT_ID, [], { status: 500, result: undefined, total: 0, error: "DNS error" }), /failed reading DNS records/);
  await assert.rejects(resume(undefined, [zone], ACCOUNT_ID, [], { status: 200, result: {}, total: 0, error: "" }), /failed reading DNS records/);
  await assert.rejects(resume(undefined, [zone], other), /account mismatch/);
  await assert.rejects(resume(undefined, [{ ...zone, account: { id: other } }]), /one active zone/);
  await assert.rejects(resume(undefined, [{ ...zone, status: "pending" }]), /one active zone/);
  await assert.rejects(resume({ ...placeholder, tags: [] }), /ITERATE/);
  await assert.rejects(resume(deployed({ ...config, ownerEmails: ["new@example.org"] })), /differs/);
  await assert.rejects(resume(deployed({ ...config, mindId: "c".repeat(64) })), /differs/);
  await assert.rejects(resume(deployed(config), [zone], ACCOUNT_ID, [{ pattern: domain + "/*", script: "other" }]), /routes/);
});
