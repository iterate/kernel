// cache.test.ts — the cache that the mind Worker offers loaded code, in workerd with its own Cache
// API (./fixtures/cache.ts).
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

test(
  "a put is matched from a later request; another key, and another context miss; no context is woken",
  { timeout: 60_000 },
  async () => {
    await using runtime = await worker();
    const ask = async (call: unknown[], at = "/agents/a") =>
      (
        await runtime.dispatchFetch(`http://mind.example/call?at=${at}`, {
          method: "POST",
          body: JSON.stringify(call),
        })
      ).json();
    const key = `page:${crypto.randomUUID()}`;
    const entry = {
      body: "<html>kept</html>",
      contentType: "text/html",
      maxAge: 600,
    };

    expect(await ask(["match", key])).toEqual({ answer: null });
    expect(await ask(["put", key, entry])).toEqual({ answer: { ok: true } });
    expect(await ask(["match", key])).toEqual({
      answer: { body: entry.body, contentType: "text/html" },
    });
    expect(await ask(["match", `${key}-other`])).toEqual({ answer: null });
    expect(await ask(["match", key], "/agents/b")).toEqual({ answer: null });

    for (const at of ["/agents/a", "/agents/b", "/"])
      expect(
        await (
          await runtime.dispatchFetch(`http://mind.example/rows?at=${at}`)
        ).json(),
      ).toEqual([]);
  },
);

test(
  "a key, a body, a content type or a max age out of bounds is refused in words, and nothing is kept",
  { timeout: 60_000 },
  async () => {
    await using runtime = await worker();
    const ask = async (call: unknown[]) =>
      (
        await runtime.dispatchFetch("http://mind.example/call?at=/agents/a", {
          method: "POST",
          body: JSON.stringify(call),
        })
      ).json();
    const entry = { body: "kept", contentType: "text/html", maxAge: 600 };

    expect(await ask(["match", ""])).toEqual({
      error: expect.stringMatching(/a key is a string of 1 to 1024 characters/),
    });
    expect(await ask(["put", "k".repeat(1025), entry])).toEqual({
      error: expect.stringMatching(/a key is a string/),
    });
    expect(
      await ask(["put", "k", { ...entry, body: "b".repeat((1 << 20) + 1) }]),
    ).toEqual({ error: expect.stringMatching(/body is a string of at most/) });
    expect(await ask(["put", "k", { ...entry, contentType: "" }])).toEqual({
      error: expect.stringMatching(/contentType is a string/),
    });
    expect(
      await ask(["put", "k", { ...entry, maxAge: 7 * 24 * 60 * 60 + 1 }]),
    ).toEqual({
      error: expect.stringMatching(/maxAge is whole seconds, 1 to 604800/),
    });
    expect(await ask(["match", "k"])).toEqual({ answer: null });
  },
);

async function worker() {
  const fixture = await build({
    entryPoints: [
      fileURLToPath(new URL("./fixtures/cache.ts", import.meta.url).href),
    ],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: [
            "nodejs_compat",
            "allow_irrevocable_stub_storage",
          ],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": {
                type: "esm" as const,
                contents: fixture.outputFiles[0]!.text,
              },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: {
              type: "durable-object",
              storage: "sqlite",
            },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, {
    [Symbol.asyncDispose]: () => runtime.dispose(),
  });
}
