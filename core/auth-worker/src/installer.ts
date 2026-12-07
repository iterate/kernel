import { mindApiUrlOf, mindMcpUrlOf } from "iterate/mind-api";
import type { TokenIdentity } from "iterate/workers";
import { sha256Hex } from "./device/protocol.ts";
import { configOf, type Env } from "./env.ts";
import { noStoreJson } from "./util.ts";

export const INSTALLER_ACTOR = "iterate-installer";
export const INSTALLER_TOKEN_PREFIX = "iterate-installer.";
export const INSTALLER_END_PATH = "/installer/end";
export const INSTALLER_APPROVE_PATH = "/installer/approve";
export const INSTALLER_USER = "user_iterate-installer";
const MAX_MS = 2 * 3600_000;

type Row = {
  hash: string;
  made_by: string;
  made_at: number;
  expires_at: number;
};

const endOf = (row: Pick<Row, "made_at" | "expires_at">) =>
  Math.min(row.expires_at, row.made_at + MAX_MS);

export async function installerOf(env: Env, request: Request): Promise<string | null> {
  const token = request.headers.get("authorization")?.match(/^Bearer +(.+)$/i)?.[1] || "";
  return (await liveRow(env, token))?.hash.slice(0, 16) ?? null;
}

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

export async function installerIdentity(
  env: Env,
  token: string,
  resource: string,
): Promise<TokenIdentity | null> {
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

export async function installerEndResponse(
  env: Env,
  request: Request,
): Promise<Response> {
  const token =
    request.headers.get("authorization")?.match(/^Bearer +(.+)$/i)?.[1] || "";
  const row = await liveRow(env, token);
  if (!row) return noStoreJson({ error: "invalid_token" }, 401);
  await endInstallers(env, INSTALLER_ACTOR, row.hash.slice(0, 16));
  return noStoreJson({ ended: true });
}
