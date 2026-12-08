import { signClaims, verifyClaims, type ItxHostRootContext } from "core-itx";
import type { GoldenTicket, GoldenTicketCreated, GoldenTicketCreateOptions, GoldenTicketSummary } from "iterate/api";
import { codedError } from "iterate/lib";
import type { Person } from "iterate/principal";
import { z } from "zod";
import { readStreamUpTo, toHex } from "../bytes.ts";

export const TICKETS_ROOT_DESCRIPTION =
  'signed golden tickets for this context: `tickets.create({ facets?, label?, maxUses?, expiresInSeconds?, meta? })` -> `{ id, token, path, expiresAt }`, `tickets.list()` -> active summaries (never tokens), `tickets.revoke(id)` -> `{ ok: true }`; `POST /api/ticket` exchanges a ticket for a narrow guest session scoped to this context and its allowed facets';

const TICKET_PREFIX = "itkt_", SESSION_PREFIX = "itgs_", INDEX_MAX = 64;
const META_MAX_BYTES = 4096, REDEEM_MAX_BYTES = 16 * 1024, SESSION_MAX_SECONDS = 4 * 3600;
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "cache-control": "no-store",
} as const;

type SigningKey = string | { exposeSecret(): string };
type TicketsKv = Pick<KVNamespace, "get" | "put">;
export type TicketsDeps = { signingKey: SigningKey; kv: TicketsKv };

const ScopeFields = {
  path: z.string().startsWith("/"),
  facets: z.array(z.string()).max(16).optional(),
  label: z.string().max(120).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
};
const CreateInput = z.object({
  facets: z.array(z.string().regex(/^[A-Za-z0-9_.-]+$/)).max(16).optional(),
  label: z.string().max(120).optional(),
  maxUses: z.number().int().min(1).max(10_000).optional(),
  expiresInSeconds: z.number().int().min(60).max(2_592_000).default(86_400),
  meta: z.record(z.string(), z.unknown()).optional(),
});
const TicketClaims = z.object({
  kind: z.literal("ticket"), id: z.string().startsWith("tkt_"), ...ScopeFields,
  maxUses: z.number().int().positive().optional(), exp: z.number().int().positive(),
});
const SessionClaims = z.object({
  kind: z.literal("ticket-session"), ticketId: z.string().startsWith("tkt_"),
  guestId: z.string().startsWith("guest:"), name: z.string().min(1).max(80),
  ...ScopeFields, exp: z.number().int().positive(),
});
const TicketRecord = z.object({
  id: z.string().startsWith("tkt_"), ...ScopeFields, maxUses: z.number().int().positive().optional(),
  uses: z.number().int().min(0), expiresAt: z.number().int().positive(), revokedAt: z.number().int().positive().nullable(),
});
type TicketRecord = z.output<typeof TicketRecord>;
const RedeemBody = z.object({ ticket: z.string().min(1).max(8192), name: z.string().max(80).optional() });

const secretOf = (k: SigningKey) => (typeof k === "string" ? k : k.exposeSecret());
const ticketKey = (id: string) => `ticket:${id}`;
const indexKey = (path: string) => `ticket-index:${path}`;
const randomHex = (bytes: number) => toHex(crypto.getRandomValues(new Uint8Array(bytes)));
const ttlFor = (expiresAt: number) => Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000) + 60);
const fail = (error: string, status: number) => Response.json({ error }, { status, headers: CORS });

const goldenTicketOf = (id: string, src: Pick<GoldenTicket, "path" | "facets" | "label" | "meta">): GoldenTicket => ({
  id, path: src.path,
  ...(src.facets && { facets: src.facets }),
  ...(src.label !== undefined && { label: src.label }),
  ...(src.meta && { meta: src.meta }),
});

