import { mindMcpUrlOf, mindProvideConnectResourceOf } from "iterate/mind-api";
import { clientTile, shownLogoOf } from "./client-mark.ts";
import { configOf, type Env } from "./env.ts";
import { type ClientWithAccess, identityResourceOf, type SignIn } from "./oauth.ts";
import { text } from "./util.ts";

export type Ends = { signIn: string } | { client: string };

export function clientsWithAccess(
  env: Env,
  clients: ClientWithAccess[],
  end: (ends: Ends, button: string, label: string) => string,
  whose?: string,
): string {
  const now = Date.now();
  return clients.map((client) => clientRow(env, client, end, now, whose)).join("");
}

export function logoOriginsOf(clients: ClientWithAccess[]): string | undefined {
  const origins = new Set(
    clients.flatMap((client) => {
      const logo = shownLogoOf(client);
      return logo ? [logo.origin] : [];
    }),
  );
  return origins.size ? [...origins].join(" ") : undefined;
}

export function endsOf(form: FormData | null): Ends | null {
  const [signIn, client] = [form?.get("signIn"), form?.get("client")];
  if (typeof signIn === "string" && signIn) return { signIn };
  return typeof client === "string" && client ? { client } : null;
}

export const endFields = (ends: Ends) =>
  "signIn" in ends
    ? `<input type="hidden" name="signIn" value="${text(ends.signIn)}">`
    : `<input type="hidden" name="client" value="${text(ends.client)}">`;

export function pastTimeTag(atMs: number, now: number): string {
  return timeTag(atMs, pastLabel(atMs, now));
}

function clientRow(
  env: Env,
  client: ClientWithAccess,
  end: (ends: Ends, button: string, label: string) => string,
  now: number,
  whose?: string,
): string {
  const name = nameOf(client);
  const ofWhom = whose ? ` of ${whose}` : "";
  const origin = clientOriginWords(client);
  const summaries = client.signIns.map((signIn) => signInReachParts(env, signIn));
  const uniqueKeys = [...new Set(summaries.map((item) => item.key))];
  const sharedReach = uniqueKeys.length === 1 ? summaries[0]! : null;

  if (client.signIns.length === 1) {
    const [only] = client.signIns;
    const reach = summaries[0]!;
    return `<li class="access" data-client="${text(client.clientId)}" data-access="${text(only!.id)}">
      ${tileOf(client)}
      <div class="row-title"><strong>${text(name)}</strong>${whose ? ` <span class="muted">of ${text(whose)}</span>` : ""}</div>
      <div class="row-meta">
        <div class="meta-line"><div class="meta-track">${metaLine(reach.badges, [reach.target, origin])}</div></div>
        <div class="meta-line"><div class="meta-track">${metaItems(timesOf(only!, now))}</div></div>
      </div>
      ${end({ signIn: only!.id }, "Revoke", `Revoke ${name}${ofWhom}`)}
    </li>`;
  }

  const latestMs = Math.max(
    ...client.signIns.map((signIn) => (signIn.renewedAt ?? signIn.createdAt) * 1000),
  );
  const summaryLine = sharedReach
    ? metaLine(sharedReach.badges, [
        sharedReach.target,
        origin,
        `Latest ${pastTimeTag(latestMs, now)}`,
      ])
    : metaItems([origin, `Latest ${pastTimeTag(latestMs, now)}`]);
  const items = client.signIns
    .map((signIn, index) => {
      const reach = summaries[index]!;
      const line = sharedReach
        ? metaItems(timesOf(signIn, now))
        : metaLine(reach.badges, [reach.target, ...timesOf(signIn, now)]);
      const started = pastLabel(signIn.createdAt * 1000, now);
      return `<li data-access="${text(signIn.id)}">
            <span class="meta-line"><span class="meta-track">${line}</span></span>
            ${end({ signIn: signIn.id }, "Revoke", `Revoke ${name} sign-in from ${started}${ofWhom}`)}
          </li>`;
    })
    .join("");

  return `<li class="access" data-client="${text(client.clientId)}">
      ${tileOf(client)}
      <div class="row-title"><strong>${text(name)}</strong>${whose ? ` <span class="muted">of ${text(whose)}</span>` : ""}</div>
      <div class="row-meta">
        <div class="meta-line"><div class="meta-track">${summaryLine}</div></div>
      </div>
      ${end({ client: client.clientId }, `Revoke all ${client.signIns.length}`, `Revoke all ${client.signIns.length} sign-ins of ${name}${ofWhom}`)}
      <details class="access-details">
        <summary>${client.signIns.length} sign-ins</summary>
        <ul class="access-sessions">${items}</ul>
      </details>
    </li>`;
}

const metaItems = (parts: string[]) =>
  parts
    .filter(Boolean)
    .map((part) => `<span class="meta-item">${part}</span>`)
    .join(" ");

const metaLine = (badges: string, parts: string[]) =>
  [badges, metaItems(parts)].filter(Boolean).join(" ");

