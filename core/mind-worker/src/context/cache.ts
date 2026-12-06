import { sha256Hex, type ItxHostRootContext } from "core-itx";
import { codedError } from "iterate/lib";

// Cloudflare's Cache API is not yet supported for dynamically-loaded workers (its own words, 6 Dec
// 2026), so the mind Worker offers loaded code a match and put of text by key in it.

const MAX_AGE_MOST = 7 * 24 * 60 * 60;
const KEY_CHARS_MOST = 1024;
const BODY_CHARS_MOST = 1 << 20;

export const CACHE_ROOT_DESCRIPTION =
  "Cloudflare's cache, per data centre, for this mind and the calling context: `cache.put(key, { body, contentType, maxAge })` · `cache.match(key)` → { body, contentType } | null. An entry may be gone at any time (evicted at will, another data centre has none, a workers.dev host keeps nothing), so it is never the only copy of anything";

export type CacheEntry = { body: string; contentType: string };

export function cacheRoot(scope: ItxHostRootContext, mindId: string) {
  // on a host that no request from outside names, so nothing but this root answers from it
  const urlOf = async (key: unknown) => {
    if (typeof key !== "string" || !key || key.length > KEY_CHARS_MOST)
      throw codedError(
        "INVALID_INPUT",
        `cache: a key is a string of 1 to ${KEY_CHARS_MOST} characters`,
      );
    const owner = scope.caller().path || scope.path;
    return `https://cache.iterate.invalid/${await sha256Hex(JSON.stringify([mindId, owner, key]))}`;
  };
  return {
    match: async (key: unknown): Promise<CacheEntry | null> => {
      const hit = await caches.default.match(await urlOf(key));
      if (!hit) return null;
      return {
        body: await hit.text(),
        contentType: hit.headers.get("content-type") ?? "",
      };
    },
    put: async (key: unknown, entry: unknown): Promise<{ ok: true }> => {
      const { body, contentType, maxAge } = (entry ?? {}) as Record<
        string,
        unknown
      >;
      if (typeof body !== "string" || body.length > BODY_CHARS_MOST)
        throw codedError(
          "INVALID_INPUT",
          `cache.put: body is a string of at most ${BODY_CHARS_MOST} characters`,
        );
      if (typeof contentType !== "string" || !contentType)
        throw codedError("INVALID_INPUT", "cache.put: contentType is a string");
      if (
        !Number.isInteger(maxAge) ||
        (maxAge as number) < 1 ||
        (maxAge as number) > MAX_AGE_MOST
      )
        throw codedError(
          "INVALID_INPUT",
          `cache.put: maxAge is whole seconds, 1 to ${MAX_AGE_MOST}`,
        );
      await caches.default.put(
        await urlOf(key),
        new Response(body, {
          headers: {
            "content-type": contentType,
            "cache-control": `public, max-age=${maxAge}`,
          },
        }),
      );
      return { ok: true };
    },
  };
}
