import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { simpleMindIdOf } from "iterate/simple-identity";
import { type Cloudflare as CloudflareApi } from "./cf.ts";
import { activeZone, mindInSettings } from "./deployed-mind.ts";
import { MindConfig, namesOf } from "./config.ts";

export function stageNameOf(domain: string) {
  const name = domain.toLowerCase().replaceAll(".", "-");
  return (/^[a-z]/.test(name) ? name : "z" + name).slice(0, 32).replace(/-+$/, "");
}

export async function newMind({ domain, accountId, owner, kernelRef, devMind }: {
  domain: string; accountId: string; owner: string; kernelRef?: string; devMind?: boolean;
}): Promise<MindConfig> {
  domain = domain.trim().toLowerCase();
  const controlPlaneHostname = "iterate." + domain;
  const repos = [{ path: "/repos/config", origin: "https://git.iterate.com/repos/config-template" },
    ...(kernelRef ? [{ path: "/repos/kernel", origin: "https://git.iterate.com/repos/kernel", ref: kernelRef }] : [])];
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
export async function assertFreshZone(cf: Cloudflare, zoneId: string, accountId: string, stage: string) {
  if (!zoneId) throw Error("Missing Cloudflare zone id");
  const boundary = namesOf({ alchemy: { stageName: stage } }).boundary;
  const list = async (path: string, label: string) => {
    const { status, result, error } = await cf("GET", path);
    if (status !== 200 || !Array.isArray(result)) throw Error(`Cloudflare failed reading ${label} (${status}: ${error})`);
    return result;
  };
  const { status } = await cf("GET", `/accounts/${accountId}/workers/scripts/${boundary}/settings`);
  if (status === 200) throw Error("Stage already has a deployed mind");
  if (status !== 404) throw Error("Cloudflare failed checking existing mind: " + status);
  for (const [path, label] of [["dns_records", "DNS records"], ["workers/routes", "Worker routes"]]) {
    if ((await list(`/zones/${zoneId}/${path}`, label)).length) throw Error("Zone has existing " + label);
  }
}

// An install can stop before the boundary exists, during Alchemy's placeholder upload,
// or after the real boundary exists but before its routes do.
export async function checkInstallResume(cf: CloudflareApi, config: MindConfig, domain: string, account?: string) {
  const { accountId, zones } = config.cloudflare;
  const { stageName } = config.alchemy;
  if (account && account !== accountId) throw Error("Cloudflare account mismatch");
  if (config.controlPlaneHostname !== "iterate." + domain || zones.length !== 1 || zones[0] !== domain ||
      stageName !== stageNameOf(domain)) throw Error("Wrong install target");
  const zone = await activeZone(cf, domain, accountId);
  const { boundary } = namesOf(config);
  const settings = await cf("GET", `/accounts/${accountId}/workers/scripts/${boundary}/settings`);
  const routes = await cf("GET", `/zones/${zone.id}/workers/routes`);
  if (routes.status !== 200 || !Array.isArray(routes.result) || routes.total > routes.result.length ||
      routes.result.some(r => r?.script !== boundary || ![domain + "/*", "*." + domain + "/*"].includes(r.pattern)))
    throw Error("Check the existing Worker routes before resuming installation");
  if (settings.status === 404 && routes.result.length === 0) return;
  const placeholder = v.safeParse(v.object({
    tags: v.array(v.string()), bindings: v.array(v.object({ type: v.literal("durable_object_namespace") })),
  }), settings.result);
  if (settings.status === 200 && routes.result.length === 0 && placeholder.success &&
      ["alchemy:stack:mind", "alchemy:stage:" + stageName, "alchemy:id:Boundary"].every(tag => placeholder.output.tags.includes(tag)))
    return;
  const { deployConfig } = mindInSettings(settings, domain, accountId, stageName);
  if (!isDeepStrictEqual(config, deployConfig)) throw Error("Saved install differs from the deployed mind. See MAINTAIN.md");
}
