// THE BOUNDARY'S ONE RULE (./http.ts): a request on the control-plane hostname is the control plane's,
// and a request on any other hostname goes to the mind, for its config worker.
import { MIND_EGRESS_GATEWAY_PATH, MIND_PROVIDE_EXTERNAL_MIND_HEADER } from "iterate/mind-api";
import type { AuthService } from "iterate/workers";
import { expect, test } from "vitest";
import {
  boundaryResponse,
  EDGE_CACHE_GENERATION,
  EDGE_CACHE_HEADER,
  isControlPlaneRequest,
  type MindTransport,
} from "./http.ts";

const CONFIG = {
  mindId: "a".repeat(64),
  controlPlaneHostname: "iterate.example.com",
  zones: ["example.com", "example.org"],
  ownerEmails: ["ada@elsewhere.example"],
  topology: "full-cloudflare",
};

test.for([
  ["https://iterate.example.com/", true],
  ["https://iterate.example.com/api", true],
  ["https://ITERATE.Example.com/api", true],
  ["https://example.com/", false],
  ["https://dash.example.com/", false],
  ["https://app.iterate.example.com/", false],
  // `iterate` on a second zone is a hostname like any other: one mind has one control-plane hostname
  ["https://iterate.example.org/api", false],
  ["https://example.org/", false],
] as const)("%s is the control plane's: %s", ([url, expected]) => {
  expect(isControlPlaneRequest(new Request(url), CONFIG)).toBe(expected);
});

test("a request on any hostname but the control-plane hostname goes to the mind, whatever its path", async () => {
  const stack = stackOf();
  for (const url of ["https://example.org/api", "https://dash.example.com/secrets/x"])
    expect(await (await stack.answered(url)).text(), url).toBe("the mind's own");
  expect(stack).toMatchObject({
    reachedMind: ["https://example.org/api", "https://dash.example.com/secrets/x"],
    reachedAuth: [],
  });
});

test("a request on the control-plane hostname that is no API or MCP path goes to the auth Worker, and its facts to the mind's log", async () => {
  const stack = stackOf();
  const answer = await stack.answered("https://iterate.example.com/sign-in");
  expect(await answer.text()).toBe("the auth Worker's");
  expect(stack).toMatchObject({
    reachedAuth: ["https://iterate.example.com/sign-in"],
    reachedMind: [],
  });
});

test("a hostname that ends with a dot is refused with 421 before anything else: no bearer or cookie on it reaches the mind's code or a Worker", async () => {
  const stack = stackOf();
  for (const url of [
    // the control-plane hostname with a dot is not equal to it as a string, and must not go to the
    // mind's code with the caller's bearer
    "https://iterate.example.com./api",
    "https://dash.example.org./",
    "http://iterate.example.com./",
  ]) {
    const answer = await stack.answered(url, {
      authorization: "Bearer a-live-token",
      cookie: "__Host-iterate-session=a-live-session",
    });
    expect(answer, url).toMatchObject({ status: 421 });
  }
  expect([stack.reachedMind, stack.reachedAuth, stack.asked]).toEqual([[], [], []]);
});

// what a home lab's launcher sends: the header that says where its session ends
const DIAL = { upgrade: "websocket", [MIND_PROVIDE_EXTERNAL_MIND_HEADER]: "1" };

test("a dial that says it hands in a mind goes to the object that holds the link, unasked: its session authenticates there", async () => {
  const stack = stackOf({ link: true });
  const answer = await stack.answered("https://iterate.example.com/api", DIAL);
  expect(await answer.text()).toBe("the link's session");
  expect(stack).toMatchObject({
    asked: [],
    linked: ["https://iterate.example.com/api"],
    reachedMind: [],
  });
});

