// Prepare the single input to Alchemy from the owner's Cloudflare account.
import { existsSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { loadMindConfig } from "./config.ts";
import { cloudflare, cloudflareToken } from "./cf.ts";
import { activeZone } from "./deployed-mind.ts";
import { newMind, assertFreshZone, checkInstallResume } from "./new-mind.ts";

const domain = process.env.DOMAIN?.trim().toLowerCase();
if (!domain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw Error("Set DOMAIN to an unused Cloudflare zone");
const file = process.env.ITERATE_MIND_CONFIG;
if (!file) throw Error("Set ITERATE_MIND_CONFIG");
const kernelRef = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const cf = cloudflare(await cloudflareToken());
if (existsSync(file)) {
  const config = loadMindConfig();
  await checkInstallResume(cf, config, domain, kernelRef, process.env.CLOUDFLARE_ACCOUNT_ID);
  console.log(config.alchemy.stageName);
  process.exit(0);
}
const zone = await activeZone(cf, domain, process.env.CLOUDFLARE_ACCOUNT_ID);
const accountId = zone.account.id;
const user = (await cf("GET", "/user")).result as { email?: string } | null;
const testOwner = process.env.SIGNUP_TEST_OWNER;
const owner = user?.email || testOwner;
if (!owner) throw Error("Sign in to Cloudflare as the future owner");
const config = await newMind({
  domain, accountId, owner, devMind: !user?.email && !!testOwner, kernelRef,
});
const stage = config.alchemy.stageName;
await assertFreshZone(cf, zone.id, accountId, stage);
const account = "/accounts/" + accountId;
for (const [path, what] of [["/containers/applications", "Workers Paid"], ["/r2/buckets?per_page=1", "R2"]]) {
  if ((await cf("GET", account + path)).status !== 200) throw Error("Check " + what + " in the Cloudflare dashboard");
}
const workers = account + "/workers/subdomain";
if (!(await cf("GET", workers)).result && (await cf("PUT", workers, { subdomain: "iterate-" + stage })).status !== 200)
  throw Error("Set a workers.dev subdomain in the Cloudflare dashboard");
for (const [key, value] of [["http3", "on"], ["0rtt", "off"]]) {
  const path = "/zones/" + zone.id + "/settings/" + key;
  const read = await cf("GET", path);
  if ((read.result as {value?: string})?.value !== value && (await cf("PATCH", path, { value })).status !== 200)
    throw Error("Check zone setting " + key);
}
writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { flag: "wx" });
console.log(stage);
