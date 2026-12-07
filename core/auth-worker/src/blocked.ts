import type { Env } from "./env.ts";

export type Blocked = { email: string; blockedBy: string };

export async function isBlocked(env: Env, email: string): Promise<boolean> {
  const exact = email.trim().toLowerCase();
  const row = await env.DB.prepare("select 1 from blocked where email = ?1 or email = ?2")
    .bind(exact, exact.replace(/\+[^@]*@/, "@"))
    .first();
  return Boolean(row);
}

export async function blockedOf(env: Env): Promise<Blocked[]> {
  const { results } = await env.DB.prepare(
    "select email, blocked_by as blockedBy from blocked order by blocked_at",
  ).all<Blocked>();
  return results;
}
