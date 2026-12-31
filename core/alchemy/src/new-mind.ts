import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { simpleMindIdOf } from "iterate/simple-identity";
import { type Cloudflare } from "./cf.ts";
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

async function assertEmptyZoneList(cf: Cloudflare, zoneId: string, path: string, label: string) {
  const { status, result, total, error } = await cf("GET", `/zones/${zoneId}/${path}`);
  if (status !== 200 || !Array.isArray(result) || !Number.isInteger(total) || total < 0)
    throw Error(`Cloudflare failed reading ${label} (${status}: ${error})`);
  if (result.length || total) throw Error("Zone has existing " + label);
}

// New installations take over a whole zone. An unreadable zone is never an empty zone.
export async function assertFreshZone(cf: Cloudflare, zoneId: string, accountId: string, stage: string) {
  if (!zoneId) throw Error("Missing Cloudflare zone id");
  const boundary = namesOf({ alchemy: { stageName: stage } }).boundary;
  const { status } = await cf("GET", `/accounts/${accountId}/workers/scripts/${boundary}/settings`);
  if (status === 200) throw Error("Stage already has a deployed mind");
  if (status !== 404) throw Error("Cloudflare failed checking existing mind: " + status);
  for (const [path, label] of [["dns_records", "DNS records"], ["workers/routes", "Worker routes"]]) {
    await assertEmptyZoneList(cf, zoneId, path, label);
  }
}

// An install can stop before the boundary exists, during Alchemy's placeholder upload
// (before stack.ts creates any DNS), or after the real boundary exists.
export async function checkInstallResume(
  cf: Cloudflare, config: MindConfig, domain: string, kernelRef: string, account?: string,
) {
  const { accountId, zones } = config.cloudflare;
  const { stageName } = config.alchemy;
  if (account && account !== accountId) throw Error("Cloudflare account mismatch");
  if (config.controlPlaneHostname !== "iterate." + domain || zones.length !== 1 || zones[0] !== domain ||
      stageName !== stageNameOf(domain)) throw Error("Wrong install target");
  const savedRef = config.repos.find(r => r.path === "/repos/kernel")?.ref;
  if (!savedRef) throw Error("Saved install is missing a /repos/kernel commit SHA");
  if (kernelRef !== savedRef)
    throw Error(`Kernel checkout (${kernelRef}) does not match saved install (${savedRef}). Set KERNEL_SHA=${savedRef}, rebuild from INSTALL.md, and resume`);
  const zone = await activeZone(cf, domain, accountId);
  const { boundary } = namesOf(config);
  const settings = await cf("GET", `/accounts/${accountId}/workers/scripts/${boundary}/settings`);
  const routes = await cf("GET", `/zones/${zone.id}/workers/routes`);
  if (routes.status !== 200 || !Array.isArray(routes.result) || routes.total > routes.result.length ||
      routes.result.some(r => r?.script !== boundary || ![domain + "/*", "*." + domain + "/*"].includes(r.pattern)))
    throw Error("Check the existing Worker routes before resuming installation");
  const placeholder = settings.status === 200 ? v.safeParse(v.object({
    tags: v.array(v.string()), bindings: v.array(v.object({ type: v.literal("durable_object_namespace") })),
  }), settings.result) : undefined;
  const isPlaceholder = placeholder?.success &&
    ["alchemy:stack:mind", "alchemy:stage:" + stageName, "alchemy:id:Boundary"].every(tag => placeholder.output.tags.includes(tag));
  if (routes.result.length === 0 && (settings.status === 404 || isPlaceholder)) {
    await assertEmptyZoneList(cf, zone.id, "dns_records", "DNS records");
    return;
  }
  const { deployConfig } = mindInSettings(settings, domain, accountId, stageName);
  if (!isDeepStrictEqual(config, deployConfig)) throw Error("Saved install differs from the deployed mind. See MAINTAIN.md");
}
