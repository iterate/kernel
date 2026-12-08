import { expect, test } from "vitest";
import { mindHostResponse } from "./host-session.ts";
import { boundaryResponse, type MindTransport } from "./http.ts";
import type { DoorEnv } from "./env.ts";
import type { AuthService } from "iterate/workers";
import type { MindConfig } from "iterate/mind-config";

const CONFIG: MindConfig = {
  mindId: "a".repeat(64),
  controlPlaneHostname: "iterate.example.com",
  zones: ["example.com"],
  topology: "cloudflare",
  identity: "simple",
} as unknown as MindConfig;

const NO_AUTH = {
  fetch: async () => new Response("auth", { status: 200 }),
  whoIs: async () => null,
  isMember: async () => false,
  memberList: async () => [],
  browserSession: async () => null,
  identityLog: async () => new Response("identity-log", { status: 200 }),
  identityFactsToDeliver: async () => [],
  identityFactsDelivered: async () => {},
  verify: async () => ({ refused: "no" }),
  sign: async () => ({}) as never,
  mindOfSignedRequest: async () => ({ refused: "no" }),
  mindOfToken: async () => null,
  proposeStatement: async () => ({ draft: "", signAt: "", expires: 0 }),
} as unknown as AuthService;

test("no /.iterate/* shadow paths exist on non-control-plane hosts: every /.iterate/* path forwards to the mind", async () => {
  const forwarded: string[] = [];
  const ask = (path: string, method = "GET", headers: Record<string, string> = {}) =>
    mindHostResponse(
      new Request(`https://demo.example.com${path}`, { method, headers }),
      { auth: NO_AUTH, config: CONFIG },
      async (req) => {
        forwarded.push(`${req.method} ${new URL(req.url).pathname}`);
        return new Response("mind", { status: 200 });
      },
    );

  const paths: Array<[string, string?, Record<string, string>?]> = [
    ["/.iterate/itx", "GET", { upgrade: "websocket", origin: "https://demo.example.com" }],
    ["/.iterate/client.js"],
    ["/.iterate/birth"],
    ["/.iterate/host-code/begin", "POST", { origin: "https://demo.example.com" }],
    ["/.iterate/host-code", "POST", { origin: "https://demo.example.com" }],
    ["/.iterate/callback"],
    ["/.iterate/sign-out", "POST", { origin: "https://demo.example.com" }],
    ["/.iterate/signed-out"],
    ["/.iterate/guest", "POST", { origin: "https://demo.example.com" }],
  ];
  for (const [path, method, headers] of paths) {
    const res = await ask(path, method, headers);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("mind");
  }
  expect(forwarded).toEqual([
    "GET /.iterate/itx",
    "GET /.iterate/client.js",
    "GET /.iterate/birth",
    "POST /.iterate/host-code/begin",
    "POST /.iterate/host-code",
    "GET /.iterate/callback",
    "POST /.iterate/sign-out",
    "GET /.iterate/signed-out",
    "POST /.iterate/guest",
  ]);
});

test("app 401 with Bearer realm=iterate passes straight through without boundary redirect", async () => {
  const res = await mindHostResponse(
    new Request("https://demo.example.com/", {
      headers: {
        accept: "text/html",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    }),
    { auth: NO_AUTH, config: CONFIG },
    async () =>
      new Response("app-unauthorized", {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="iterate"' },
      }),
  );
  expect(res.status).toBe(401);
  expect(await res.text()).toBe("app-unauthorized");
  expect(res.headers.get("location")).toBeNull();
});

test("/.well-known/iterate stays reserved on non-control-plane hosts", async () => {
  const forwarded: string[] = [];
  const res = await mindHostResponse(
    new Request("https://demo.example.com/.well-known/iterate"),
    { auth: NO_AUTH, config: CONFIG },
    async (req) => {
      forwarded.push(new URL(req.url).pathname);
      return new Response("spoofed", { status: 200 });
    },
  );
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("identity-log");
  expect(forwarded).toEqual([]);
});

test("control-plane /sdk.js, /capnweb.js and /birth forward to mind with CORS * and stripped credentials", async () => {
  const seen: Request[] = [];
  const mind = {
    fetch: async (req: Request) => {
      seen.push(req);
      const { pathname } = new URL(req.url);
      if (pathname === "/sdk.js") {
        return new Response('export * from "/sdk.js?v=abc123";\n', {
          headers: {
            "content-type": "text/javascript; charset=utf-8",
            "access-control-allow-origin": "*",
            "cross-origin-resource-policy": "cross-origin",
            "set-cookie": "sneaky=1",
          },
        });
      }
      if (pathname === "/birth") {
        return new Response('data: {"status":"created"}\n\n', {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "access-control-allow-origin": "*",
          },
        });
      }
      if (pathname === "/api/ticket") {
        return Response.json(
          { access_token: "itgs_1" },
          { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } },
        );
      }
      return new Response("Not found", { status: 404 });
    },
  } as unknown as MindTransport;

  const env = {
    ITERATE: JSON.stringify({
      mindId: "a".repeat(64),
      controlPlaneHostname: "iterate.example.com",
      zones: ["example.com"],
      ownerEmails: ["ada@elsewhere.example"],
      topology: "full-cloudflare",
    }),
    AUTH: NO_AUTH,
    SECRETS: {} as never,
    TELEMETRY: {} as never,
  } as unknown as DoorEnv;
  const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

  const sdkRes = await boundaryResponse(
    new Request("https://iterate.example.com/sdk.js", {
      headers: { cookie: "__Host-iterate-session=secret", authorization: "Bearer secret" },
    }),
    env,
    ctx,
    mind,
  );
  expect(sdkRes.status).toBe(200);
  expect(sdkRes.headers.get("access-control-allow-origin")).toBe("*");
  expect(sdkRes.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
  expect(sdkRes.headers.get("set-cookie")).toBeNull();
  expect(seen[0]!.headers.get("cookie")).toBeNull();
  expect(seen[0]!.headers.get("authorization")).toBeNull();

  const birthRes = await boundaryResponse(
    new Request("https://iterate.example.com/birth"),
    env,
    ctx,
    mind,
  );
  expect(birthRes.status).toBe(200);
  expect(birthRes.headers.get("access-control-allow-origin")).toBe("*");
  expect(await birthRes.text()).toContain('"created"');

  const ticketRes = await boundaryResponse(
    new Request("https://iterate.example.com/api/ticket", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__Host-iterate-session=secret",
        authorization: "Bearer secret",
      },
      body: JSON.stringify({ ticket: "itkt_1" }),
    }),
    env,
    ctx,
    mind,
  );
  expect(ticketRes.status).toBe(200);
  expect(ticketRes.headers.get("access-control-allow-origin")).toBe("*");
  expect(seen[2]!.headers.get("cookie")).toBeNull();
  expect(seen[2]!.headers.get("authorization")).toBeNull();

  await boundaryResponse(
    new Request("https://iterate.example.com/capnweb.js", { headers: { cookie: "__Host-iterate-session=secret" } }),
    env,
    ctx,
    mind,
  );
  expect(new URL(seen[3]!.url).pathname).toBe("/capnweb.js");
  expect(seen[3]!.headers.get("cookie")).toBeNull();
});