test("a stack whose mind is a Worker takes no mind: the dial is refused, and nothing is asked", async () => {
  const stack = stackOf();
  const answer = await stack.answered("https://iterate.example.com/api", DIAL);
  expect(answer).toMatchObject({ status: 403 });
  expect(stack).toMatchObject({ asked: [], linked: [], reachedMind: [] });
});

// THE EGRESS GATEWAY'S PATH (iterate/mind-api `MIND_EGRESS_GATEWAY_PATH`): what a computer dials
// with the ticket that `provideEgressGateway` answered.
const GATEWAY_URL = `https://iterate.example.com${MIND_EGRESS_GATEWAY_PATH}`;
const TICKET_DIAL = { upgrade: "websocket", authorization: "Bearer a-ticket" };

test("a dial of /api/egress-gateway goes to the gateway's Providers entrypoint, unasked: the auth Worker and the mind are not called, and no stamp of a caller goes with it", async () => {
  const stack = stackOf({ gateway: true });
  const answer = await stack.answered(GATEWAY_URL, {
    ...TICKET_DIAL,
    "sec-websocket-protocol": "iterate-egress.v1",
    "x-itx-principal": "a stamp that only the boundary writes",
    cookie: "__Host-iterate-session=live",
  });
  expect(await answer.text()).toBe("the egress gateway's socket");
  expect(stack).toMatchObject({
    asked: [],
    // the ticket and the subprotocol arrive as they were sent; a stamp and a cookie do not
    providerDials: [[GATEWAY_URL, "Bearer a-ticket", "iterate-egress.v1", "websocket", null, null]],
    linked: [],
    reachedMind: [],
    reachedAuth: [],
  });
});

test("a stack with no egress gateway has no such path: 404, and nothing is asked", async () => {
  const stack = stackOf();
  for (const headers of [TICKET_DIAL, {}])
    expect(await stack.answered(GATEWAY_URL, headers)).toMatchObject({ status: 404 });
  expect(stack).toMatchObject({ asked: [], providerDials: [], reachedMind: [], reachedAuth: [] });
});

test("the path is exact: a longer path goes to the mind, as before", async () => {
  const stack = stackOf({ gateway: true });
  for (const url of [`${GATEWAY_URL}/`, `${GATEWAY_URL}/x`])
    expect(await (await stack.answered(url, TICKET_DIAL)).text(), url).toBe("the mind's own");
  expect(stack).toMatchObject({ providerDials: [] });
  expect(stack.reachedMind).toHaveLength(2);
});

test("a request of that path that is no WebSocket upgrade never reaches the gateway: 426", async () => {
  const stack = stackOf({ gateway: true });
  for (const init of [{}, { method: "POST" }]) {
    const answer = await stack.answered(GATEWAY_URL, { authorization: "Bearer a-ticket" }, init);
    expect([answer.status, answer.headers.get("upgrade")]).toEqual([426, "websocket"]);
  }
  expect(stack).toMatchObject({ providerDials: [], asked: [], reachedMind: [] });
});

test.for([
  ["a POST with a member's bearer", { link: false }, { authorization: "Bearer a-member's-token" }],
  ["a GET with a session cookie", { link: false }, { cookie: "__Host-iterate-session=live" }],
  [
    "a request that names the hand-in and is no upgrade",
    { link: true },
    { [MIND_PROVIDE_EXTERNAL_MIND_HEADER]: "1" },
  ],
] as const)(
  "the API is a WebSocket alone: %s is refused with 426, and neither the mind nor the auth Worker is asked",
  async ([, transport, headers]) => {
    const stack = stackOf(transport);
    const answer = await stack.answered("https://iterate.example.com/api", headers);
    expect([answer.status, answer.headers.get("upgrade")]).toEqual([426, "websocket"]);
    expect(stack).toMatchObject({ asked: [], linked: [], reachedMind: [], reachedAuth: [] });
  },
);

