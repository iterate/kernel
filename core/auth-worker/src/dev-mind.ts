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

/** WHETHER A MEMBER'S SESSION ALONE CONFIRMS WHAT A PASSKEY'S PRESS SIGNS ELSEWHERE: on a dev mind
 *  where no passkey was ever added, there is no key to press. A row of `keys` is never deleted, so
 *  the first passkey of the mind ends it for good. A mind with no `devMind` never has it. */
export async function confirmsWithoutPasskey(env: Env): Promise<boolean> {
  if (!(await isDevMind(env))) return false;
  const passkey = await env.DB.prepare(
    "select 1 from keys where format = 'webauthn' limit 1",
  ).first();
  return !passkey;
}
