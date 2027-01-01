import { EGRESS_GATEWAY_KEY_NAME } from "iterate/mind-api";
import { type MindConfig, controlPlaneOriginOf, zoneOf } from "iterate/mind-config";

export function honouredNext(
  next: string | null,
  config: Pick<MindConfig, "controlPlaneHostname" | "zones">,
): string | null {
  if (!next || !URL.canParse(next, controlPlaneOriginOf(config))) return null;
  const url = new URL(next, controlPlaneOriginOf(config));
  const own = url.hostname === config.controlPlaneHostname || zoneOf(config, url.hostname) !== null;
  if (url.protocol !== "https:" || url.port || url.username || url.password || !own) return null;
  return url.href;
}

export const canonicalPath = (path: string) =>
  path.startsWith("/") &&
  (path === "/" ||
    path
      .split("/")
      .slice(1)
      .every((segment) => segment && segment !== "." && segment !== ".."));

// By whole segments, so `/smoke` never reaches `/smokey`.
export const underPaths = (path: string, paths: readonly string[] | undefined) =>
  !paths ||
  paths.some((prefix) => {
    const root = prefix.replace(/\/+$/, "");
    return path === root || path.startsWith(`${root}/`);
  });

const SERVICE_PATHS_ROOT = "/integrations/";

export type ServiceKeyRequest = {
  actor: string;
  label: string;
  publicKey: string;
  paths: string[];
  provide?: string;
};

const CAPABILITY_NAME = /^[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)*$/;

const PLATFORM_NAMES = new Set([
  ...["builtins", "config", "whoami", "fetchRoutes", "append", "appendOffsets", "schedules"],
  ...["readEvents", "waitForEvent", "cd", "fetch", "rpcStubs", "rewriteRules", "facets", "abort"],
  ...["subscriptions", "processors", "workers", "run", "newVersion"],
  ...["connectToOpenApi", "connectToCapnweb", "connectToMcp", "repos", "workspaces", "sandboxes", "container"],
  ...["files", "kv", "ai", "cfArtifacts", "r2", "secrets", "approvals", "browser", "images", "git"],
  ...["email", "integrations", "url", "webhooks", "tickets", "minds", "telemetry", "platformHook"],
  "agents",
  EGRESS_GATEWAY_KEY_NAME,
]);

// `actor` allows no `_`, so it is never a user's id, `user_…`.
export function serviceKeyRequestOf(
  fields: URLSearchParams | FormData,
): ServiceKeyRequest | { refused: string } {
  const field = (name: string) => String(fields.get(name) || "").trim();
  const actor = field("actor");
  const label = field("label");
  const publicKey = field("publicKey");
  const paths = field("paths")
    .split(",")
    .map((prefix) => prefix.trim())
    .filter(Boolean);
  const provide = field("provide");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(actor))
    return { refused: "The service's name must be lowercase letters, digits and hyphens." };
  if (!label || label.length > 100) return { refused: "The service must give a short name." };
  if (!/^[A-Za-z0-9_-]+$/.test(publicKey)) return { refused: "The service sent no public key." };
  if (
    !paths.every(
      (prefix) =>
        prefix.startsWith(SERVICE_PATHS_ROOT) && canonicalPath(prefix.replace(/\/+$/, "")),
    )
  )
    return { refused: `The service may add events under ${SERVICE_PATHS_ROOT} alone.` };
  if (provide && (provide.length > 100 || !CAPABILITY_NAME.test(provide)))
    return {
      refused:
        "The service may lend one capability, named in letters and digits (whatsapp, whatsapp.jonas).",
    };
  const lent = provide.split(".")[0] || "";
  if (PLATFORM_NAMES.has(lent))
    return {
      refused: `The service may not lend itx.${lent}: that name is this mind's own. A service lends under a name of its own.`,
    };
  // a key that may do nothing is a mistake in the link, never a wish
  if (!paths.length && !provide)
    return {
      refused: `The service must name what it asks for: a capability to lend (provide), or where under ${SERVICE_PATHS_ROOT} it adds events (paths).`,
    };
  return provide ? { actor, label, publicKey, paths, provide } : { actor, label, publicKey, paths };
}