function plainMetaOf(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  let encoded: string;
  try {
    encoded = JSON.stringify(meta, (_k, v: unknown) => {
      if (v === null || v === undefined || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) || Array.isArray(v)) return v;
      if (typeof v === "object") { const p = Object.getPrototypeOf(v); if (p === Object.prototype || p === null) return v; }
      throw new TypeError("not plain JSON");
    });
  } catch {
    throw codedError("INVALID_INPUT", "tickets.create: meta must be plain JSON");
  }
  if (new TextEncoder().encode(encoded).byteLength > META_MAX_BYTES)
    throw codedError("INVALID_INPUT", `tickets.create: meta exceeds ${META_MAX_BYTES} bytes`);
  return JSON.parse(encoded) as Record<string, unknown>;
}

async function readJson<T>(kv: TicketsKv, key: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try { const parsed = schema.safeParse(JSON.parse(raw)); return parsed.success ? parsed.data : null; } catch { return null; }
}

export function ticketsRoot(scope: Pick<ItxHostRootContext, "path">, { signingKey, kv }: TicketsDeps) {
  return {
    create: async (raw?: GoldenTicketCreateOptions): Promise<GoldenTicketCreated> => {
      const parsed = CreateInput.safeParse(raw ?? {});
      if (!parsed.success) throw codedError("INVALID_INPUT", `tickets.create: ${parsed.error.message}`);
      const { label, maxUses, expiresInSeconds } = parsed.data;
      const facets = parsed.data.facets?.length ? [...new Set(parsed.data.facets)] : undefined;
      const meta = plainMetaOf(parsed.data.meta);
      const id = `tkt_${randomHex(12)}`;
      const exp = Math.floor(Date.now() / 1000) + expiresInSeconds, expiresAt = exp * 1000;
      const base = goldenTicketOf(id, { path: scope.path, facets, label, meta });
      const token = `${TICKET_PREFIX}${await signClaims({ kind: "ticket", ...base, ...(maxUses !== undefined && { maxUses }), exp }, secretOf(signingKey))}`;
      const record: TicketRecord = { ...base, ...(maxUses !== undefined && { maxUses }), uses: 0, expiresAt, revokedAt: null };
      await kv.put(ticketKey(id), JSON.stringify(record), { expirationTtl: expiresInSeconds + 60 });
      const prev = (await readJson(kv, indexKey(scope.path), z.array(z.string()))) ?? [];
      await kv.put(indexKey(scope.path), JSON.stringify([id, ...prev.filter((x) => x !== id)].slice(0, INDEX_MAX)));
      return { id, token, path: scope.path, expiresAt };
    },

    list: async (): Promise<GoldenTicketSummary[]> => {
      const ids = (await readJson(kv, indexKey(scope.path), z.array(z.string()))) ?? [];
      if (!ids.length) return [];
      const now = Date.now();
      const records = await Promise.all(ids.map((id) => readJson(kv, ticketKey(id), TicketRecord)));
      return records
        .filter((r): r is TicketRecord => Boolean(r && r.path === scope.path && r.revokedAt === null && r.expiresAt > now))
        .map((r) => ({ ...goldenTicketOf(r.id, r), ...(r.maxUses !== undefined && { maxUses: r.maxUses }), uses: r.uses, expiresAt: r.expiresAt }));
    },

    revoke: async (id: string): Promise<{ ok: true }> => {
      if (typeof id !== "string" || !id.startsWith("tkt_"))
        throw codedError("INVALID_INPUT", "tickets.revoke: id must be a ticket id");
      const record = await readJson(kv, ticketKey(id), TicketRecord);
      if (!record || record.path !== scope.path)
        throw codedError("FORBIDDEN", `tickets.revoke: ticket ${JSON.stringify(id)} does not belong to ${JSON.stringify(scope.path)}`);
      await kv.put(ticketKey(id), JSON.stringify({ ...record, revokedAt: Date.now() }), { expirationTtl: ttlFor(record.expiresAt) });
      return { ok: true };
    },
  };
}

