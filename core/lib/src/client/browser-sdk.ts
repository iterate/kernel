// Minimal kernel Layer-0 browser SDK (`https://iterate.<domain>/sdk.js`).
import * as capnweb from "capnweb";
import { binaryWritesProtocol, deviceWebSocketTransport } from "../../vendor/capnweb/device-websocket.mjs";
import type { GoldenTicket } from "../api.ts";
import { ANONYMOUS_SESSION_PATH, TICKET_REDEEM_PATH } from "../mind-ingress.ts";
import {
  createReconnectingRpcSession,
  ITX_SESSION,
  itxSessionOf,
  type ConnectionSnapshot,
  type ReconnectingRpcController,
} from "./reconnecting-rpc.ts";

export * from "./reconnecting-rpc.ts";
export { capnweb };
export { RpcTarget, RpcStub, newMessagePortRpcSession, newWebSocketRpcSession } from "capnweb";
const { RpcTarget, RpcStub, newMessagePortRpcSession, newWebSocketRpcSession } = capnweb;

function inferSdkUrls() {
  try {
    const raw = typeof import.meta?.url === "string" ? import.meta.url : "";
    if (/^https?:/i.test(raw)) {
      const u = new URL(raw);
      return { sdkOrigin: u.origin, sdkModuleUrl: u.href, apiWsUrl: `${u.origin.replace(/^http/i, "ws")}/api` };
    }
  } catch {}
  return { sdkOrigin: "", sdkModuleUrl: "", apiWsUrl: "" };
}

export const { sdkOrigin, sdkModuleUrl, apiWsUrl } = inferSdkUrls();

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type LocationLike = {
  href: string; origin: string; pathname: string; search: string; hash: string;
  hostname?: string; protocol?: string; host?: string; assign(url: string): void;
};
type HistoryLike = { replaceState(data: unknown, unused: string, url?: string | URL | null): void };
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type AnyRecord = Record<string, unknown>;

export interface GuestProfile { userId: string; name: string; method: "guest"; ticket: GoldenTicket; }
export interface AnonymousProfile { userId: string; email: ""; name: string; method: "anonymous"; }
export interface AnonymousSessionOptions {
  controlPlaneOrigin?: string;
  storage?: StorageLike | null;
  sessionStore?: StorageLike | null;
  locationObj?: LocationLike;
  fetchImpl?: FetchLike;
}
export interface TicketOptions { controlPlaneOrigin?: string; sessionStore?: StorageLike | null; locationObj?: LocationLike; }
export interface RedeemTicketOptions extends TicketOptions { binaryWrites?: boolean; name?: string; fetchImpl?: FetchLike; }
export interface UserInfo {
  sub: string; userId: string; name: string; email?: string; member: boolean; method: string;
  mind?: { id: string; hostname: string; userId: string }; resource: string; expiresAt: number;
}
export interface EnsureTokenOptions {
  controlPlaneOrigin?: string; resource?: string; scope?: string; clientName?: string;
  redirectUri?: string; returnTo?: string; prompt?: "login" | "select_account"; interactive?: boolean;
  storage?: StorageLike | null; flowStorage?: StorageLike | null; fetchImpl?: FetchLike;
  locationObj?: LocationLike; historyObj?: HistoryLike;
}
export type SignInOptions = Omit<EnsureTokenOptions, "interactive" | "historyObj">;
export interface EnterOptions {
  /** Send write(Uint8Array) as binary frames on the existing authenticated socket. */
  binaryWrites?: boolean;
  controlPlaneOrigin?: string; path?: string; ticket?: string;
  autoSignIn?: "always" | "cookie" | "never";
  beforeRedeem?: (info: { ticket: string; initialName: string }) => Promise<AnyRecord> | AnyRecord;
  onSwitchAccount?: () => void;
}

type StoredToken = {
  access_token?: string; refresh_token?: string; client_id?: string;
  expires_at?: number; resource?: string; scope?: string;
};
type StoredFlow = {
  clientId?: string; redirectUri?: string; tokenEndpoint?: string; verifier?: string;
  state?: string; resource?: string; scope?: string; returnTo?: string;
};
type StoredTicketSession = { access_token: string; expires_at: number; guest: GuestProfile };
type StoredAnonymousSession = { access_token: string; expires_at: number; browserId: string; person: AnonymousProfile };
type ConnectOpts = {
  binaryWrites?: boolean;
  token?: string; url?: string;
  resolveToken?: () => Promise<string | undefined>;
  onAuthEnded?: (info: { code?: number; reason?: string }) => boolean | Promise<boolean>;
};

const defaultLoc = () => (typeof location !== "undefined" ? (location as unknown as LocationLike) : undefined);
const defaultHist = () => (typeof history !== "undefined" ? (history as unknown as HistoryLike) : undefined);
const safeStore = (get: () => Storage | undefined): StorageLike | null => { try { return get() ?? null; } catch { return null; } };
const defaultLocal = () => safeStore(() => (typeof localStorage !== "undefined" ? localStorage : undefined));
const defaultSession = () => safeStore(() => (typeof sessionStorage !== "undefined" ? sessionStorage : undefined));

const pageOriginOf = (loc?: LocationLike) =>
  !loc ? "" : loc.origin && loc.origin !== "null" ? loc.origin : loc.protocol && loc.host && /^https?:$/i.test(loc.protocol) ? `${loc.protocol}//${loc.host}` : "";

