// Read-only discovery for MAINTAIN.md and iterate recover. Older boundaries have only
// ITERATE and may predate mind IDs. Never reconstruct a deploy input from that subset.
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { Hostname, MindConfig, zoneCoversControlPlaneHostname } from "iterate/mind-config";
import { type Cloudflare, parsed, resultOf } from "./cf.ts";

const Zone = v.object({
  id: v.string(), name: v.string(), status: v.string(), account: v.object({ id: v.string() }),
});
const Route = v.object({ pattern: v.string(), script: v.nullish(v.string()) });
const Settings = v.object({
  bindings: v.array(v.object({ type: v.string(), name: v.string(), text: v.optional(v.string()) })),
});
const Runtime = v.pipe(
  v.object({ ...MindConfig.entries, mindId: v.optional(MindConfig.entries.mindId) }),
  v.check((config) => zoneCoversControlPlaneHostname(config)),
);
// Keep fields unknown to this checkout. The chosen deploy revision validates the full input.
const Deployment = v.looseObject({
  alchemy: v.looseObject({ stageName: v.string() }),
  cloudflare: v.looseObject({ accountId: v.string(), zones: v.array(Hostname) }),
  controlPlaneHostname: Hostname,
  mindId: v.optional(MindConfig.entries.mindId),
  ownerEmails: MindConfig.entries.ownerEmails,
  ownerEmailPatterns: MindConfig.entries.ownerEmailPatterns,
});

export async function activeZone(cf: Cloudflare, domain: string, account?: string) {
  domain = v.parse(Hostname, domain);
  const query = new URLSearchParams({ name: domain, status: "active" });
  if (account) query.set("account.id", account);
  const answer = await cf("GET", `/zones?${query}`);
  const zones = resultOf(v.array(Zone), answer);
  if (answer.status !== 200 || !zones) throw Error(`Cannot read Cloudflare zones (${answer.status})`);
  const [zone] = zones;
  if (!zone || zones.length !== 1 || answer.total > 1 || zone.name !== domain ||
      zone.status !== "active" || (account !== undefined && account !== zone.account.id))
    throw Error(`Expected one active zone named ${domain} in the intended account. Specify the account ID if needed.`);
  return zone;
}

export async function deployedMind(cf: Cloudflare, domain: string, account?: string) {
  const zone = await activeZone(cf, domain, account);
  domain = zone.name;
  const accountId = zone.account.id;
  const routed = await cf("GET", `/zones/${zone.id}/workers/routes`);
  const routes = resultOf(v.array(Route), routed);
  if (routed.status !== 200 || !routes || routed.total > routes.length)
    throw Error(`Cannot read all routes for ${domain} (${routed.status})`);
  const targets = routes.filter(r => r.pattern === domain + "/*" || r.pattern === "*." + domain + "/*");
  const worker = targets[0]?.script;
  const stageName = worker && /^iterate-([a-z][a-z0-9-]{0,31})-boundary$/.exec(worker)?.[1];
  if (!stageName || new Set(targets.map(r => r.pattern)).size !== 2 || targets.some(r => r.script !== worker))
    throw Error(`Check the apex and wildcard routes for ${domain}. Both must point at the same boundary.`);

  const settings = await cf("GET", `/accounts/${accountId}/workers/scripts/${worker}/settings`);
  return mindInSettings(settings, domain, accountId, stageName);
}

export function mindInSettings(settings: Awaited<ReturnType<Cloudflare>>, domain: string, accountId: string, stageName: string) {
  const worker = `iterate-${stageName}-boundary`;
  const bindings = resultOf(Settings, settings)?.bindings;
  if (settings.status !== 200 || !bindings) throw Error(`Cannot read ${worker} settings (${settings.status})`);
  const text = (name: string) => bindings.find(b => b.type === "plain_text" && b.name === name)?.text;
  const mind = parsed(Runtime, text("ITERATE") ?? "");
  if (!mind?.zones.includes(domain)) throw Error(`Invalid ITERATE for ${domain} on ${worker}`);
  const raw = text("DEPLOY_CONFIG");
  const deployConfig = raw === undefined ? undefined : parsed(Deployment, raw);
  if (raw !== undefined && (!deployConfig || deployConfig.cloudflare.accountId !== accountId ||
      deployConfig.alchemy.stageName !== stageName || !isDeepStrictEqual(deployConfig.cloudflare.zones, mind.zones) ||
      !isDeepStrictEqual(deployConfig.ownerEmails, mind.ownerEmails) ||
      !isDeepStrictEqual(deployConfig.ownerEmailPatterns ?? [], mind.ownerEmailPatterns ?? []) ||
      deployConfig.controlPlaneHostname !== mind.controlPlaneHostname || deployConfig.mindId !== mind.mindId))
    throw Error(`DEPLOY_CONFIG does not match the mind at ${domain}`);
  return { accountId, stageName, mind, deployConfig };
}
