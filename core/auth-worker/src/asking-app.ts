import { APP_DESCRIPTION_PATH, AppDescription } from "iterate/app-description";
import { domainOfOwnerEmailPattern, isOwnerEmail } from "iterate/mind-config";
import { reportIssue } from "iterate/lib";
import type { SignInMethod } from "iterate/principal";
import { admitted } from "./device/limits.ts";
import { configOf, type Env, issuerOf } from "./env.ts";
import {
  AUTHORIZE_ENDPOINT,
  hostCallbackOf,
  keptHostClientOf,
  knownResourceOf,
  mindHostResourceOf,
  oauthHelpers,
} from "./oauth.ts";
import { initialsOf, text } from "./util.ts";

export type AskingApp = {
  host: string;
  origin: string;
  name: string;
  icon: string | null;
  members: boolean;
  signIn: SignInMethod[];
  allowedEmails: AllowedEmails | null;
};

const CONTROL_PLANE_SIGN_IN: SignInMethod[] = ["passkey"];

export async function signInOf(
  env: Env,
  next: string,
): Promise<{
  app: AskingApp | null;
  methods: SignInMethod[];
  mailedCode: Pick<AskingApp, "name" | "allowedEmails"> | null;
} | null> {
  const authorization = hostAuthorizationIn(env, next);
  if (!authorization) return { app: null, methods: CONTROL_PLANE_SIGN_IN, mailedCode: null };
  const app = await appOf(env, authorization.origin);
  if (!app) return null;
  return {
    app: (await isOwnSignIn(env, authorization)) ? app : null,
    methods: app.signIn,
    mailedCode: app,
  };
}

export async function askingAppOf(env: Env, next: string): Promise<AskingApp | null> {
  const authorization = hostAuthorizationIn(env, next);
  if (!authorization || !(await isOwnSignIn(env, authorization))) return null;
  return appOf(env, authorization.origin);
}

export const appTakes = (
  app: Pick<AskingApp, "signIn" | "allowedEmails">,
  session: { method: SignInMethod; email: string },
) =>
  session.method === "passkey" ||
  (app.signIn.includes(session.method) &&
    (session.method !== "email" || takesAddress(app, session.email)));

export type AllowedEmails = { emails: string[]; patterns: string[] };

export const takesAddress = (app: Pick<AskingApp, "allowedEmails">, email: string) =>
  !app.allowedEmails ||
  isOwnerEmail(
    { ownerEmails: app.allowedEmails.emails, ownerEmailPatterns: app.allowedEmails.patterns },
    email,
  );

function hostAuthorizationIn(env: Env, next: string) {
  const issuer = issuerOf(env);
  if (!URL.canParse(next, issuer)) return null;
  const url = new URL(next, issuer);
  if (url.origin !== issuer || url.pathname !== AUTHORIZE_ENDPOINT) return null;
  const asked = url.searchParams.get("resource");
  const origin = asked && mindHostResourceOf(configOf(env), knownResourceOf(env, asked));
  return origin ? { origin, parameters: url.searchParams } : null;
}

async function isOwnSignIn(
  env: Env,
  { origin, parameters }: { origin: string; parameters: URLSearchParams },
) {
  if (parameters.get("redirect_uri") !== hostCallbackOf(origin)) return false;
  const client = await keptHostClientOf(env, new URL(origin).host);
  return Boolean(client) && client === parameters.get("client_id");
}

export async function appOf(env: Env, origin: string): Promise<AskingApp | null> {
  const { host } = new URL(origin);
  const key = `iterate-app-description:${host}`;
  let kept = inThisShape(await env.OAUTH_KV.get<Kept & DomainsRow>(key, "json"));
  if (
    !kept &&
    !(await keptHostClientOf(env, host)) &&
    !(await admitted(env, "host-client", new Request(origin)))
  )
    return null;
  if (!kept || kept.askAfter <= Date.now()) {
    const document = `${origin}${APP_DESCRIPTION_PATH}`;
    const heard = await fetch(document, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(2000),
    })
      .then(async (answer) => {
        // a 5xx, and a 4xx that says "not now" (408, 425, 429), are no answer
        if (answer.status >= 500 || [408, 425, 429].includes(answer.status)) return null;
        return saidIn(answer.status === 200 ? await answer.text() : "", document);
      })
      .catch(() => null);
    kept = heard
      ? // "nothing" is kept too: an app with no description is not asked at each page
        { ...heard, askAfter: Date.now() + 5 * 60_000 }
      : // no word of the app: it is what it last said, or `UNHEARD`, and is asked again after a
        // minute
        { ...(kept || UNHEARD), askAfter: Date.now() + 60_000 };
    await env.OAUTH_KV.put(key, JSON.stringify(kept), { expirationTtl: 24 * 3600 }).catch((error) =>
      reportIssue("asking-app.not-kept", error, { host }),
    );
    if (heard)
      await keepOnClient(env, origin, { name: kept.name || host, icon: kept.icon }).catch((error) =>
        reportIssue("asking-app.client-not-kept", error, { host }),
      );
  }
  return {
    host,
    origin,
    name: kept.name || host,
    icon: kept.icon,
    members: kept.members,
    signIn: kept.signIn,
    allowedEmails: kept.allowedEmails,
  };
}