export function enrolPayloadOf(key: string, ask: ServiceKeyRequest) {
  return {
    key,
    actor: ask.actor,
    label: ask.label,
    paths: ask.paths,
    provide: ask.provide || null,
  };
}

export function allowsExactly(
  payload: Record<string, unknown>,
  key: string,
  ask: ServiceKeyRequest,
) {
  const asked = enrolPayloadOf(key, ask);
  return (
    payload.key === asked.key &&
    payload.actor === asked.actor &&
    payload.label === asked.label &&
    JSON.stringify(payload.paths) === JSON.stringify(asked.paths) &&
    (payload.provide || null) === asked.provide
  );
}

export type StatementPart = { text: string; from?: "checked" | "link" | "you" };

export type StatementRow = {
  label: string;
  value: StatementPart[];
  note?: StatementPart[];
  help?: string;
};

export function statementRows(
  ask: ServiceKeyRequest,
  facts: { mind: string; key: string; person: string },
): StatementRow[] {
  const checked = (text: string): StatementPart => ({ text, from: "checked" });
  const link = (text: string): StatementPart => ({ text, from: "link" });
  const lent = ask.provide && checked(`itx.${ask.provide}`);
  const named = link(ask.actor);
  return [
    {
      label: "Key",
      value: [checked(facts.key.slice(0, 8))],
      help: "The start of the key's fingerprint. Its holder keeps the private half and signs with it. This mind keeps the public half and checks each signature with it.",
    },
    {
      label: "Belongs to",
      value: [link(`“${ask.label}”`)],
      note: [{ text: "The link says so." }],
    },
    ...(lent
      ? [
          {
            label: "Lends its functions as",
            value: [lent],
            note: [
              {
                text: "This mind's agents call them, so the key's holder sees what they send. If ",
              },
              lent,
              { text: " is lent now, the key's holder takes it when that lend ends." },
            ],
          },
        ]
      : []),
    ...(ask.paths.length
      ? [
          {
            label: "Adds events at",
            value: [...listOf(ask.paths.map(checked)), { text: " and below" }],
            note: [{ text: "Its events show the name " }, named, { text: " and this key." }],
          },
        ]
      : []),
    { label: "In the mind", value: [checked(facts.mind)] },
    { label: "Allowed by", value: [{ text: facts.person, from: "you" as const }] },
    {
      label: "Until",
      value: [{ text: "a member removes it" }],
      help: "Any member can remove the key on the page Your keys.",
    },
  ];
}

function listOf(items: StatementPart[]): StatementPart[] {
  return items.flatMap((item, index) =>
    index === 0 ? [item] : [{ text: index === items.length - 1 ? " and " : ", " }, item],
  );
}

export type LendingKey = { id: string; label: string; provide: string; added_at: number };

export function otherKeyLending(
  lending: readonly LendingKey[],
  key: string,
  provide: string | undefined,
): LendingKey | null {
  return lending.find((held) => held.provide === provide && held.id !== key) ?? null;
}

export function scopePlainly({ paths, provide }: Pick<ServiceKeyRequest, "paths" | "provide">) {
  const places = paths.length === 1 ? "one place" : `${paths.length} places`;
  const can = [
    provide && "offer its functions to this mind's agents",
    paths.length > 0 && `send messages to ${places} in this mind`,
  ]
    .filter(Boolean)
    .join(", and ");
  const cannot = provide
    ? "It cannot approve requests, and it reads only what the agents send it."
    : "It cannot read anything, approve requests or reach an agent.";
  return `Whoever holds this key can ${can}. ${cannot}`;
}

export function scopeInWords({ paths, provide }: Pick<ServiceKeyRequest, "paths" | "provide">) {
  return [
    provide && `lend its functions to this mind as itx.${provide}`,
    paths.length > 0 && `add events at ${paths.join(", ")} and below`,
  ]
    .filter(Boolean)
    .join(", and ");
}
