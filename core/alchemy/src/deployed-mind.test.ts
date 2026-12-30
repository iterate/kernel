import assert from "node:assert/strict";
import { test } from "node:test";
import { type Cloudflare } from "./cf.ts";
import { deployedMind } from "./deployed-mind.ts";

const domain = "example.org";
const zone = { id: "zone", name: domain, status: "active", account: { id: "owner" } };
const routes = ["example.org/*", "*.example.org/*"].map(pattern => ({ pattern, script: "iterate-demo-boundary" }));
const mind = {
  zones: [domain, "example.net"], controlPlaneHostname: "custom.example.net",
  mindId: "a".repeat(64), ownerEmails: ["admin@example.com"], topology: "full-cloudflare",
};
const config = {
  ...mind, cloudflare: { accountId: "owner", zones: mind.zones }, alchemy: { stageName: "demo" },
  extra: "preserved",
};
function lookup(options: { zones?: unknown; routes?: unknown; runtime?: unknown; deploy?: unknown; account?: string } = {}) {
  const bindings = Object.entries({
    ITERATE: options.runtime ?? mind,
    DEPLOY_CONFIG: options.deploy === null ? undefined : (options.deploy ?? config),
  }).map(([name, value]) => ({ type: "plain_text", name, text: JSON.stringify(value) }));
  const cf: Cloudflare = async (method, path) => {
    assert.equal(method, "GET");
    const result = path.startsWith("/zones?") ? options.zones ?? [zone]
      : path === "/zones/zone/workers/routes" ? options.routes ?? routes
      : path === "/accounts/owner/workers/scripts/iterate-demo-boundary/settings" ? { bindings }
      : assert.fail(path);
    return { status: 200, result, total: Array.isArray(result) ? result.length : 0, error: "" };
  };
  return deployedMind(cf, domain, options.account);
}

void test("a secondary zone identifies a custom control plane and preserves the whole deploy input", async () => {
  const found = await lookup({ account: "owner", routes: [{ pattern: "elsewhere/*", script: "iterate-other-boundary" }, ...routes] });
  assert.equal(found.stageName, "demo");
  assert.deepEqual(found.deployConfig, config);
  assert.equal(found.mind.controlPlaneHostname, "custom.example.net");
});

void test("legacy passkey recovery works without inventing a deploy config", async () => {
  const found = await lookup({ runtime: { ...mind, mindId: undefined }, deploy: null });
  assert.equal(found.deployConfig, undefined);
  assert.equal(found.mind.ownerEmails[0], "admin@example.com");
});

void test("reject absent, ambiguous, inactive and mismatched zones or accounts", async () => {
  for (const zones of [[], [zone, zone], [{ ...zone, status: "pending" }], [{ ...zone, name: "other.org" }]])
    await assert.rejects(lookup({ zones }), /one active zone/);
  await assert.rejects(lookup({ account: "another" }), /one active zone/);
});

void test("reject missing and conflicting routes and inconsistent Worker bindings", async () => {
  await assert.rejects(lookup({ routes: routes.slice(1) }), /routes/);
  await assert.rejects(lookup({ routes: [routes[0], { ...routes[1], script: "iterate-other-boundary" }] }), /routes/);
  await assert.rejects(lookup({ runtime: { ...mind, zones: ["example.net"] } }), /ITERATE/);
  for (const change of [
    { ownerEmails: ["elsewhere@example.com"] }, { mindId: "b".repeat(64) }, { controlPlaneHostname: "example.net" }, { alchemy: { stageName: "other" } },
    { cloudflare: { ...config.cloudflare, accountId: "other" } }, { cloudflare: { ...config.cloudflare, zones: ["example.net"] } },
  ]) await assert.rejects(lookup({ deploy: { ...config, ...change } }), /DEPLOY_CONFIG/);
});