const base64url = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const readJson = <T = AnyRecord>(s: StorageLike | null | undefined, key: string): T | null => {
  try { const raw = s?.getItem(key); return raw ? (JSON.parse(raw) as T) : null; } catch { return null; }
};
const writeJson = (s: StorageLike | null | undefined, key: string, val: unknown) => {
  try { if (val == null) s?.removeItem(key); else s?.setItem(key, JSON.stringify(val)); } catch {}
};

const cleanOriginOf = (origin?: string) => {
  const chosen = (origin || sdkOrigin || "").replace(/\/+$/, "");
  if (!chosen) throw new Error("controlPlaneOrigin is required");
  return chosen;
};

const defaultApiWsUrl = (loc?: { hostname?: string; protocol?: string }) => {
  if (apiWsUrl) return apiWsUrl;
  const host = loc?.hostname || "", parts = host.split("."), proto = loc?.protocol === "http:" ? "ws:" : "wss:";
  return parts.length >= 2 ? `${proto}//iterate.${parts.slice(-2).join(".")}/api` : `${proto}//${host || "localhost"}/api`;
};

const tokenKey = (cp: string, res: string) => (res === `${cp}/api` ? `iterate:api-token:${cp}` : `iterate:token:${cp}:${res}`);
const flowKey = (cp: string, res: string) => `iterate:oauth-flow:${cp}:${res}`;
const ticketKey = (cp: string, page: string) => `iterate:ticket:${cp}:${page}`;
const isApiToken = (cp: string, res: string, scope?: string) => scope === "iterate" || res === `${cp}/api`;

const envOf = (o: EnsureTokenOptions = {}) => {
  const loc = o.locationObj ?? defaultLoc();
  return {
    storage: o.storage === undefined ? defaultLocal() : o.storage,
    flowStorage: o.flowStorage === undefined ? defaultSession() : o.flowStorage,
    fetchImpl: o.fetchImpl ?? globalThis.fetch.bind(globalThis),
    loc,
    hist: o.historyObj ?? defaultHist(),
  };
};

// Whole-mind `iterate`-scope tokens live in memory + sessionStorage ONLY (never localStorage): the tab's sign-in,
// which its refresh_token renews while the tab lives. The mind asks again at each renewal whether it is a member.
const memoryApiTokens = new Map<string, StoredToken>();

function readStoredToken(cp: string, res: string, storage: StorageLike | null, flowStorage: StorageLike | null, scope?: string): StoredToken | null {
  const key = tokenKey(cp, res);
  if (!isApiToken(cp, res, scope)) return readJson<StoredToken>(storage, key);
  const inMem = memoryApiTokens.get(key);
  if (inMem) return inMem;
  const fromSession = readJson<StoredToken>(flowStorage, key);
  if (fromSession) memoryApiTokens.set(key, fromSession);
  return fromSession;
}

function writeStoredToken(cp: string, res: string, val: StoredToken | null, storage: StorageLike | null, flowStorage: StorageLike | null, scope?: string) {
  const key = tokenKey(cp, res);
  if (!isApiToken(cp, res, scope)) { writeJson(storage, key, val); return; }
  writeJson(storage, key, null);
  if (val == null) memoryApiTokens.delete(key);
  else memoryApiTokens.set(key, val);
  writeJson(flowStorage, key, val);
}

const ticketSlot = (opts: TicketOptions = {}, requireOrigin = false) => {
  const cp = requireOrigin ? cleanOriginOf(opts.controlPlaneOrigin) : (opts.controlPlaneOrigin || sdkOrigin || "").replace(/\/+$/, "");
  return {
    cp,
    store: opts.sessionStore === undefined ? defaultSession() : opts.sessionStore,
    key: cp ? ticketKey(cp, pageOriginOf(opts.locationObj ?? defaultLoc())) : "",
  };
};

function readStoredTicketSession(opts: TicketOptions = {}): StoredTicketSession | null {
  const { store, key } = ticketSlot(opts);
  if (!key) return null;
  const stored = readJson<StoredTicketSession>(store, key);
  if (!stored?.access_token || !stored.guest || Number(stored.expires_at) <= Date.now() + 5_000) {
    if (stored) writeJson(store, key, null);
    return null;
  }
  return stored;
}

async function exchangeTicket(ticket: string, opts: RedeemTicketOptions = {}) {
  if (typeof ticket !== "string" || !ticket.trim()) throw new Error("ticket is required");
  const { cp: cleanOrigin, store, key } = ticketSlot(opts, true);
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const res = await fetchImpl(`${cleanOrigin}${TICKET_REDEEM_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket: ticket.trim(), ...(opts.name !== undefined && { name: opts.name }) }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Ticket redemption failed (${res.status})`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number; guest?: GuestProfile };
  if (!data?.access_token || !data?.guest) throw new Error("Ticket redemption response missing access_token or guest");
  const expires_at = Date.now() + Math.max(1, Number(data.expires_in) || 3600) * 1000;
  writeJson(store, key, { access_token: data.access_token, expires_at, guest: data.guest } satisfies StoredTicketSession);
  return { access_token: data.access_token, expires_at, guest: data.guest, cleanOrigin };
}

export const guest = (opts: TicketOptions = {}): GuestProfile | null => readStoredTicketSession(opts)?.guest ?? null;