test("under /api/ the rest is the mind's, as a plain request: a signed file URL reaches it with no credential", async () => {
  const stack = stackOf();
  const answer = await stack.answered("https://iterate.example.com/api/files/x?signature=s", {
    cookie: "__Host-iterate-session=live",
  });
  expect(await answer.text()).toBe("the mind's own");
  expect(stack).toMatchObject({
    reachedMind: ["https://iterate.example.com/api/files/x?signature=s"],
  });
});

test("the header means nothing off the API's own address: the MCP server answers as it does for any caller", async () => {
  const stack = stackOf({ link: true });
  const answer = await stack.answered("https://iterate.example.com/mcp", {
    ...DIAL,
    authorization: "Bearer the-home-lab's-token",
  });
  expect(answer).toMatchObject({ status: 401 });
  expect(stack).toMatchObject({
    asked: [["the-home-lab's-token", "https://iterate.example.com/mcp"]],
    linked: [],
  });
});

// THE MIND'S OWN REQUEST (iterate/lib `ITX_OWN_HEADER`): only the Door's argument says it, after
// the strip, and only the mind's hosts are told; nothing from outside can say it.
test("only the Door's own request to a host of the mind carries the own stamp and its mark: one from outside that writes both, and an own request to the control plane, carry neither anywhere", async () => {
  const reached: [string, string | null, string | null][] = [];
  const heard = (where: string) => async (request: Request) => {
    reached.push([
      `${where} ${new URL(request.url).pathname}`,
      request.headers.get("x-itx-own"),
      request.headers.get("x-iterate-cause"),
    ]);
    return new Response("ok");
  };
  const env = {
    ITERATE: JSON.stringify(CONFIG),
    AUTH: { fetch: heard("auth"), whoIs: async () => null } as Partial<AuthService>,
  } as Parameters<typeof boundaryResponse>[1];
  const mind = { fetch: heard("mind"), append: async () => {} } as Partial<MindTransport>;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const ask = (url: string, own?: true) =>
    boundaryResponse(
      new Request(url, { headers: { "x-itx-own": "1", "X-Iterate-Cause": "a mark" } }),
      env,
      ctx,
      mind as MindTransport,
      own && { own },
    );
  await ask("https://app.example.org/own", true);
  await ask("https://app.example.org/outside");
  await ask("https://iterate.example.com/sign-in", true);
  await ask("https://iterate.example.com/api/webhooks/github", true);
  expect(reached).toEqual([
    ["mind /own", "1", "a mark"],
    ["mind /outside", null, null],
    ["auth /sign-in", null, null],
    ["mind /api/webhooks/github", null, null],
  ]);
});

/** A stack whose auth Worker and mind say that they were reached. `asked`: each token the auth
 *  Worker was asked about, with the audience. `link`: the mind runs elsewhere, and `linked` is
 *  each dial that the boundary let in. The home lab's token is live for the audience of the right
 *  to hand in a mind alone. */
