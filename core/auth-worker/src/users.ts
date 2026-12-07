import { idempotentBatch } from "./util.ts";

export async function userOf(
  db: D1Database,
  email: string,
): Promise<{ id: string; email: string }> {
  const [, found] = await idempotentBatch<{ id: string; email: string }>(db, [
    db
      .prepare("insert into users (id, email) values (?1, ?2) on conflict (email) do nothing")
      .bind(`user_${crypto.randomUUID().replaceAll("-", "")}`, email),
    db.prepare("select id, email from users where email = ?1").bind(email),
  ]);
  const user = found?.results[0];
  if (!user) throw new Error("the person's row was not kept");
  return user;
}
