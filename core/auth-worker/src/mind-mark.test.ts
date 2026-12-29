import { waitUntil } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type { Env } from "./env.ts";
import { launchOf, mindMarkOf } from "./mind-mark.ts";
import { configVars } from "./test-support/index.ts";

const KEY = "iterate-mind-mark";

function makeEnv(initial?: Record<string, unknown>) {
  const kv = new Map<string, string>(
    initial ? [[KEY, JSON.stringify(initial)]] : [],
  );
  const env = {
    ...configVars(),
    OAUTH_KV: {
      get: async (key: string, type?: string) => {
        const raw = kv.get(key) ?? null;
        return raw && type === "json" ? JSON.parse(raw) : raw;
      },
      put: async (key: string, value: string) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
    },
  } as unknown as Env;
  return { env, kv };
}

function captureWaitUntil() {
  const held: Promise<unknown>[] = [];
  vi.spyOn(waitUntil as unknown as { hold: (p: Promise<unknown>) => void }, "hold").mockImplementation(
    (p) => void held.push(p),
  );
  return async () => void (await Promise.all(held));
}


const app = "https://view.example.com";
const stale = { icon: null, application: app, askAfter: 0 };

it("a sign-in before first publication cannot hide the new app", async () => {
  for (const first of [new Response(null, { status: 404 }), new Response("{bad json"), new Error("offline")]) {
    const { env, kv } = makeEnv();
    vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(async () => {
      if (first instanceof Error) throw first;
      return first;
    }).mockResolvedValueOnce(Response.json({ application: app })));
    expect(await mindMarkOf(env)).toBeNull();
    expect(kv.has(KEY)).toBe(false);
    expect((await launchOf(env)).application).toBe(app);
  }
});

it("checks again at launch even if an empty result was cached", async () => {
  const { env } = makeEnv({ icon: null, askAfter: Date.now() + 300_000 });
  vi.stubGlobal("fetch", async () => Response.json({ application: app }));
  expect((await launchOf(env)).application).toBe(app);
});

it("keeps the app across a transient error, clears it on removal and rejects other origins", async () => {
  const { env, kv } = makeEnv(stale);
  const flush = captureWaitUntil();
  vi.stubGlobal("fetch", vi.fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ application: "https://other.example" })));
  expect((await launchOf(env)).application).toBe(app);
  await flush();
  expect(JSON.parse(kv.get(KEY)!).application).toBe(app);
  kv.set(KEY, JSON.stringify(stale));
  expect((await launchOf(env)).application).toBe(app);
  await flush();
  expect(kv.has(KEY)).toBe(false);
  expect((await launchOf(env)).application).toBeNull();
});