export function clearTicket(opts: TicketOptions = {}): { ok: true } {
  const { store, key } = ticketSlot(opts);
  if (key) writeJson(store, key, null);
  return { ok: true };
}

export async function redeemTicket(ticket: string, opts: RedeemTicketOptions = {}): Promise<{ guest: GuestProfile; mind: unknown }> {
  const g = globalThis as unknown as { iterate?: { redeemTicket?: (t: string, o?: RedeemTicketOptions) => Promise<{ guest: GuestProfile; mind: unknown }> } };
  if (typeof g.iterate?.redeemTicket === "function" && !opts.fetchImpl && !opts.sessionStore && !opts.locationObj) {
    return await g.iterate.redeemTicket(ticket, opts);
  }
  const exchanged = await exchangeTicket(ticket, opts);
  return { guest: exchanged.guest, mind: null };
}

const BROWSER_ID_KEY = "iterate:browser-id";
const HEX_ID = /^[a-f0-9]{16,32}$/i;

function randomBrowserId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function getBrowserId(storage: StorageLike | null = defaultLocal()): string {
  try {
    const existing = storage?.getItem(BROWSER_ID_KEY);
    if (existing && HEX_ID.test(existing)) return existing.toLowerCase();
  } catch {}
  const created = randomBrowserId();
  try { storage?.setItem(BROWSER_ID_KEY, created); } catch {}
  return created;
}

function rotateBrowserId(storage: StorageLike | null = defaultLocal()): void {
  try { storage?.removeItem(BROWSER_ID_KEY); } catch {}
}

function anonymousSlot(opts: AnonymousSessionOptions = {}, requireOrigin = false) {
  const cp = requireOrigin ? cleanOriginOf(opts.controlPlaneOrigin) : (opts.controlPlaneOrigin || sdkOrigin || "").replace(/\/+$/, "");
  const pageOrigin = pageOriginOf(opts.locationObj ?? defaultLoc());
  const store = opts.sessionStore !== undefined ? opts.sessionStore : defaultSession();
  return { cp, store, key: cp && pageOrigin ? `iterate:anon:${cp}:${pageOrigin}` : "" };
}

