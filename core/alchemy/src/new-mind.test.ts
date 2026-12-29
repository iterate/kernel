import assert from "node:assert/strict";
import { test } from "node:test";
import { simpleMindIdOf } from "iterate/simple-identity";
import { assertFreshZone, type Cloudflare, newMind, stageNameOf } from "./new-mind.ts";

const ACCOUNT_ID = "a".repeat(32);
const SHA_A = "1".repeat(40);
const SHA_B = "2".repeat(40);
const SHA_C = "3".repeat(40);

void test("stageNameOf matches deploy.ts rules for normal, digit-leading, and long domains", () => {
  assert.equal(stageNameOf("example.com"), "example-com");
  assert.equal(stageNameOf("Example.COM"), "example-com");
  assert.equal(stageNameOf("123.example.com"), "z123-example-com");
  assert.equal(stageNameOf("a-very-long-subdomain-name.example.com"), "a-very-long-subdomain-name-examp");
  assert.equal(stageNameOf("a-very-long-subdomain-name-1234.example.com"), "a-very-long-subdomain-name-1234");
});

void test("newMind builds a valid MindConfig with default config-template when commits are omitted", async () => {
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

void test("newMind pins refs from commits, pins /repos/kernel, and sets devMind only when true", async () => {
  const config = await newMind({
    domain: "fresh.example",
    accountId: ACCOUNT_ID,
    owner: "ada@example.org",
    devMind: true,
    commits: {
      "/repos/kernel": SHA_A,
      "/repos/config-template": SHA_B,
      "/repos/stdlib": SHA_C,
    },
  });

  assert.equal(config.devMind, true);
  assert.deepEqual(config.repos, [
    { path: "/repos/config", origin: "https://git.iterate.com/repos/config-template", ref: SHA_B },
    { path: "/repos/kernel", origin: "https://git.iterate.com/repos/kernel", ref: SHA_A },
    { path: "/repos/stdlib", origin: "https://git.iterate.com/repos/stdlib", ref: SHA_C },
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
      commits: { "/repos/config-template": "short-sha" },
    }),
  );
});

function mockCf(
  overrides: Partial<Record<string, { status: number; result?: unknown; error?: string }>> = {},
): Cloudflare {
  const defaults: Record<string, { status: number; result?: unknown; error?: string }> = {
    [`GET /zones?name=example.com&account.id=${ACCOUNT_ID}`]: { status: 200, result: [{ id: "zone-1" }] },
    [`GET /accounts/${ACCOUNT_ID}/workers/scripts/iterate-example-com-boundary/settings`]: { status: 404 },
    "GET /zones/zone-1/dns_records": { status: 200, result: [] },
    "GET /zones/zone-1/workers/routes": { status: 200, result: [] },
  };
  const table = { ...defaults, ...overrides };
  return async (method, path) => {
    const key = `${method} ${path}`;
    if (!(key in table)) throw new Error(`unexpected cf call: ${key}`);
    return table[key]!;
  };
}

void test("assertFreshZone succeeds on a clean zone with no existing mind", async () => {
  await assert.doesNotReject(assertFreshZone(mockCf(), "example.com", ACCOUNT_ID, "example-com"));
});

void test("assertFreshZone refuses when reading the zone fails or zone is absent", async () => {
  await assert.rejects(
    assertFreshZone(
      mockCf({ [`GET /zones?name=example.com&account.id=${ACCOUNT_ID}`]: { status: 403, error: "Forbidden" } }),
      "example.com",
      ACCOUNT_ID,
      "example-com",
    ),
    /failed reading zone.*403: Forbidden/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ [`GET /zones?name=example.com&account.id=${ACCOUNT_ID}`]: { status: 200, result: [] } }),
      "example.com",
      ACCOUNT_ID,
      "example-com",
    ),
    /no Cloudflare zone/,
  );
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
      "example.com",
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
      "example.com",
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
      "example.com",
      ACCOUNT_ID,
      "example-com",
    ),
    /existing DNS record/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/dns_records": { status: 500, error: "DNS error" } }),
      "example.com",
      ACCOUNT_ID,
      "example-com",
    ),
    /failed reading DNS records/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/workers/routes": { status: 200, result: [{ id: "route-1" }] } }),
      "example.com",
      ACCOUNT_ID,
      "example-com",
    ),
    /existing Worker route/,
  );

  await assert.rejects(
    assertFreshZone(
      mockCf({ "GET /zones/zone-1/workers/routes": { status: 403, error: "Denied" } }),
      "example.com",
      ACCOUNT_ID,
      "example-com",
    ),
    /failed reading Worker routes/,
  );
});
