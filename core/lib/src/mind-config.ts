import { z } from "zod";
import { parseAppConfigVars } from "./app-config.ts";

export const Hostname = z
  .string()
  .toLowerCase()
  .regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "a hostname");

export const zoneCoversControlPlaneHostname = (config: {
  controlPlaneHostname: string;
  zones: readonly string[];
}) =>
  config.zones.some(
    (zone) =>
      config.controlPlaneHostname === zone ||
      (config.controlPlaneHostname.endsWith(`.${zone}`) &&
        !config.controlPlaneHostname.slice(0, -zone.length - 1).includes(".")),
  );

export const OwnerEmailPattern = z
  .string()
  .regex(
    /^\*@(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    "an owner email pattern: *@<domain>, in lower case",
  );

export const domainOfOwnerEmailPattern = (pattern: string) => pattern.slice(2);

export const MindConfig = z
  .object({
    mindId: z.string().regex(/^[0-9a-f]{64}$/, "a mind id: 64 lowercase hex characters"),
    controlPlaneHostname: Hostname,
    identity: z.enum(["simple"]).optional(),
    zones: z.array(Hostname).min(1),
    ownerEmails: z.array(z.email().toLowerCase()).min(1),
    ownerEmailPatterns: z.array(OwnerEmailPattern).optional(),
    mcpTarget: z
      .string()
      .regex(/^[A-Za-z_$][\w$]{0,63}$/, "the name of a method")
      .optional(),
    topology: z.enum(["full-cloudflare", "external-mind-connects-into-cloudflare-boundary"]),
  })
  .refine(zoneCoversControlPlaneHostname, {
    path: ["controlPlaneHostname"],
    message:
      "the apex of one of zones, or one label under one: a zone's certificate covers no deeper name",
  });
export type MindConfig = z.infer<typeof MindConfig>;

const parsed = new WeakMap<object, WeakMap<object, unknown>>();

export function mindConfigOf<Own extends z.ZodRawShape>(env: object, own: Own) {
  const byOwn = parsed.get(env) ?? new WeakMap<object, unknown>();
  parsed.set(env, byOwn);
  // Cache per (env, own): rebuilding the extended schema per facet call is hot.
  if (!byOwn.has(own))
    byOwn.set(own, parseAppConfigVars(env, MindConfig.safeExtend(own), { prefix: "ITERATE" }));
  return byOwn.get(own) as MindConfig & z.output<z.ZodObject<Own>>;
}

const comparable = (hostname: string) => hostname.toLowerCase().replace(/\.$/, "");

export const isControlPlaneHostname = (
  config: Pick<MindConfig, "controlPlaneHostname">,
  hostname: string,
) => comparable(hostname) === config.controlPlaneHostname;

export function zoneOf(config: Pick<MindConfig, "zones">, hostname: string): string | null {
  const name = comparable(hostname);
  return (
    config.zones
      .filter((zone) => name === zone || name.endsWith(`.${zone}`))
      .toSorted((a, b) => b.length - a.length)[0] ?? null
  );
}

export function zoneOfMailAddress(config: Pick<MindConfig, "zones">, address: string) {
  const at = address.lastIndexOf("@");
  return at > 0 ? zoneOf(config, address.slice(at + 1).toLowerCase()) : null;
}

export function isOwnerEmail(
  config: Pick<MindConfig, "ownerEmails" | "ownerEmailPatterns">,
  email: string,
) {
  const address = email.trim().toLowerCase();
  if (config.ownerEmails.includes(address)) return true;
  const at = address.indexOf("@");
  if (at < 1 || at !== address.lastIndexOf("@") || !/^[!-~]+$/.test(address)) return false;
  const domain = address.slice(at + 1);
  return (config.ownerEmailPatterns || []).some(
    (pattern) => domainOfOwnerEmailPattern(pattern) === domain,
  );
}

export const controlPlaneOriginOf = (config: Pick<MindConfig, "controlPlaneHostname">) =>
  `https://${config.controlPlaneHostname}`;
