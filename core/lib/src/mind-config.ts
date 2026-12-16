import * as v from "valibot";
import { resolveContextPath } from "./lib.ts";
import { parseAppConfigVars } from "./app-config.ts";

export const Hostname = v.pipe(v.string(), v.toLowerCase(), v.regex(/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "a hostname"));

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

export const OwnerEmailPattern = v.pipe(v.string(), v.regex(
    /^\*@(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
    "an owner email pattern: *@<domain>, in lower case",
  ));

export const domainOfOwnerEmailPattern = (pattern: string) => pattern.slice(2);

// The photos app shared the old prefix but its logs are independent of
// registrations. Only a validated, exact physical name can be moved.
export function migratedContextPath(name: string) {
  const album = /^\/devices\/([a-z0-9][a-z0-9.-]{0,62})\/photos$/.exec(name);
  return album ? "/photos/" + album[1] : "/gadgets/live" + name.slice("/devices".length);
}

// Frozen physical names from the pre-cutover inventory. Never infer descendants.
export const GadgetStorage = v.strictObject({
  mindId: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/)),
  paths: v.pipe(
    v.array(v.pipe(v.string(), v.check(path =>
      (path === "/devices" || path.startsWith("/devices/")) &&
      !path.includes("\0") && resolveContextPath("/", path) === path,
    ))),
    v.check(paths => new Set(paths).size === paths.length, "duplicate gadget storage name"),
  ),
});
export type GadgetStorage = v.InferOutput<typeof GadgetStorage>;

const fields = {
    mindId: v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/, "a mind id: 64 lowercase hex characters")),
    controlPlaneHostname: Hostname,
    identity: v.optional(v.picklist(["simple"])),
    zones: v.pipe(v.array(Hostname), v.minLength(1)),
    ownerEmails: v.pipe(v.array(v.pipe(v.string(), v.email(), v.toLowerCase())), v.minLength(1)),
    ownerEmailPatterns: v.optional(v.array(OwnerEmailPattern)),
    mcpTarget: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z_$][\w$]{0,63}$/, "the name of a method"))),
    topology: v.picklist(["full-cloudflare", "external-mind-connects-into-cloudflare-boundary"]),
};
function configSchema(own: v.ObjectEntries) {
  return v.pipe(
    v.object({ ...own, ...fields }),
    v.forward(v.check(value => zoneCoversControlPlaneHostname(value),
      "the apex of one of zones, or one label under one: a zone's certificate covers no deeper name",
    ), ["controlPlaneHostname"]),
  );
}
export const MindConfig = configSchema({});
export type MindConfig = v.InferOutput<typeof MindConfig>;

const parsed = new WeakMap<object, WeakMap<object, unknown>>();

export function mindConfigOf<Own extends v.ObjectEntries>(env: object, own: Own) {
  const byOwn = parsed.get(env) ?? new WeakMap<object, unknown>();
  parsed.set(env, byOwn);
  // Cache per (env, own): rebuilding the extended schema per facet call is hot.
  if (!byOwn.has(own))
    byOwn.set(own, parseAppConfigVars(env, configSchema(own), { prefix: "ITERATE" }));
  return byOwn.get(own) as MindConfig & v.InferOutput<v.ObjectSchema<Own, undefined>>;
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
