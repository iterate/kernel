// dev-mind.ts — A DEV MIND: an owner whom Cloudflare Access proved is signed in with no passkey
// (./access-sign-in.ts), so that a person or a coding agent tests the mind at once. The config's
// `devMind` asks for it (core/alchemy/src/config.ts), and it holds only on a mind that took it
// before anyone added a passkey there: every mind in use has one, since every member adds one. The
// first ask decides, once, in the mind's own database (../migrations/0024), so a deploy that turns
// `devMind` on for a mind in use opens nothing, now or later. A deploy that turns it off ends every
// such session (./cookies.ts).
//
// Such a session is a passkey's row with no key: it acts as a member's while its address is a
// member's. It signs nothing, so what grows by a member's signature (./signed-change.ts) still
// needs a passkey.
import { configOf, type Env } from "./env.ts";

/** As SQL: this mind is decided a dev mind. Read only under the config's `devMind`. */
export const DEV_MIND_ALLOWED = "exists (select 1 from dev_mind where allowed = 1)";

/** WHETHER AN OWNER'S PROOF BY CLOUDFLARE ACCESS SIGNS THEM IN: the config asks, and the mind's
 *  one decision allows. The first ask writes the decision: 1 when no passkey was ever added here,
 *  a removed one and an outsider's among them. */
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
