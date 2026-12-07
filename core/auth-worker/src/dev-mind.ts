import { configOf, type Env } from "./env.ts";

export const DEV_MIND_ALLOWED = "exists (select 1 from dev_mind where allowed = 1)";

export async function isDevMind(env: Env): Promise<boolean> {
  if (!configOf(env).devMind) return false;
  const [, decided] = await env.DB.batch<{ allowed: number }>([
    env.DB.prepare(
      `insert or ignore into dev_mind (id, allowed, decided_at)
       select 1, not exists (select 1 from keys where format = 'webauthn'), ?1`,
    ).bind(Date.now()),
    env.DB.prepare("select allowed from dev_mind where id = 1"),
  ]);
  return decided?.results[0]?.allowed === 1;
}