async function exchangeAnonymousSession(opts: AnonymousSessionOptions = {}) {
  const { cp: cleanOrigin, store, key } = anonymousSlot(opts, true);
  const storage = opts.storage !== undefined ? opts.storage : defaultLocal();
  const id = getBrowserId(storage);
  if (key) {
    const cached = readJson<StoredAnonymousSession>(store, key);
    if (cached?.access_token && cached.browserId === id && Number(cached.expires_at) > Date.now() + 30_000) {
      return { ...cached, cleanOrigin };
    }
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const res = await fetchImpl(`${cleanOrigin}${ANONYMOUS_SESSION_PATH}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ browserId: id }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Anonymous session failed (${res.status})`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number; browserId?: string; person?: AnonymousProfile };
  if (!data?.access_token || !data?.browserId || !data?.person) {
    throw new Error("Anonymous session response missing access_token, browserId, or person");
  }
  const expires_at = Date.now() + Math.max(60, Number(data.expires_in) || 86_400) * 1000;
  try { storage?.setItem(BROWSER_ID_KEY, data.browserId); } catch {}
  if (key) writeJson(store, key, { access_token: data.access_token, expires_at, browserId: data.browserId, person: data.person } satisfies StoredAnonymousSession);
  return { access_token: data.access_token, expires_at, browserId: data.browserId, person: data.person, cleanOrigin };
}

export async function anonymousSession(opts: AnonymousSessionOptions = {}): Promise<{ browserId: string; person: AnonymousProfile; mind: unknown }> {
  const g = globalThis as unknown as { iterate?: { anonymousSession?: (o?: AnonymousSessionOptions) => Promise<{ browserId: string; person: AnonymousProfile; mind: unknown }> } };
  if (typeof g.iterate?.anonymousSession === "function" && !opts.fetchImpl && !opts.storage && !opts.sessionStore && !opts.locationObj) {
    return await g.iterate.anonymousSession(opts);
  }
  const exchanged = await exchangeAnonymousSession(opts);
  return { browserId: exchanged.browserId, person: exchanged.person, mind: null };
}

const OAUTH_RETURN_PARAMS = ["code", "state", "iss", "error", "error_description"];

const cleanUrlParams = (loc: LocationLike, hist: HistoryLike | undefined, params: string[]) => {
  const cleaned = new URL(loc.href);
  for (const p of params) cleaned.searchParams.delete(p);
  hist?.replaceState?.(null, "", cleaned.pathname + cleaned.search + cleaned.hash);
};

export async function handleOAuthCallback(opts: Omit<EnsureTokenOptions, "interactive"> = {}): Promise<{
  token: string; resource: string; returnTo?: string;
} | null> {
  const { storage, flowStorage, fetchImpl, loc, hist } = envOf(opts);
  if (!loc) return null;
  const sp = new URL(loc.href).searchParams;
  const code = sp.get("code"), state = sp.get("state"), oauthError = sp.get("error"), oauthErrorDesc = sp.get("error_description");
  if (!code && !oauthError) return null;

  const cleanOrigin = cleanOriginOf(opts.controlPlaneOrigin);
  const pageOrigin = pageOriginOf(loc);
  const resolvedResource = opts.resource || pageOrigin;
  const apiResource = `${cleanOrigin}/api`;
  const primaryKey = flowKey(cleanOrigin, resolvedResource), apiKey = flowKey(cleanOrigin, apiResource);
  const pageKey = pageOrigin ? flowKey(cleanOrigin, pageOrigin) : "";
  // The return belongs to the saved flow whose state it carries: a page's own stale flow must not
  // hide the API flow that this tab started (meet.iterate.com, 8 Dec 2026: no token exchange ran).
  const saved: [string, StoredFlow | null][] = [
    [primaryKey, readJson<StoredFlow>(flowStorage, primaryKey)],
    [primaryKey, !isApiToken(cleanOrigin, resolvedResource) ? readJson<StoredFlow>(storage, primaryKey) : null],
    [apiKey, resolvedResource !== apiResource ? readJson<StoredFlow>(flowStorage, apiKey) : null],
    ...(pageKey && pageKey !== primaryKey && pageKey !== apiKey
      ? [
          [pageKey, readJson<StoredFlow>(flowStorage, pageKey)] as [string, StoredFlow | null],
          [pageKey, readJson<StoredFlow>(storage, pageKey)] as [string, StoredFlow | null],
        ]
      : []),
  ];
  // Any other saved flow of this origin too (another resource, another control plane origin): the
  // returned state names its flow, whichever key it was saved under.
  const everyFlow = (store: unknown): [string, StoredFlow | null][] => {
    const st = store as { length?: number; key?(i: number): string | null } | null | undefined;
    const out: [string, StoredFlow | null][] = [];
    try {
      for (let i = 0; i < (st?.length ?? 0); i++) {
        const k = st?.key?.(i);
        if (k?.startsWith("iterate:oauth-flow:")) out.push([k, readJson<StoredFlow>(store as never, k)]);
      }
    } catch {}
    return out;
  };
  const byState = state ? [...saved, ...everyFlow(flowStorage), ...everyFlow(storage)].find(([, f]) => f && f.state === state) : undefined;
  const [fKey, flow] = byState ?? saved.find(([, f]) => f) ?? [primaryKey, null];

  if (oauthError) {
    if (!flow || (state && flow.state && state !== flow.state)) return null;
    writeJson(flowStorage, fKey, null);
    writeJson(storage, fKey, null);
    cleanUrlParams(loc, hist, OAUTH_RETURN_PARAMS);
    throw new Error(`OAuth sign-in error: ${oauthErrorDesc || oauthError}`);
  }
  if (!code || !state || !flow || flow.state !== state || !flow.verifier || !flow.clientId || !flow.redirectUri) return null;

  const flowResource = flow.resource || resolvedResource;
  const tokenRes = await fetchImpl(flow.tokenEndpoint || `${cleanOrigin}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code", code, redirect_uri: flow.redirectUri,
      client_id: flow.clientId, code_verifier: flow.verifier, resource: flowResource,
    }),
  });
  if (tokenRes.ok || tokenRes.status < 500) {
    writeJson(flowStorage, fKey, null);
    writeJson(storage, fKey, null);
  }
  if (!tokenRes.ok) {
    throw new Error(`OAuth token exchange failed (${tokenRes.status}): ${await tokenRes.text()}`);
  }
  const tokens = (await tokenRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
  if (!tokens?.access_token) throw new Error("OAuth token response missing access_token");

  const flowScope = flow.scope || (flowResource === apiResource ? "iterate" : "identity");
  writeStoredToken(cleanOrigin, flowResource, {
    access_token: tokens.access_token, refresh_token: tokens.refresh_token || "", client_id: flow.clientId,
    expires_at: Date.now() + Math.max(60, Number(tokens.expires_in) || 3600) * 1000, resource: flowResource, scope: flowScope,
  }, storage, flowStorage, flowScope);

  const targetReturn = flow.returnTo?.startsWith("/") ? flow.returnTo : "";
  if (targetReturn) hist?.replaceState?.(null, "", targetReturn);
  else cleanUrlParams(loc, hist, OAUTH_RETURN_PARAMS);
  return { token: tokens.access_token, resource: flowResource, returnTo: targetReturn || undefined };
}

export async function ensureApiToken(opts: EnsureTokenOptions = {}): Promise<{ token: string; resource: string; returnTo?: string } | null> {
  const { storage, flowStorage, fetchImpl, loc, hist } = envOf(opts);
  const cleanOrigin = cleanOriginOf(opts.controlPlaneOrigin);
  const resolvedResource = opts.resource || `${cleanOrigin}/api`;
  const resolvedScope = opts.scope || (resolvedResource === `${cleanOrigin}/api` ? "iterate" : "identity");

  if (loc) {
    const done = await handleOAuthCallback({ controlPlaneOrigin: cleanOrigin, resource: resolvedResource, storage, flowStorage, fetchImpl, locationObj: loc, historyObj: hist });
    if (done) return done;
  }

  const cached = readStoredToken(cleanOrigin, resolvedResource, storage, flowStorage, resolvedScope);
  if (cached?.access_token && Number(cached.expires_at) > Date.now() + 30_000) {
    return { token: cached.access_token, resource: resolvedResource };
  }

  if (cached?.refresh_token && cached.client_id) {
    try {
      const refreshRes = await fetchImpl(`${cleanOrigin}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: cached.refresh_token, client_id: cached.client_id, resource: resolvedResource }),
      });
      if (refreshRes.ok) {
        const refreshed = (await refreshRes.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
        if (refreshed?.access_token) {
          writeStoredToken(cleanOrigin, resolvedResource, {
            access_token: refreshed.access_token, refresh_token: refreshed.refresh_token || cached.refresh_token,
            client_id: cached.client_id, expires_at: Date.now() + Math.max(60, Number(refreshed.expires_in) || 3600) * 1000,
            resource: resolvedResource, scope: resolvedScope,
          }, storage, flowStorage, resolvedScope);
          return { token: refreshed.access_token, resource: resolvedResource };
        }
      }
      if (refreshRes.status === 400 || refreshRes.status === 401) {
        writeStoredToken(cleanOrigin, resolvedResource, null, storage, flowStorage, resolvedScope);
      }
    } catch {}
  }

  if (opts.interactive === false || !loc) return null;

  // Fixed public client per origin (`client_id` === origin, PKCE S256 only, `redirect_uri` pinned to `${origin}/`).
  const pageOrigin = pageOriginOf(loc);
  const clientId = pageOrigin;
  const resolvedRedirectUri = opts.redirectUri || `${pageOrigin}/`;
  const authorizationEndpoint = `${cleanOrigin}/oauth2/auth`;
  const tokenEndpoint = `${cleanOrigin}/oauth2/token`;

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const cleanReturn = URL.canParse(loc.href) ? new URL(loc.href) : null;
  if (cleanReturn) for (const p of OAUTH_RETURN_PARAMS) cleanReturn.searchParams.delete(p);
  const returnTo = opts.returnTo?.startsWith("/")
    ? opts.returnTo
    : cleanReturn
      ? `${cleanReturn.pathname}${cleanReturn.search}${cleanReturn.hash}`
      : `${loc.pathname}${loc.search}${loc.hash}`;
  const fKey = flowKey(cleanOrigin, resolvedResource);
  const flowRecord: StoredFlow = {
    clientId, redirectUri: resolvedRedirectUri, tokenEndpoint,
    verifier, state, resource: resolvedResource, scope: resolvedScope, returnTo,
  };
  writeJson(flowStorage, fKey, flowRecord);
  if (!flowStorage && !isApiToken(cleanOrigin, resolvedResource, resolvedScope)) writeJson(storage, fKey, flowRecord);

  const authParams = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: resolvedRedirectUri,
    scope: resolvedScope, state, code_challenge: challenge, code_challenge_method: "S256", resource: resolvedResource,
  });
  if (opts.prompt) authParams.set("prompt", opts.prompt);
  loc.assign(`${authorizationEndpoint}?${authParams.toString()}`);
  return null;
}

