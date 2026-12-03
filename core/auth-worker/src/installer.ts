// installer.ts — THE INSTALLER'S WAY IN, WHILE AN INSTALL RUNS. Whoever deploys a mind holds its
// Cloudflare account, and so already holds everything of the mind: its databases, its code, its
// keys at rest (./stack-key.ts). This file makes that reach usable in the clean way, and bounds
// it: the holder writes ONE ROW to `installer_grants` through Cloudflare's D1 API (`iterate
// installer`, core/lib/src/cli/installer.ts), as `iterate recover` writes a ticket, and from then
// until the row's end a bearer whose SHA-256 the row holds is taken as a member of the mind, at
// the API and the MCP server. No hostname of the mind takes it: a host's stamp is a person's
// (core/boundary-worker `stamp.ts`). Git needs none: the API makes a repo's own token.
//
// WHAT IT IS NOT. It is no person: the principal is `iterate-installer`, with no address, so it
// is no owner, signs no statement and passes no passkey press (./signed-change.ts asks a
// person's key). It adds no way in for anyone who does not hold the account's D1 already.
//
// NOTHING OUTLIVES THE INSTALL. The row names its end, and this Worker never takes a row for
// longer than MAX_MS after it was made, whatever the row says. The row is read on every use: the
// holder of the token ends it (`POST /installer/end`), a member ends it on /sessions, and the
// command ends every live row (`iterate installer --domain <domain> --end`). Only the hash is kept, so a read of
// the database gives no token.
import { mindApiUrlOf, mindMcpUrlOf } from "iterate/mind-api";
import type { TokenIdentity } from "iterate/workers";
import { sha256Hex } from "./device/protocol.ts";
import { configOf, type Env } from "./env.ts";

export const INSTALLER_ACTOR = "iterate-installer";
/** What every installer token begins with: no other bearer of this Worker does, so no other is
 *  hashed and looked up. core/lib/src/cli/installer.ts makes the token. */
export const INSTALLER_TOKEN_PREFIX = "iterate-installer.";
export const INSTALLER_END_PATH = "/installer/end";
/** The longest a row counts from when it was made: an install, not a standing key. */
const MAX_MS = 2 * 3600_000;

type Row = {
  hash: string;
  made_by: string;
  made_at: number;
  expires_at: number;
};

const endOf = (row: Pick<Row, "made_at" | "expires_at">) =>
  Math.min(row.expires_at, row.made_at + MAX_MS);

async function liveRow(env: Env, token: string): Promise<Row | null> {
  if (!token.startsWith(INSTALLER_TOKEN_PREFIX) || token.length > 128)
    return null;
  const row = await env.DB.prepare(
    `select hash, made_by, made_at, expires_at from installer_grants
     where hash = ?1 and ended_at is null`,
  )
    .bind(await sha256Hex(token))
    .first<Row>();
  return row && endOf(row) > Date.now() ? row : null;
}

/** Who an installer's token is: a member with no address, for the API and the MCP server, until
 *  its row's end. Nobody anywhere else, and nobody once ended. */
export async function installerIdentity(
  env: Env,
  token: string,
  resource: string,
): Promise<TokenIdentity | null> {
  // not the right to hand in a mind that runs elsewhere (./config.ts `tokenAudiencesOf`), which
  // is no part of an install
  const { controlPlaneHostname } = configOf(env);
  if (
    ![
      mindApiUrlOf(controlPlaneHostname),
      mindMcpUrlOf(controlPlaneHostname),
    ].includes(resource)
  )
    return null;
  const row = await liveRow(env, token);
  if (!row) return null;
  return {
    principal: { actor: INSTALLER_ACTOR },
    grant: `installer:${row.hash.slice(0, 16)}`,
    expiresAt: Math.floor(endOf(row) / 1000),
    member: true,
  };
}

/** THE INSTALLERS THAT MAY ACT NOW, for the page that shows them (./sessions-page.ts): each by
 *  the first 16 characters of its hash, with who made it and when it ends. */
export async function liveInstallers(env: Env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `select hash, made_by, made_at, expires_at from installer_grants where ended_at is null`,
  ).all<Row>();
  return results
    .filter((row) => endOf(row) > now)
    .map((row) => ({
      id: row.hash.slice(0, 16),
      madeBy: row.made_by,
      endsAt: endOf(row),
    }));
}

/** End the live rows: the one of `id` (a hash's first 16 characters), or every one. */
export async function endInstallers(env: Env, by: string, id?: string) {
  const ended = await env.DB.prepare(
    `update installer_grants set ended_at = ?1, ended_by = ?2
     where ended_at is null and (?3 is null or substr(hash, 1, 16) = ?3)`,
  )
    .bind(Date.now(), by, id ?? null)
    .run();
  const count = Number(ended.meta.changes) || 0;
  if (count)
    console.info({ event: "auth.installer-ended", by, id: id ?? "all", count });
  return count;
}

/** `POST /installer/end` with the token as the bearer: the installer ends its own way in when
 *  its work is done, with no Cloudflare token left to do it. */
export async function installerEndResponse(
  env: Env,
  request: Request,
): Promise<Response> {
  const token =
    request.headers.get("authorization")?.match(/^Bearer +(.+)$/i)?.[1] || "";
  const row = await liveRow(env, token);
  if (!row)
    return Response.json(
      { error: "invalid_token" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  await endInstallers(env, INSTALLER_ACTOR, row.hash.slice(0, 16));
  return Response.json(
    { ended: true },
    { headers: { "cache-control": "no-store" } },
  );
}
