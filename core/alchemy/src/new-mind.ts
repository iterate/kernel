import * as v from "valibot";
import { simpleMindIdOf } from "iterate/simple-identity";
import { MindConfig, namesOf } from "./config.ts";

export function stageNameOf(domain: string) {
  const name = domain.toLowerCase().replaceAll(".", "-");
  return (/^[a-z]/.test(name) ? name : "z" + name).slice(0, 32).replace(/-+$/, "");
}

export async function newMind({ domain, accountId, owner, commits = {}, devMind }: {
  domain: string; accountId: string; owner: string; commits?: Record<string, string>; devMind?: boolean;
}): Promise<MindConfig> {
  domain = domain.trim().toLowerCase();
  const controlPlaneHostname = "iterate." + domain;
  const { "/repos/config-template": template, ...other } = commits;
  const repos = Object.entries({ "/repos/config-template": template, ...other }).map(([source, ref]) => ({
    path: source === "/repos/config-template" ? "/repos/config" : source,
    origin: "https://git.iterate.com" + source,
    ...(ref && { ref }),
  }));
  return v.parse(MindConfig, {
    mindId: await simpleMindIdOf(controlPlaneHostname), identity: "simple", controlPlaneHostname,
    ownerEmails: [owner], ...(devMind && { devMind: true }),
    topology: "full-cloudflare", repos, entry: { repo: "/repos/config", module: "worker.ts" },
    alchemy: { stageName: stageNameOf(domain) }, cloudflare: { accountId, zones: [domain] },
  });
}

export type Cloudflare = (method: string, path: string, body?: unknown) => Promise<CloudflareResponse>;
export type CloudflareResponse = { status: number; result?: unknown; error?: string };

// New installations take over a whole zone. An unreadable zone is never an empty zone.
export async function assertFreshZone(cf: Cloudflare, domain: string, accountId: string, stage: string) {
  const boundary = namesOf({ alchemy: { stageName: stage } }).boundary;
  const list = async (path: string, label: string) => {
    const { status, result, error } = await cf("GET", path);
    if (status !== 200 || !Array.isArray(result)) throw Error(`Cloudflare failed reading ${label} (${status}: ${error})`);
    return result;
  };
  const zones = await list(`/zones?name=${encodeURIComponent(domain)}&account.id=${accountId}`, "zone");
  if (zones.length !== 1 || !zones[0]?.id) throw Error("Account has no Cloudflare zone for " + domain);
  const { status } = await cf("GET", `/accounts/${accountId}/workers/scripts/${boundary}/settings`);
  if (status === 200) throw Error("Stage already has a deployed mind");
  if (status !== 404) throw Error("Cloudflare failed checking existing mind: " + status);
  for (const [path, label] of [["dns_records", "DNS records"], ["workers/routes", "Worker routes"]]) {
    if ((await list(`/zones/${zones[0].id}/${path}`, label)).length) throw Error("Zone has existing " + label);
  }
}
