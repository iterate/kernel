import { failureKind, retryPlatformFailures, UPSTREAM_ONCE } from "iterate/platform-retry";

export const text = (value: string) =>
  value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

export const initialsOf = (name: string) =>
  [...name.replace(/[^\p{L}\p{N}]/gu, "")].slice(0, 2).join("").toUpperCase() || "?";

export function noStoreJson(body: unknown, status = 200, headers = new Headers()) {
  headers.set("cache-control", "no-store");
  return Response.json(body, { status, headers });
}

export function seeOther(location: string, headers = new Headers()) {
  headers.set("location", location);
  headers.set("cache-control", "no-store");
  return new Response(null, { status: 303, headers });
}

// A batch whose rows a second run leaves as the first left them: D1's "Network connection lost"
// in a storage blip gets one more try.
export const idempotentBatch = <T>(db: D1Database, statements: D1PreparedStatement[]) =>
  retryPlatformFailures(() => db.batch<T>(statements), {
    area: "auth.d1",
    schedule: UPSTREAM_ONCE,
    idempotent: true,
    kind: failureKind,
    describe: () => ({ statements: statements.length }),
  });