export async function signIn(opts: SignInOptions = {}): Promise<void> {
  const loc = opts.locationObj ?? defaultLoc();
  if (!loc) throw new Error("signIn() requires a browser location");
  const pageOrigin = pageOriginOf(loc);
  await ensureApiToken({
    ...opts, locationObj: loc, resource: opts.resource || pageOrigin,
    scope: opts.scope ?? "identity", redirectUri: opts.redirectUri || `${pageOrigin}/`, interactive: true,
  });
}

export async function getToken(opts: Omit<EnsureTokenOptions, "interactive"> = {}): Promise<string | null> {
  const loc = opts.locationObj ?? defaultLoc();
  const res = await ensureApiToken({ ...opts, locationObj: loc, resource: opts.resource || pageOriginOf(loc), scope: opts.scope ?? "identity", interactive: false });
  return res?.token || null;
}

// A token that the mind refused is never sent again: it is dropped, and the sign-in's refresh_token
// (when it has one) asks for a new one. It answers the new token, or null when the sign-in is over.
async function renewRefusedToken(opts: Omit<EnsureTokenOptions, "interactive"> = {}): Promise<string | null> {
  const { storage, flowStorage } = envOf(opts);
  const cleanOrigin = cleanOriginOf(opts.controlPlaneOrigin);
  const resource = opts.resource || pageOriginOf(opts.locationObj ?? defaultLoc());
  const scope = opts.scope ?? "identity";
  const cached = readStoredToken(cleanOrigin, resource, storage, flowStorage, scope);
  const kept = cached?.refresh_token ? { ...cached, access_token: undefined, expires_at: 0 } : null;
  writeStoredToken(cleanOrigin, resource, kept, storage, flowStorage, scope);
  if (!kept) return null;
  return getToken({ ...opts, controlPlaneOrigin: cleanOrigin, resource, scope }).catch(() => null);
}

export async function getUser(opts: Omit<EnsureTokenOptions, "interactive"> = {}): Promise<UserInfo | null> {
  const { storage, flowStorage, fetchImpl, loc, hist } = envOf(opts);
  const cleanOrigin = cleanOriginOf(opts.controlPlaneOrigin);
  const resolvedResource = opts.resource || pageOriginOf(loc);
  if (!resolvedResource) return null;
  const token = await getToken({ controlPlaneOrigin: cleanOrigin, resource: resolvedResource, storage, flowStorage, fetchImpl, locationObj: loc, historyObj: hist });
  if (!token) return null;
  const res = await fetchImpl(`${cleanOrigin}/oauth2/userinfo?resource=${encodeURIComponent(resolvedResource)}`, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 403) { writeStoredToken(cleanOrigin, resolvedResource, null, storage, flowStorage); return null; }
  if (!res.ok) return null;
  const body = (await res.json().catch(() => null)) as UserInfo | null;
  return body && typeof body.userId === "string" ? body : null;
}

