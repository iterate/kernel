import type { Env } from "../env.ts";
import { idempotentBatch } from "../util.ts";

const WINDOW_MS = 10 * 60_000;

const ADMIT = `insert into admissions (kind, client, created_at)
select ?1, ?2, ?3
where (?2 is null or (select count(*) from admissions
                      where kind = ?1 and client = ?2 and created_at > ?3 - ${WINDOW_MS})
                     < ?5)
  and (select count(*) from admissions where kind = ?1 and created_at > ?3 - ${WINDOW_MS})
      < ?4
returning 1 as admitted`;

export const admissionWindowOf = (now: number) => Math.floor(now / WINDOW_MS);

export function clientOf(request: Request): string {
  return request.headers.get("cf-connecting-ip") || "no-address";
}

export async function admitted(
  env: Env,
  kind: "device" | "registration" | "host-client" | "guest" | "guest-session" | "mind",
  request: Request,
  stackBound = 120,
  guest?: string,
) {
  const now = Date.now();
  const client =
    kind === "guest-session" ? guest || null : kind === "host-client" ? null : clientOf(request);
  // a second admission row after a lost answer only spends quota
  const [, added] = await idempotentBatch(env.DB, [
    env.DB.prepare("delete from admissions where created_at <= ?1").bind(now - WINDOW_MS),
    env.DB.prepare(ADMIT).bind(kind, client, now, stackBound, kind === "guest-session" ? 6 : 20),
  ]);
  const allowed = Boolean(added?.results[0]);
  if (!allowed) console.warn({ event: "auth.admission-refused", kind });
  return allowed;
}

export const TOO_MANY =
  "Too many sign-ins were started here just now. Wait ten minutes, then try again.";