type DomainsRow = { emailDomains?: string[] | null; allowedEmails?: AllowedEmails | null };

function inThisShape(row: (Kept & DomainsRow) | null): Kept | null {
  if (!row) return null;
  const { emailDomains, ...kept } = row;
  if (kept.allowedEmails || !emailDomains)
    return { ...kept, allowedEmails: kept.allowedEmails || null };
  return {
    ...kept,
    allowedEmails: { emails: [], patterns: emailDomains.map((domain) => `*@${domain}`) },
  };
}

type Kept = typeof NOTHING & { askAfter: number };

async function keepOnClient(env: Env, origin: string, said: { name: string; icon: string | null }) {
  const clientId = await keptHostClientOf(env, new URL(origin).host);
  if (!clientId) return;
  const helpers = oauthHelpers(env, origin);
  const client = await helpers.lookupClient(clientId);
  if (!client || (client.clientName === said.name && (client.logoUri || null) === said.icon))
    return;
  await helpers.updateClient(clientId, { clientName: said.name, logoUri: said.icon || undefined });
}

const NOTHING: {
  name: string | null;
  icon: string | null;
  members: boolean;
  signIn: SignInMethod[];
  allowedEmails: AllowedEmails | null;
} = { name: null, icon: null, members: false, signIn: ["email", "passkey"], allowedEmails: null };

const UNHEARD: typeof NOTHING = { ...NOTHING, signIn: ["passkey"] };

export function saidIn(descriptionText: string, descriptionUrl: string): typeof NOTHING | null {
  const unread = descriptionText.trimStart().startsWith("{") ? null : NOTHING;
  if (!descriptionText) return NOTHING;
  if (descriptionText.length > 20_000) return unread;
  let json: unknown;
  try {
    json = JSON.parse(descriptionText);
  } catch {
    return unread;
  }
  if (typeof json !== "object" || !json || Array.isArray(json)) return NOTHING;
  // Reject legacy emailDomains so an unrecognized restriction never fails open.
  if ("emailDomains" in json) return null;
  const parsed = AppDescription.safeParse(json);
  if (!parsed.success) return null;
  const name = parsed.data.name
    // a name is one line of text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .trim()
    .slice(0, 60);
  const { origin } = new URL(descriptionUrl);
  const icon = parsed.data.icon ? new URL(parsed.data.icon, descriptionUrl) : null;
  const members = parsed.data.for === "members";
  const { allowedEmails, allowedEmailPatterns } = parsed.data;
  return {
    name: name || null,
    // a path that begins `//` names another host: an icon is the app's own origin's alone
    icon: icon?.protocol === "https:" && icon.origin === origin ? icon.href : null,
    members,
    signIn: [
      ...new Set<SignInMethod>(parsed.data.signIn || (members ? ["passkey"] : NOTHING.signIn)),
    ],
    allowedEmails:
      allowedEmails || allowedEmailPatterns
        ? {
            emails: [...new Set(allowedEmails || [])],
            patterns: [...new Set(allowedEmailPatterns || [])],
          }
        : null,
  };
}

export function allowedEmailsWords(app: Pick<AskingApp, "name" | "allowedEmails">): string {
  if (!app.allowedEmails) return "";
  const { emails, patterns } = app.allowedEmails;
  const domains = new Intl.ListFormat("en", { type: "disjunction" }).format(
    patterns.map(domainOfOwnerEmailPattern),
  );
  if (!patterns.length) return `${app.name} takes only the addresses that it names.`;
  return emails.length
    ? `${app.name} takes an address at ${domains}, and the addresses that it names, only.`
    : `${app.name} takes an address at ${domains} only.`;
}

export function appTile(
  app: Pick<AskingApp, "name" | "icon">,
  { small = false }: { small?: boolean } = {},
): string {
  const tile = small ? "tile small" : "tile";
  if (app.icon)
    return `<div class="${tile}" data-app-mark="icon"><img src="${text(app.icon)}" alt="" referrerpolicy="no-referrer"></div>`;
  return `<div class="${tile}" data-app-mark="initials">${text(initialsOf(app.name))}</div>`;
}
