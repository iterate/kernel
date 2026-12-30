// Prepare the single input to Alchemy from the owner's Cloudflare account.
import { writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { cloudflareToken } from "./cf.ts";
import { newMind, assertFreshZone, parseInstallerEnv, type Cloudflare } from "./new-mind.ts";

const domain = process.env.DOMAIN?.trim().toLowerCase();
if (!domain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw Error("Set DOMAIN to an unused Cloudflare zone");
const installer = parseInstallerEnv(process.env.ITERATE_INSTALLER);
const token = await cloudflareToken();
const cf: Cloudflare = async (method, path, body) => {
  const res = await fetch("https://api.cloudflare.com/client/v4" + path, {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body), redirect: "error",
  });
  const data = await res.json() as { result?: unknown; errors?: {message: string}[] };
  return { status: res.status, result: data.result, error: data.errors?.map(e => e.message).join(", ") };
};
const zones = await cf("GET", "/zones?name=" + domain);
const zone = Array.isArray(zones.result) && zones.result.find(z => z.name === domain && z.status === "active");
if (!zone?.account?.id) throw Error("Check the active zone and Cloudflare account for " + domain);
const accountId = zone.account.id;
if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID !== accountId)
  throw Error("Cloudflare account mismatch");
const user = (await cf("GET", "/user")).result as { email?: string } | null;
const testOwner = process.env.SIGNUP_TEST_OWNER;
const owner = user?.email || testOwner;
if (!owner) throw Error("Sign in to Cloudflare as the future owner");
const config = await newMind({
  domain, accountId, owner, devMind: !user?.email && !!testOwner, installer,
  kernelRef: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
});
const stage = config.alchemy.stageName;
await assertFreshZone(cf, domain, accountId, stage);
const account = "/accounts/" + accountId;
for (const [path, what] of [["/containers/applications", "Workers Paid"], ["/r2/buckets?per_page=1", "R2"]]) {
  if ((await cf("GET", account + path)).status !== 200) throw Error("Check " + what + " in the Cloudflare dashboard");
}
const workers = account + "/workers/subdomain";
if (!(await cf("GET", workers)).result && (await cf("PUT", workers, { subdomain: "iterate-" + stage })).status !== 200)
  throw Error("Set a workers.dev subdomain in the Cloudflare dashboard");
const teams = account + "/access/organizations";
if (!(await cf("GET", teams)).result) {
  await cf("POST", teams, {});
  if (!(await cf("GET", teams)).result) throw Error("Set up Zero Trust in the Cloudflare dashboard");
}
for (const [key, value] of [["http3", "on"], ["0rtt", "off"]]) {
  const path = "/zones/" + zone.id + "/settings/" + key;
  const read = await cf("GET", path);
  if ((read.result as {value?: string})?.value !== value && (await cf("PATCH", path, { value })).status !== 200)
    throw Error("Check zone setting " + key);
}
writeFileSync("mind.config.local.json", JSON.stringify(config, null, 2) + "\n", { flag: "wx" });
console.log(stage);