export async function signOut(opts: Pick<EnsureTokenOptions, "controlPlaneOrigin" | "resource" | "storage" | "flowStorage" | "fetchImpl"> = {}): Promise<{ ok: true }> {
  const { storage, flowStorage, fetchImpl } = envOf(opts);
  const cleanOrigin = cleanOriginOf(opts.controlPlaneOrigin);
  const resolvedResource = opts.resource || pageOriginOf(defaultLoc());
  if (!resolvedResource) return { ok: true };
  const cached = readStoredToken(cleanOrigin, resolvedResource, storage, flowStorage);
  writeStoredToken(cleanOrigin, resolvedResource, null, storage, flowStorage);
  const revokeToken = cached?.refresh_token || cached?.access_token;
  if (revokeToken && cached?.client_id) {
    await fetchImpl(`${cleanOrigin}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: revokeToken, client_id: cached.client_id }),
    }).catch(() => {});
  }
  return { ok: true };
}

export function createPageActor() {
  const provided = new Map<string, unknown>();
  const watchers = new Set<(names: string[]) => void>();
  const waiters = new Map<string, Set<(target: unknown) => void>>();
  const names = () => [...provided.keys()];

  class PageActor extends RpcTarget {
    itxLivenessProbe() { return true; }
    capabilities() { return names(); }
    get(name: string) { return provided.get(name) ?? null; }
    when(name: string): Promise<unknown> {
      if (provided.has(name)) return Promise.resolve(provided.get(name));
      return new Promise((resolve) => {
        let set = waiters.get(name);
        if (!set) waiters.set(name, (set = new Set()));
        set.add(resolve);
      });
    }
    watch(onChange: (names: string[]) => void) {
      watchers.add(onChange);
      try { onChange(names()); } catch {}
      return { dispose: () => { watchers.delete(onChange); } };
    }
  }

  return {
    actor: new PageActor(),
    provide<T>(name: string, target: T): T {
      provided.set(name, target);
      const pending = waiters.get(name);
      if (pending) {
        waiters.delete(name);
        for (const resolve of pending) { try { resolve(target); } catch {} }
      }
      const list = names();
      for (const fn of watchers) { try { fn(list); } catch {} }
      return target;
    },
  };
}

function installGlobalIterateFacade() {
  const g = globalThis as unknown as AnyRecord;
  if (g.iterate) return g.iterate;

  const { actor, provide } = createPageActor();
  const connectionWatchers = new Set<(snap: ConnectionSnapshot) => void>();
  let activeController: ReconnectingRpcController | null = null;
  let activeCaps: { mind: unknown; session: ReconnectingRpcController } | null = null;
  let stopWatch: (() => void) | null = null;
  type Connected = Promise<{ caps: AnyRecord; actor: typeof actor; controller: ReconnectingRpcController }>;
  let connectPromise: Connected | null = null;
  let connectGen = 0;
  // the connection that `anonymousSession` opened and whose it is (mind and browser id), and its calls' queue
  let anonymousConnection: { who: string; connected: Connected } | null = null;
  let anonymousTurn: Promise<unknown> = Promise.resolve();
  const idle: ConnectionSnapshot = Object.freeze({ epoch: 0, state: "opening" });

  const notifyWatchers = () => {
    const snap = activeController?.session.get() ?? idle;
    for (const fn of [...connectionWatchers]) { try { fn(snap); } catch {} }
  };

  function disconnect() {
    connectGen += 1;
    try { stopWatch?.(); } catch {}
    try { activeController?.dispose(); } catch {}
    stopWatch = activeController = activeCaps = connectPromise = null;
    notifyWatchers();
  }

  async function openConnection(myGen: number, opts: ConnectOpts = {}) {
    const wsUrl = opts.url || apiWsUrl || defaultApiWsUrl(defaultLoc());
    const effectiveCpOrigin = sdkOrigin || (() => {
      try { const u = new URL(wsUrl); return `${u.protocol === "ws:" ? "http:" : "https:"}//${u.host}`; } catch { return ""; }
    })();
    const resolveToken = opts.resolveToken ?? (async () => {
      if (opts.token) return opts.token;
      if (effectiveCpOrigin && defaultLoc()) {
        const oauthToken = await getToken({ controlPlaneOrigin: effectiveCpOrigin }).catch(() => null);
        if (oauthToken) return oauthToken;
        const ticketSession = readStoredTicketSession({ controlPlaneOrigin: effectiveCpOrigin });
        if (ticketSession?.access_token) return ticketSession.access_token;
      }
      return undefined;
    });

    let lastUsedToken = await resolveToken(), reauthAttempted = false;
    if (myGen !== connectGen) return connectPromise ?? { caps: activeCaps || {}, actor, controller: activeController! };

    const controller = createReconnectingRpcSession({
      url: wsUrl,
      localMain: actor,
      WebSocketImpl: opts.binaryWrites ? class extends WebSocket {
        constructor(url: string) { super(url, binaryWritesProtocol); }
      } : undefined,
      createRpcSession(ws, local) {
        const socket = ws as unknown as WebSocket;
        if (!opts.binaryWrites) return newWebSocketRpcSession(socket, local);
        if (socket.protocol !== binaryWritesProtocol) throw new Error("Binary writes were not negotiated");
        const transport = deviceWebSocketTransport(socket, socket.protocol);
        return new capnweb.RpcSession(transport, local).getRemoteMain();
      },
      enter: async (rpc) => {
        const currentToken = await resolveToken();
        lastUsedToken = currentToken;
        const root = rpc as { authenticate(t?: string): { mind: unknown } & PromiseLike<unknown> };
        const authCall = currentToken ? root.authenticate(currentToken) : root.authenticate();
        return { main: authCall.mind, verify: Promise.resolve(authCall).then(() => { reauthAttempted = false; }) };
      },
      heartbeat: async (rpc) => { await (rpc as { itxLivenessProbe(): Promise<unknown> }).itxLivenessProbe(); },
      onAuthEnded: opts.onAuthEnded ?? (async () => {
        if (lastUsedToken?.startsWith("itgs_")) {
          if (effectiveCpOrigin) clearTicket({ controlPlaneOrigin: effectiveCpOrigin });
          return false;
        }
        if (opts.token) return false;
        if (!lastUsedToken) { if (reauthAttempted) return false; reauthAttempted = true; return true; }
        return Boolean(effectiveCpOrigin && defaultLoc() && await renewRefusedToken({ controlPlaneOrigin: effectiveCpOrigin }));
      }),
    });
    if (myGen !== connectGen) {
      try { controller.dispose(); } catch {}
      return connectPromise ?? { caps: activeCaps || {}, actor, controller: activeController! };
    }
    activeController = controller;
    activeCaps = { mind: controller.itx, session: controller };
    stopWatch = controller.session.watch(notifyWatchers);
    notifyWatchers();
    return { caps: activeCaps, actor, controller };
  }

  const facade = {
    origin: sdkOrigin, sdkUrl: sdkModuleUrl, apiWsUrl, capnweb, createReconnectingRpcSession,
    ITX_SESSION, itxSessionOf, RpcTarget, RpcStub, newMessagePortRpcSession,
    get caps() { return activeCaps; },
    get mind() { return activeCaps?.mind ?? null; },
    get actor() { return actor; },
    get connection(): ConnectionSnapshot { return activeController?.session.get() ?? idle; },
    getState: () => activeController?.getState() ?? null,
    onConnectionChange(fn: (snap: ConnectionSnapshot) => void) {
      connectionWatchers.add(fn);
      try { fn(activeController?.session.get() ?? idle); } catch {}
      return () => { connectionWatchers.delete(fn); };
    },
    reconnect: () => activeController?.retry(),
    disconnect,
    ready: () => (connectPromise ??= openConnection(++connectGen)),
    connect(opts: ConnectOpts = {}) {
      if (!connectPromise || opts.token || opts.url || opts.resolveToken) {
        if (activeController || connectPromise) disconnect();
        connectPromise = openConnection(++connectGen, opts);
      }
      return connectPromise;
    },
    ensureApiToken, signIn, getToken, user: getUser, handleCallback: handleOAuthCallback, guest, browserId: getBrowserId, provide,
    async signOut(opts?: Pick<EnsureTokenOptions, "controlPlaneOrigin" | "resource" | "storage" | "flowStorage" | "fetchImpl">) {
      disconnect();
      const cp = (opts?.controlPlaneOrigin || sdkOrigin || "").replace(/\/+$/, "");
      if (cp) try { defaultSession()?.setItem(`iterate:enter-auto:${cp}`, String(Date.now())); } catch {}
      const anon = anonymousSlot({ controlPlaneOrigin: cp });
      if (anon.key) writeJson(anon.store, anon.key, null);
      rotateBrowserId(opts?.storage !== undefined ? opts.storage : defaultLocal());
      return await signOut(opts);
    },
    async redeemTicket(ticket: string, opts?: RedeemTicketOptions) {
      const exchanged = await exchangeTicket(ticket, opts);
      const connected = await facade.connect({ binaryWrites: opts?.binaryWrites, token: exchanged.access_token, url: `${exchanged.cleanOrigin.replace(/^http/i, "ws")}/api` });
      return { guest: exchanged.guest, mind: connected.caps.mind, controller: connected.controller };
    },
    // ONE SOCKET FOR A PAGE'S ANONYMOUS SESSION. Each part of a page asks for itself (the kit's probe,
    // which lends the tab; the page's own chat), and a new socket ends what the one before it lent
    // and subscribed. So a call of the same browser id gets the live connection, and the calls
    // take turns: two at once would each fetch a token, and the second would reconnect.
    //
    // THE SESSION OUTLIVES ITS TOKEN. Each dial asks for the token again (the kept one, or a new
    // one once it is near its end), and a socket that the mind ends as signed out (the token's
    // day is over, or the first frames of a dial were lost) gets one new token and one more dial.
    // A token that is given once would leave the tab without its mind until it is loaded again.
    anonymousSession(opts?: AnonymousSessionOptions) {
      const open = async () => {
        const exchanged = await exchangeAnonymousSession(opts);
        const who = `${exchanged.cleanOrigin} ${exchanged.browserId}`;
        let held = anonymousConnection;
        if (held?.who !== who || held.connected !== connectPromise) {
          let token = exchanged.access_token;
          const connected = facade.connect({
            url: `${exchanged.cleanOrigin.replace(/^http/i, "ws")}/api`,
            // an exchange that fails (the network, the mind for a moment) leaves the token it had
            resolveToken: async () => (token = await exchangeAnonymousSession(opts).then((again) => again.access_token, () => token)),
            onAuthEnded: () => {
              const { store, key } = anonymousSlot(opts);
              if (key) writeJson(store, key, null);
              return true;
            },
          });
          anonymousConnection = held = { who, connected };
        }
        const { caps, controller } = await held.connected;
        return { browserId: exchanged.browserId, person: exchanged.person, mind: caps.mind, controller };
      };
      const mine = anonymousTurn.then(open, open);
      anonymousTurn = mine.catch(() => {});
      return mine;
    },
    async enter(opts: EnterOptions = {}) {
      const cp = cleanOriginOf(opts.controlPlaneOrigin);
      const resource = `${cp}/api`, wsUrl = `${cp.replace(/^http/i, "ws")}/api`;
      const loc = defaultLoc(), hist = defaultHist(), sess = defaultSession(), autoKey = `iterate:enter-auto:${cp}`;
      const sp = new URLSearchParams(loc?.search || ""), hp = new URLSearchParams((loc?.hash || "").replace(/^#/, ""));
      const signIn = (extra: Partial<EnsureTokenOptions> = {}) => {
        writeJson(sess, autoKey, null);
        return ensureApiToken({ controlPlaneOrigin: cp, resource, scope: "iterate", interactive: true, ...extra });
      };
      if (sp.get("switch_account") === "1" && loc) {
        cleanUrlParams(loc, hist, ["switch_account"]);
        opts.onSwitchAccount?.();
        await facade.signOut({ controlPlaneOrigin: cp, resource }).catch(() => {});
        await signIn({ prompt: "select_account" });
        return { kind: "redirecting" as const };
      }
      const ticket = opts.ticket || hp.get("ticket") || sp.get("ticket") || "";
      const saved = readStoredTicketSession({ controlPlaneOrigin: cp });
      if (saved && (!opts.path || saved.guest.ticket?.path === opts.path) && !opts.ticket) {
        try {
          const { caps, controller } = await facade.connect({ url: wsUrl, binaryWrites: opts.binaryWrites, token: saved.access_token });
          return { kind: "guest" as const, mind: caps.mind, controller, guest: saved.guest, path: saved.guest.ticket?.path || opts.path || "", name: saved.guest.name || "Guest", entry: { autoJoin: false }, signIn };
        } catch {
          clearTicket({ controlPlaneOrigin: cp });
        }
      }
      if (ticket) {
        const initialName = sp.get("name") || hp.get("name") || "";
        const entry = opts.beforeRedeem ? await opts.beforeRedeem({ ticket, initialName }) : { name: initialName || "Guest" };
        const name = typeof entry?.name === "string" && entry.name ? entry.name : "Guest";
        const { guest: g, mind, controller } = await facade.redeemTicket(ticket, { name, controlPlaneOrigin: cp, binaryWrites: opts.binaryWrites });
        return { kind: "guest" as const, mind, controller, guest: g, path: g.ticket?.path || opts.path || "", name: g.name || name, entry, signIn };
      }
      let authError = "", token: string | undefined, returnTo = "";
      try {
        const res = await ensureApiToken({ controlPlaneOrigin: cp, resource, scope: "iterate", interactive: false });
        if (res?.token) { token = res.token; returnTo = res.returnTo || ""; }
      } catch (err) { authError = err instanceof Error ? err.message : String(err); }
      if (!token) {
        const mode = opts.autoSignIn ?? "cookie";
        const hasCookie = typeof document !== "undefined" && /(?:^|;\s*)iterate-member=1(?:;|$)/.test(document.cookie || "");
        const canAuto = mode === "always" ? Date.now() - Number(sess?.getItem(autoKey) || 0) > 15_000 : mode === "cookie" && hasCookie;
        if (!authError && canAuto) {
          if (mode === "always") try { sess?.setItem(autoKey, String(Date.now())); } catch {}
          await ensureApiToken({ controlPlaneOrigin: cp, resource, scope: "iterate", interactive: true });
          return { kind: "redirecting" as const };
        }
        return { kind: "signed-out" as const, signIn, error: authError };
      }
      const { caps, controller } = await facade.connect({
        url: wsUrl, binaryWrites: opts.binaryWrites,
        resolveToken: async () => (await getToken({ controlPlaneOrigin: cp, resource, scope: "iterate" }).catch(() => null)) ?? undefined,
        onAuthEnded: async () => Boolean(await renewRefusedToken({ controlPlaneOrigin: cp, resource, scope: "iterate" })),
      });
      return { kind: "member" as const, mind: caps.mind, controller, returnTo, signIn };
    },
    clearTicket(opts?: TicketOptions) {
      disconnect();
      return clearTicket(opts);
    },
  };

  Object.defineProperty(globalThis, "iterate", { value: facade, writable: false, configurable: true });
  return facade;
}

const isSrcdocIframe =
  typeof window !== "undefined" && typeof location !== "undefined" &&
  (location.href === "about:srcdoc" || location.protocol === "about:") && window.self !== window.top;

if (typeof document !== "undefined" && !isSrcdocIframe) installGlobalIterateFacade();