export async function serveTicketRedeem(request: Request, { signingKey, kv }: TicketsDeps): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { ...CORS, allow: "POST, OPTIONS" } });
  const raw = await bodyWithin(request, REDEEM_MAX_BYTES);
  if (!raw) return fail("Payload too large.", 413);
  let json: unknown;
  try { json = JSON.parse(new TextDecoder().decode(raw)); } catch { return fail("Invalid JSON body.", 400); }
  const body = RedeemBody.safeParse(json);
  if (!body.success) return fail("Invalid ticket request.", 400);
  if (!body.data.ticket.startsWith(TICKET_PREFIX)) return fail("Invalid or expired ticket.", 401);
  const secret = secretOf(signingKey);
  const parsed = TicketClaims.safeParse(await verifyClaims(body.data.ticket.slice(TICKET_PREFIX.length), secret));
  const nowSec = Math.floor(Date.now() / 1000);
  if (!parsed.success || parsed.data.exp <= nowSec) return fail("Invalid or expired ticket.", 401);
  const claims = parsed.data;
  const record = await readJson(kv, ticketKey(claims.id), TicketRecord);
  if (!record || record.path !== claims.path) return fail("Invalid or expired ticket.", 401);
  if (record.revokedAt !== null) return fail("Ticket has been revoked.", 403);
  if (record.expiresAt <= Date.now()) return fail("Ticket has expired.", 401);
  if (record.maxUses !== undefined && record.uses >= record.maxUses) return fail("Ticket usage limit reached.", 403);

  await kv.put(ticketKey(claims.id), JSON.stringify({ ...record, uses: record.uses + 1 }), { expirationTtl: ttlFor(record.expiresAt) });
  const name = (body.data.name ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, 80) || "Guest";
  const guestId = `guest:${claims.id}:${randomHex(6)}`;
  const sessionExp = Math.min(claims.exp, nowSec + SESSION_MAX_SECONDS);
  const ticket = goldenTicketOf(claims.id, claims);
  const { id: _id, ...scopeFields } = ticket;
  const accessToken = `${SESSION_PREFIX}${await signClaims(
    { kind: "ticket-session", ticketId: claims.id, guestId, name, ...scopeFields, exp: sessionExp },
    secret,
  )}`;
  return Response.json(
    { access_token: accessToken, token_type: "Bearer", expires_in: Math.max(1, sessionExp - nowSec), guest: { userId: guestId, name, method: "guest", ticket } },
    { status: 200, headers: CORS },
  );
}

export async function verifyTicketSession(
  token: string,
  { signingKey, kv }: TicketsDeps,
): Promise<{ person: Person; ticket: GoldenTicket; endsAt: number } | null> {
  if (typeof token !== "string" || !token.startsWith(SESSION_PREFIX)) return null;
  const parsed = SessionClaims.safeParse(await verifyClaims(token.slice(SESSION_PREFIX.length), secretOf(signingKey)));
  if (!parsed.success || parsed.data.exp <= Math.floor(Date.now() / 1000)) return null;
  const claims = parsed.data;
  const record = await readJson(kv, ticketKey(claims.ticketId), TicketRecord);
  if (!record || record.revokedAt !== null || record.path !== claims.path || record.expiresAt <= Date.now()) return null;
  return {
    person: { userId: claims.guestId, email: "", name: claims.name, method: "guest" },
    ticket: goldenTicketOf(claims.ticketId, claims),
    endsAt: claims.exp * 1000,
  };
}

const TOO_LARGE = Symbol("too-large");
async function bodyWithin(request: Request, limit: number): Promise<Uint8Array | null> {
  if (Number(request.headers.get("content-length") || 0) > limit) return null;
  if (!request.body) return new Uint8Array();
  try { return await readStreamUpTo(request.body, limit, () => { throw TOO_LARGE; }); }
  catch (error) { if (error === TOO_LARGE) return null; throw error; }
}
