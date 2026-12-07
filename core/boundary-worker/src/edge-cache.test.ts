import { afterEach, expect, test } from "vitest";
import type { AuthService } from "iterate/workers";
import { boundaryResponse, type MindTransport } from "./http.ts";
import type { DoorEnv } from "./env.ts";

const config = {
  mindId: "a".repeat(64),
  controlPlaneHostname: "iterate.mind.example",
  zones: ["mind.example"],
  ownerEmails: ["ada@mind.example"],
  topology: "full-cloudflare" as const,
};

const prevCaches = (globalThis as { caches?: unknown }).caches;
afterEach(() => {
  (globalThis as { caches?: unknown }).caches = prevCaches;
});

function installCache() {
  const store = new Map<string, { body: ArrayBuffer; status: number; headers: [string, string][] }>();
  const cache = {
    async match(key: Request | string) {
      const url = typeof key === "string" ? key : key.url;
      const entry = store.get(url);
      if (!entry) return undefined;
      return new Response(entry.body.slice(0), { status: entry.status, headers: entry.headers });
    },
    async put(key: Request | string, response: Response) {
      const url = typeof key === "string" ? key : key.url;
      store.set(url, {
        body: await response.arrayBuffer(),
        status: response.status,
        headers: [...response.headers.entries()],
      });
    },
    async delete(key: Request | string) {
      const url = typeof key === "string" ? key : key.url;
      return store.delete(url);
    },
  };
  (globalThis as { caches?: unknown }).caches = { default: cache };
  return { store };
}

function makeHarness(mindFetch: (req: Request) => Promise<Response>) {
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      pending.push(p);
    },
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const auth = {
    async whoIs(token: string) {
      if (token !== "member-tok") return null;
      return {
        principal: { actor: "user_ada", email: "ada@mind.example" },
        member: true,
        method: "passkey",
        name: "Ada",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      };
    },
  } as unknown as AuthService;
  const env = { ITERATE: JSON.stringify(config), AUTH: auth } as unknown as DoorEnv;
  const mind = { fetch: mindFetch } as unknown as MindTransport;
  return { env, ctx, mind, flush: () => Promise.all(pending.splice(0)) };
}

test("public timed HTML caches for anonymous visitors, answers 304 on If-None-Match, and bypasses on hard refresh or JSON Accept", async () => {
  const { store } = installCache();
  let originCalls = 0;
  const { env, ctx, mind, flush } = makeHarness(async (req) => {
    originCalls += 1;
    if (req.headers.get("accept") === "application/json") {
      return Response.json({ call: originCalls }, { headers: { "cache-control": "no-store", vary: "accept, cookie" } });
    }
    return new Response(`<html>v${originCalls}</html>`, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
        vary: "cookie",
        etag: `"blog-v${originCalls}"`,
      },
    });
  });

  const first = await boundaryResponse(new Request("https://blog.mind.example/"), env, ctx, mind);
  await flush();
  expect(first.status).toBe(200);
  expect(await first.text()).toBe("<html>v1</html>");
  expect(first.headers.get("x-iterate-edge-cache")).toBeNull();
  expect(store.size).toBe(1);

  const second = await boundaryResponse(new Request("https://blog.mind.example/"), env, ctx, mind);
  expect(second.status).toBe(200);
  expect(second.headers.get("x-iterate-edge-cache")).toBe("hit");
  expect(second.headers.get("vary")).toBe("cookie");
  expect(await second.text()).toBe("<html>v1</html>");
  expect(originCalls).toBe(1);

  const cond = await boundaryResponse(
    new Request("https://blog.mind.example/", { headers: { "if-none-match": 'W/"blog-v1"' } }),
    env,
    ctx,
    mind,
  );
  expect(cond.status).toBe(304);
  expect(cond.headers.get("x-iterate-edge-cache")).toBe("hit");
  expect(await cond.text()).toBe("");
  expect(originCalls).toBe(1);

  const json = await boundaryResponse(
    new Request("https://blog.mind.example/", { headers: { accept: "application/json" } }),
    env,
    ctx,
    mind,
  );
  expect(json.status).toBe(200);
  expect(await json.json()).toEqual({ call: 2 });
  expect(originCalls).toBe(2);

  const bust = await boundaryResponse(
    new Request("https://blog.mind.example/", { headers: { "cache-control": "no-cache" } }),
    env,
    ctx,
    mind,
  );
  await flush();
  expect(bust.status).toBe(200);
  expect(await bust.text()).toBe("<html>v3</html>");
  expect(originCalls).toBe(3);
});

