import { fieldNameOf, redacted } from "iterate/app-config";
import { mindApiUrlOf, mindMcpUrlOf, mindProvideConnectResourceOf } from "iterate/mind-api";
import {
  domainOfOwnerEmailPattern,
  Hostname,
  InstallerGrant,
  isOwnerEmail,
  type MindConfig,
  mindConfigOf,
  zoneOf,
  zoneOfMailAddress,
} from "iterate/mind-config";
import * as v from "valibot";

const ownFields = {
  signingKey: redacted(v.pipe(v.string(), v.minLength(1))),
  cloudflareAccessTeamDomain: Hostname,
  cloudflareAccessAudienceTag: v.pipe(v.string(), v.minLength(1)),
  devMind: v.optional(v.literal(true)),
  installer: v.optional(InstallerGrant),
};

export function authConfigOf(env: object) {
  const config = mindConfigOf(env, ownFields);
  const own = config.ownerEmails.find((email) => atMindsZone(config, email));
  if (own)
    throw new Error(
      `${fieldNameOf(["ownerEmails"], { prefix: "ITERATE" })}: ${own} is at a zone of the mind, which receives that address's mail, so the mind could sign in as that owner`,
    );
  // the same for a pattern: every address that it names is one the mind receives the mail of
  const ownPattern = (config.ownerEmailPatterns || []).find((pattern) =>
    zoneOf(config, domainOfOwnerEmailPattern(pattern)),
  );
  if (ownPattern)
    throw new Error(
      `${fieldNameOf(["ownerEmailPatterns"], { prefix: "ITERATE" })}: ${ownPattern} names a zone of the mind, which receives that domain's mail, so the mind could sign in as an owner`,
    );
  return config;
}

export const atMindsZone = (config: Pick<MindConfig, "zones">, email: string) =>
  zoneOfMailAddress(config, email.trim()) !== null;

export const isOwner = (
  config: Pick<MindConfig, "ownerEmails" | "ownerEmailPatterns">,
  email: string,
) => isOwnerEmail(config, email);

export const isOwnerByPattern = (
  config: Pick<MindConfig, "ownerEmails" | "ownerEmailPatterns">,
  email: string,
) => !config.ownerEmails.includes(email.trim().toLowerCase()) && isOwnerEmail(config, email);

export const tokenAudiencesOf = (config: Pick<MindConfig, "controlPlaneHostname" | "topology">) => [
  mindApiUrlOf(config.controlPlaneHostname),
  mindMcpUrlOf(config.controlPlaneHostname),
  ...(config.topology === "external-mind-connects-into-cloudflare-boundary"
    ? [mindProvideConnectResourceOf(config.controlPlaneHostname)]
    : []),
];