function stackOf({ link = false, gateway = false } = {}) {
  /** each dial that reached the egress gateway's entrypoint for its providers: its URL, its ticket,
   *  its subprotocol, its upgrade, a caller's stamp, a cookie */
  const providerDials: (string | null)[][] = [];
  const reachedAuth: string[] = [];
  const reachedMind: string[] = [];
  const asked: string[][] = [];
  const linked: string[] = [];
  const env = {
    ITERATE: JSON.stringify(CONFIG),
    AUTH: {
      fetch: async (request: Request) => {
        reachedAuth.push(request.url);
        return new Response("the auth Worker's");
      },
      whoIs: async (token: string, resource: string) => {
        asked.push([token, resource]);
        const audience = {
          "the-home-lab's-token": "/api/provide-connect",
          "a-member's-token": "/api",
        }[token];
        return resource === `https://iterate.example.com${audience}`
          ? {
              principal: { actor: "user_ada" },
              grant: "grant_1",
              expiresAt: 1_800_000_000,
              member: true,
            }
          : null;
      },
    } as Partial<AuthService>,
    ...(gateway && {
      EGRESS_GATEWAY_PROVIDERS: {
        fetch: async (dial: Request) => {
          providerDials.push([
            dial.url,
            dial.headers.get("authorization"),
            dial.headers.get("sec-websocket-protocol"),
            dial.headers.get("upgrade"),
            dial.headers.get("x-itx-principal"),
            dial.headers.get("cookie"),
          ]);
          return new Response("the egress gateway's socket");
        },
      },
    }),
  } as Parameters<typeof boundaryResponse>[1];
  const mind = {
    fetch: async (request: Request) => {
      reachedMind.push(request.url);
      return new Response("the mind's own");
    },
    append: async () => {},
    ...(link && {
      link: async (dial: Request) => {
        linked.push(dial.url);
        return new Response("the link's session");
      },
    }),
  } as Partial<MindTransport> as MindTransport;
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  return {
    answered: (url: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
      boundaryResponse(new Request(url, { ...init, headers }), env, ctx, mind),
    reachedAuth,
    reachedMind,
    asked,
    linked,
    providerDials,
  };
}

// THE EDGE CACHE (./http.ts `edgeCachedPublicImmutable`). `cache: null`: a Worker with no
// `caches.default`. `misses`: a cache that takes every put and never answers one (workers.dev).
function edgeOf({ cache = "works" }: { cache?: "works" | "misses" | null } = {}) {
  const store = new Map<string, Response>();
  const puts: string[] = [];
  const deletes: string[] = [];
  const fakeCache = {
    async match(req: Request) {
      return cache === "misses" ? undefined : store.get(req.url)?.clone();
    },
    async put(req: Request, res: Response) {
      if (req.method !== "GET") throw new TypeError("Cache API only accepts GET requests");
      puts.push(req.url);
      store.set(req.url, res.clone());
    },
    async delete(req: Request) {
      deletes.push(req.url);
      return store.delete(req.url);
    },
  };
  const pending: Promise<unknown>[] = [];
  const env = {
    ITERATE: JSON.stringify(CONFIG),
    AUTH: { fetch: async () => new Response("auth"), whoIs: async () => null } as Partial<AuthService>,
  } as Parameters<typeof boundaryResponse>[1];
  const ctx = {
    waitUntil: (work: Promise<unknown>) => void pending.push(work),
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const reachedMind: string[] = [];
  return {
    store,
    puts,
    deletes,
    reachedMind,
    /** One request, answered by the boundary with `answer` as the mind's. */
    async asked(
      answer: (request: Request) => Response,
      url: string,
      init: RequestInit = {},
      options: { own?: true } = {},
    ) {
      const mind = {
        fetch: async (request: Request) => {
          reachedMind.push(`${request.method} ${request.url}`);
          return answer(request);
        },
        append: async () => {},
      } as Partial<MindTransport> as MindTransport;
      const prev = (globalThis as { caches?: unknown }).caches;
      (globalThis as { caches?: unknown }).caches = cache ? { default: fakeCache } : undefined;
      try {
        const response = await boundaryResponse(new Request(url, init), env, ctx, mind, options);
        await Promise.all(pending.splice(0));
        return response;
      } finally {
        (globalThis as { caches?: unknown }).caches = prev;
      }
    },
  };
}

const FOR_GOOD = "public, max-age=31536000, immutable";
const MODULE = "https://app.example.com/stdlib@abc/ui/index.js";
const answering =
  (headers: Record<string, string>, body = "the module") =>
  () =>
    new Response(body, { headers });

test("the edge cache stores a public, immutable answer whoever asked, and a request with no cookie then gets it with no auth and no mind", async () => {
  const edge = edgeOf();
  const first = await edge.asked(answering({ "cache-control": FOR_GOOD, etag: '"v1"' }), MODULE, {
    headers: { cookie: "__Host-iterate-session=a-member" },
  });
  expect(await first.text()).toBe("the module");
  expect(first.headers.has(EDGE_CACHE_HEADER)).toBe(false);
  expect(edge.puts).toHaveLength(1);
  // the key: the whole URL and the generation, under the boundary's own prefix
  expect(edge.puts[0]).toBe(
    `https://app.example.com/.iterate/edge-cache/${EDGE_CACHE_GENERATION}?url=${encodeURIComponent(MODULE)}`,
  );

  const stranger = await edge.asked(answering({ "cache-control": "no-store" }, "not this"), MODULE);
  expect(await stranger.text()).toBe("the module");
  expect(stranger.headers.get(EDGE_CACHE_HEADER)).toBe("hit");
  expect(stranger.headers.get("cache-control")).toBe(FOR_GOOD);
  expect(edge.reachedMind).toHaveLength(1);

  // HEAD and a matching If-None-Match are answered from the GET's entry
  const head = await edge.asked(answering({}), MODULE, { method: "HEAD" });
  expect([head.status, await head.text(), head.headers.get("etag")]).toEqual([200, "", '"v1"']);
  const same = await edge.asked(answering({}), MODULE, { headers: { "if-none-match": '"v1"' } });
  expect([same.status, same.headers.get(EDGE_CACHE_HEADER)]).toEqual([304, "hit"]);
  const weak = await edge.asked(answering({}), MODULE, { headers: { "if-none-match": 'W/"v1"' } });
  expect(weak.status).toBe(304);
  expect(edge.reachedMind).toHaveLength(1);
});

test("the edge cache's key is the whole URL: another query, host or path is another entry", async () => {
  const edge = edgeOf();
  await edge.asked(answering({ "cache-control": FOR_GOOD }), `${MODULE}?v=1`);
  for (const other of [
    MODULE,
    `${MODULE}?v=2`,
    "https://dash.example.com/stdlib@abc/ui/index.js?v=1",
    "https://app.example.com/stdlib@abd/ui/index.js?v=1",
  ])
    expect(await (await edge.asked(answering({}, "the mind's"), other)).text(), other).toBe("the mind's");
  expect(await (await edge.asked(answering({}, "the mind's"), `${MODULE}?v=1`)).text()).toBe("the module");
});

test.for([
  ["a member-only answer with no Cache-Control", {}],
  ["public with no immutable", { "cache-control": "public, max-age=31536000" }],
  ["immutable with no public", { "cache-control": "max-age=31536000, immutable" }],
  ["private, immutable", { "cache-control": "private, max-age=31536000, immutable" }],
  ["public, immutable, no-store", { "cache-control": `${FOR_GOOD}, no-store` }],
  ["an answer that sets a cookie", { "cache-control": FOR_GOOD, "set-cookie": "seen=1" }],
  ["Vary: Origin", { "cache-control": FOR_GOOD, vary: "Origin" }],
  ["Vary: Cookie", { "cache-control": FOR_GOOD, vary: "Accept-Encoding, Cookie" }],
  ["Vary: User-Agent", { "cache-control": FOR_GOOD, vary: "User-Agent" }],
] as const)("the edge cache never stores and never serves %s", async ([, headers]) => {
  const edge = edgeOf();
  for (const cookie of ["__Host-iterate-session=a-member", ""]) {
    const answer = await edge.asked(answering(headers, "for a member"), MODULE, {
      headers: cookie ? { cookie } : {},
    });
    expect(await answer.text()).toBe("for a member");
    expect(answer.headers.has(EDGE_CACHE_HEADER)).toBe(false);
  }
  expect(edge.puts).toEqual([]);
  expect(edge.reachedMind).toHaveLength(2);

  // such an answer that is in the cache all the same (an older rule stored it) is deleted, not served
  const key = `https://app.example.com/.iterate/edge-cache/${EDGE_CACHE_GENERATION}?url=${encodeURIComponent(MODULE)}`;
  edge.store.set(key, new Response("stored once", { headers }));
  expect(await (await edge.asked(answering({}, "the mind's"), MODULE)).text()).toBe("the mind's");
  expect(edge.deletes).toEqual([key]);
});

test("the edge cache stores no answer that is not 200, and none of a HEAD, a Range request, a WebSocket upgrade or the mind's own request", async () => {
  const edge = edgeOf();
  const good = { "cache-control": FOR_GOOD };
  await edge.asked(() => new Response("gone", { status: 404, headers: good }), MODULE);
  await edge.asked(() => new Response(null, { status: 304, headers: good }), MODULE);
  await edge.asked(answering(good), MODULE, { method: "HEAD" });
  await edge.asked(answering(good), MODULE, { method: "POST" });
  await edge.asked(answering(good), MODULE, { headers: { range: "bytes=0-1" } });
  await edge.asked(answering(good), MODULE, { headers: { upgrade: "websocket" } });
  await edge.asked(answering(good), MODULE, {}, { own: true });
  await edge.asked(answering(good), "https://app.example.com/.well-known/x");
  expect(edge.puts).toEqual([]);

  // and a stored answer goes to none of: a Range request, an upgrade, a write
  await edge.asked(answering(good), MODULE);
  expect(edge.puts).toHaveLength(1);
  const never: RequestInit[] = [
    { headers: { range: "bytes=0-1" } },
    { headers: { upgrade: "websocket" } },
    { method: "POST" },
  ];
  for (const init of never)
    expect(await (await edge.asked(answering({}, "the mind's"), MODULE, init)).text()).toBe("the mind's");
  // the mind's own request reads what a visitor's stored
  const own = await edge.asked(answering({}, "the mind's"), MODULE, {}, { own: true });
  expect(await own.text()).toBe("the module");
});

test("the edge cache stores the answer as it left the boundary: a session cookie that the mind set is in no hit", async () => {
  const edge = edgeOf();
  const first = await edge.asked(
    answering({ "cache-control": FOR_GOOD, "set-cookie": "__Host-iterate-session=forged; Path=/" }),
    MODULE,
  );
  expect(first.headers.has("set-cookie")).toBe(false);
  expect(edge.puts).toHaveLength(1);
  const hit = await edge.asked(answering({}), MODULE);
  expect(hit.headers.get(EDGE_CACHE_HEADER)).toBe("hit");
  expect(hit.headers.has("set-cookie")).toBe(false);
  expect([...edge.store.values()][0]!.headers.has("set-cookie")).toBe(false);
});

test("an entry of another generation of the edge cache is a miss", async () => {
  const edge = edgeOf();
  const older = Number(EDGE_CACHE_GENERATION) - 1;
  for (const key of [
    MODULE,
    `https://app.example.com/.iterate/edge-cache/${older}?url=${encodeURIComponent(MODULE)}`,
  ])
    edge.store.set(key, new Response("of the older rule", { headers: { "cache-control": FOR_GOOD } }));
  const answer = await edge.asked(answering({ "cache-control": FOR_GOOD }, "of this one"), MODULE);
  expect(await answer.text()).toBe("of this one");
  expect(answer.headers.has(EDGE_CACHE_HEADER)).toBe(false);
});

test.for([["misses"], [null]] as const)(
  "with a cache that %s, every request is answered by the mind as before",
  async ([cache]) => {
    const edge = edgeOf({ cache });
    for (const init of [{}, { method: "HEAD" }, { headers: { "if-none-match": '"v1"' } }]) {
      const answer = await edge.asked(
        answering({ "cache-control": FOR_GOOD, etag: '"v1"' }),
        MODULE,
        init,
      );
      expect(answer.status).toBe(200);
      expect(answer.headers.has(EDGE_CACHE_HEADER)).toBe(false);
    }
    expect(edge.reachedMind).toHaveLength(3);
  },
);