test("member pages are never stored in the edge cache and a visitor never gets a member 200 or 304", async () => {
  const { store } = installCache();
  let originCalls = 0;
  const { env, ctx, mind, flush } = makeHarness(async (req) => {
    originCalls += 1;
    const isMember = req.headers.has("x-itx-principal");
    if (isMember) {
      return new Response("<html>MEMBER-SECRET-DATA</html>", {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "private, no-cache",
          vary: "cookie",
          etag: '"member-etag"',
        },
      });
    }
    return new Response("<html>PUBLIC-BLOG</html>", {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
        vary: "cookie",
        etag: '"public-etag"',
      },
    });
  });

  // 1. Member loads page first: MUST NOT enter edge cache.
  const memberRes = await boundaryResponse(
    new Request("https://blog.mind.example/", { headers: { cookie: "__Host-iterate-session=member-tok" } }),
    env,
    ctx,
    mind,
  );
  await flush();
  expect(memberRes.status).toBe(200);
  expect(await memberRes.text()).toBe("<html>MEMBER-SECRET-DATA</html>");
  expect(store.size).toBe(0);

  // 2. Visitor sends member's ETag: MUST NOT get 304 or member body.
  const visitorRes = await boundaryResponse(
    new Request("https://blog.mind.example/", { headers: { "if-none-match": '"member-etag"' } }),
    env,
    ctx,
    mind,
  );
  await flush();
  expect(visitorRes.status).toBe(200);
  expect(await visitorRes.text()).toBe("<html>PUBLIC-BLOG</html>");
  expect(store.size).toBe(1);

  // 3. Member loads page again while public cache is warm: MUST NOT get visitor's cached HTML.
  const memberAgain = await boundaryResponse(
    new Request("https://blog.mind.example/", { headers: { cookie: "__Host-iterate-session=member-tok" } }),
    env,
    ctx,
    mind,
  );
  await flush();
  expect(memberAgain.status).toBe(200);
  expect(memberAgain.headers.get("x-iterate-edge-cache")).toBeNull();
  expect(await memberAgain.text()).toBe("<html>MEMBER-SECRET-DATA</html>");
  expect(originCalls).toBe(3);

  // 4. Even if origin mistakenly sent public cache-control on a member request, boundary never stores it.
  const { store: store2 } = installCache();
  const h2 = makeHarness(async () =>
    new Response("<html>MISLABELED-MEMBER</html>", {
      headers: { "content-type": "text/html", "cache-control": "public, max-age=60", vary: "cookie" },
    }),
  );
  await boundaryResponse(
    new Request("https://dash.mind.example/", { headers: { cookie: "__Host-iterate-session=member-tok" } }),
    h2.env,
    h2.ctx,
    h2.mind,
  );
  await h2.flush();
  expect(store2.size).toBe(0);
});

test("timed HIT restores origin Cache-Control and ETag when edge cache overrides TTL or drops ETag", async () => {
  const { store } = installCache();
  let originCalls = 0;
  const { env, ctx, mind, flush } = makeHarness(async () => {
    originCalls += 1;
    return new Response("<html>PUBLIC-ABOUT</html>", {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=300",
        etag: '"site-abc.stamp1"',
      },
    });
  });

  const first = await boundaryResponse(new Request("https://mind.example/about"), env, ctx, mind);
  await flush();
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("public, max-age=300");
  expect(store.size).toBe(1);

  // Simulate Cloudflare zone Browser Cache TTL rewriting stored Cache-Control to 14400 and dropping ETag.
  for (const entry of store.values()) {
    entry.headers = entry.headers
      .filter(([name]) => name !== "etag")
      .map(([name, value]) => (name === "cache-control" ? [name, "public, max-age=14400"] : [name, value]));
  }

  const hit = await boundaryResponse(new Request("https://mind.example/about"), env, ctx, mind);
  expect(hit.status).toBe(200);
  expect(hit.headers.get("x-iterate-edge-cache")).toBe("hit");
  expect(hit.headers.get("cache-control")).toBe("public, max-age=300");
  expect(hit.headers.get("etag")).toBe('"site-abc.stamp1"');
  expect(hit.headers.get("x-iterate-edge-cache-control")).toBeNull();
  expect(hit.headers.get("x-iterate-edge-etag")).toBeNull();
  expect(originCalls).toBe(1);

  const cond = await boundaryResponse(
    new Request("https://mind.example/about", { headers: { "if-none-match": 'W/"site-abc.stamp1"' } }),
    env,
    ctx,
    mind,
  );
  expect(cond.status).toBe(304);
  expect(cond.headers.get("cache-control")).toBe("public, max-age=300");
  expect(cond.headers.get("etag")).toBe('"site-abc.stamp1"');
  expect(originCalls).toBe(1);
});