const nameOf = (client: ClientWithAccess) => client.name || "An app";

const tileOf = (client: ClientWithAccess) =>
  clientTile(
    {
      name: nameOf(client),
      redirectUri: client.redirectUri || "",
      redirectHost: client.goesTo || "",
      logoUri: client.logoUri,
      gadgetPhoto: client.gadgetPhoto,
      clientDomain: client.clientDomain,
    },
    { small: true },
  );

function clientOriginWords(client: ClientWithAccess): string {
  if (client.device) return "Device sign-in";
  return client.goesTo ? `goes to ${text(client.goesTo)}` : "";
}

const SCOPE_LABELS: Record<string, { label: string; strong: boolean }> = {
  iterate: { label: "Whole mind", strong: true },
  identity: { label: "Identity only", strong: false },
};

function signInReachParts(env: Env, signIn: SignIn) {
  const badges = signIn.scopes
    .map((scope) => {
      const known = SCOPE_LABELS[scope];
      if (!known) return `<span class="badge">${text(scope)}</span>`;
      return `<span class="badge${known.strong ? " badge-strong" : ""}">${known.label}</span>`;
    })
    .join(" ");
  const rawTarget = reachTargetOf(env, signIn);
  return { key: `${signIn.scopes.join(",")}|${rawTarget}`, badges, target: text(rawTarget) };
}

function reachTargetOf(env: Env, signIn: SignIn): string {
  const config = configOf(env);
  const { resource } = signIn;
  if (!resource) return "Mind & pages";
  if (resource === mindMcpUrlOf(config.controlPlaneHostname)) return "MCP";
  if (resource === mindProvideConnectResourceOf(config.controlPlaneHostname))
    return "Hands in this mind";
  const host = identityResourceOf(config, resource);
  if (!host) return new URL(resource).pathname;
  const { pathname } = new URL(resource);
  return pathname.length > 1 ? `${new URL(host).host}${pathname}` : new URL(host).host;
}

function timesOf(signIn: SignIn, now: number): string[] {
  const createdMs = signIn.createdAt * 1000;
  if (signIn.until) {
    return [
      `Since ${pastTimeTag(createdMs, now)}`,
      `until ${untilTimeTag(signIn.until, now)}`,
      "no renewal",
    ];
  }
  if (!signIn.endsAt) return [`Since ${pastTimeTag(createdMs, now)}`];
  const endsMs = signIn.endsAt * 1000;
  if (!signIn.renews) {
    return [`Signed in ${pastTimeTag(createdMs, now)}`, `ends ${futureTimeTag(endsMs, now)}`];
  }
  const parts = signIn.renewedAt
    ? [`Used ${pastTimeTag(signIn.renewedAt * 1000, now)}`, `since ${pastTimeTag(createdMs, now)}`]
    : [`Since ${pastTimeTag(createdMs, now)}`];
  parts.push(`ends ${futureTimeTag(endsMs, now)} if idle`);
  return parts;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function shortDate(atMs: number, now: number): string {
  const date = new Date(atMs);
  const day = date.getUTCDate();
  const month = MONTHS[date.getUTCMonth()]!;
  const year = date.getUTCFullYear();
  return year === new Date(now).getUTCFullYear() ? `${day} ${month}` : `${day} ${month} ${year}`;
}

function pastLabel(atMs: number, now: number): string {
  const diff = now - atMs;
  if (diff >= 0 && diff < 60_000) return "just now";
  if (diff >= 60_000 && diff < 3_600_000) return `${Math.floor(diff / 60_000)} m ago`;
  if (diff >= 3_600_000 && diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  if (diff >= 86_400_000 && diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} d ago`;
  return shortDate(atMs, now);
}

function futureLabel(atMs: number, now: number): string {
  const diff = atMs - now;
  if (diff > 0 && diff < 60_000) return "in <1 m";
  if (diff >= 60_000 && diff < 3_600_000) return `in ${Math.ceil(diff / 60_000)} m`;
  if (diff >= 3_600_000 && diff < 86_400_000) return `in ${Math.round(diff / 3_600_000)} h`;
  return shortDate(atMs, now);
}

function untilTimeTag(untilMs: number, now: number): string {
  const diff = untilMs - now;
  if (diff > 0 && diff < 86_400_000) return timeTag(untilMs, futureLabel(untilMs, now));
  const clock = new Date(untilMs).toISOString().slice(11, 16);
  return timeTag(untilMs, `${shortDate(untilMs, now)}, ${clock} UTC`);
}

const futureTimeTag = (atMs: number, now: number) => timeTag(atMs, futureLabel(atMs, now));

function timeTag(atMs: number, label: string): string {
  const iso = new Date(atMs).toISOString().replace(".000Z", "Z");
  const utc = `${new Date(atMs).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `<time datetime="${iso}" title="${utc}">${text(label)}</time>`;
}
