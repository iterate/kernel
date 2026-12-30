import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test } from "vitest";
import type { DiscoveredMind } from "iterate/oauth";
import { codeLogin } from "./index.ts";

type TokenReply =
  | { status: 200; body: Record<string, unknown> }
  | { status: number; body: Record<string, unknown> };

let dir: string;
let server: Server;
let issuer: string;
let mind: DiscoveredMind;
let registerCalls: number;
let deviceAuthCalls: number;
let tokenCalls: Array<Record<string, string>>;
let nextExpiresIn: number;
let deviceCodeSeq: number;
let tokenHandler: (form: Record<string, string>) => TokenReply;

const RESOURCE = "https://iterate.example.test/api";
const ACCESS_TOKEN = "access_secret_token_xyz";
const REFRESH_TOKEN = "refresh_secret_token_abc";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>) {
  res
    .writeHead(status, { "content-type": "application/json", "cache-control": "no-store" })
    .end(JSON.stringify(body));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "iterate-code-login-"));
  registerCalls = 0;
  deviceAuthCalls = 0;
  tokenCalls = [];
  nextExpiresIn = 300;
  deviceCodeSeq = 0;
  tokenHandler = () => ({
    status: 200,
    body: {
      access_token: ACCESS_TOKEN,
      token_type: "bearer",
      refresh_token: REFRESH_TOKEN,
      expires_in: 3600,
      scope: "iterate",
    },
  });

  server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/oauth2/register" && req.method === "POST") {
      registerCalls += 1;
      await readBody(req);
      sendJson(res, 201, {
        client_id: `client_${registerCalls}`,
        token_endpoint_auth_method: "none",
        grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
      });
      return;
    }
    if (url.pathname === "/oauth2/device_authorization" && req.method === "POST") {
      deviceAuthCalls += 1;
      deviceCodeSeq += 1;
      await readBody(req);
      const userCode = `WDJB-MJH${deviceCodeSeq}`;
      sendJson(res, 200, {
        device_code: `secret_device_code_${deviceCodeSeq}`,
        user_code: userCode,
        verification_uri: `${issuer}/oauth2/device`,
        verification_uri_complete: `${issuer}/oauth2/device?user_code=${userCode}`,
        expires_in: nextExpiresIn,
        interval: 5,
      });
      return;
    }
    if (url.pathname === "/oauth2/token" && req.method === "POST") {
      const form = Object.fromEntries(new URLSearchParams(await readBody(req)));
      tokenCalls.push(form);
      const reply = tokenHandler(form);
      sendJson(res, reply.status, reply.body);
      return;
    }
    res.writeHead(404).end("Not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  issuer = `http://127.0.0.1:${port}`;
  mind = {
    address: "iterate.example.test",
    resource: RESOURCE,
    issuer,
    issParameter: true,
    endpoints: {
      authorization: `${issuer}/oauth2/auth`,
      token: `${issuer}/oauth2/token`,
      registration: `${issuer}/oauth2/register`,
      deviceAuthorization: `${issuer}/oauth2/device_authorization`,
    },
  };
});

afterEach(async () => {
  rmSync(dir, { recursive: true, force: true });
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const pendingPath = () => join(dir, "device-login.json");

function start(stdin?: PassThrough, now?: () => number) {
  const lines: string[] = [];
  const shown = Promise.withResolvers<void>();
  const result = codeLogin({
    mind, resource: RESOURCE, clientName: "test CLI", colors: false, pendingDir: dir,
    interactive: !!stdin, stdin, now,
    print(line) {
      lines.push(line);
      if (line.includes("press Return")) shown.resolve();
    },
  });
  return { result, shown: shown.promise, lines };
}

test("wait for Return before the only redemption, with no secrets in the transcript", async () => {
  const stdin = new PassThrough();
  const {lines, shown, result} = start(stdin);
  await shown;
  expect(tokenCalls).toHaveLength(0);
  expect(statSync(pendingPath()).mode & 0o777).toBe(0o600);
  stdin.write("\n");
  const session = await result;
  expect(session.token).toBe(ACCESS_TOKEN);
  expect(session.refreshToken).toBe(REFRESH_TOKEN);
  expect(tokenCalls).toHaveLength(1);
  expect(tokenCalls[0]).toMatchObject({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: "secret_device_code_1", client_id: "client_1", resource: RESOURCE,
  });
  expect(existsSync(pendingPath())).toBe(false);
  expect(lines.join("\n")).toContain("WDJB-MJH1");
  for (const token of ["secret_device_code_1", ACCESS_TOKEN, REFRESH_TOKEN])
    expect(lines.join("\n")).not.toContain(token);
});

test("redeem a private headless challenge exactly once on rerun", async () => {
  const first = start();
  await expect(first.result).rejects.toThrow(/WDJB-MJH1.*iterate login/);
  expect(first.lines.join("\n")).not.toContain("secret_device_code_1");
  expect(tokenCalls).toHaveLength(0);
  expect(statSync(pendingPath()).mode & 0o777).toBe(0o600);
  expect(readFileSync(pendingPath(), "utf8")).toContain("secret_device_code_1");
  expect((await start().result).token).toBe(ACCESS_TOKEN);
  expect(registerCalls).toBe(1);
  expect(deviceAuthCalls).toBe(1);
  expect(tokenCalls).toHaveLength(1);
  expect(existsSync(pendingPath())).toBe(false);
});

test.each([
  ["access_denied", /declined/, false],
  ["expired_token", /code expired/, false],
  ["authorization_pending", /not been approved/, true],
  ["slow_down", /wait a moment/, true],
] as const)("one request on %s, preserve only actionable codes", async (error, message, keep) => {
  tokenHandler = () => ({status:400, body:{error}});
  const stdin = new PassThrough();
  const {shown, result} = start(stdin);
  await shown;
  stdin.write("\n");
  await expect(result).rejects.toThrow(message);
  expect(tokenCalls).toHaveLength(1);
  expect(existsSync(pendingPath())).toBe(keep);
});

test("closing stdin preserves an unanswered challenge, expiry replaces it without redemption", async () => {
  let time = 1_700_000_000_000;
  const stdin = new PassThrough();
  const {shown, result} = start(stdin, () => time);
  await shown;
  stdin.end();
  await expect(result).rejects.toThrow(/Input closed/);
  expect(existsSync(pendingPath())).toBe(true);
  time += 301_000;
  await expect(start(undefined, () => time).result).rejects.toThrow(/WDJB-MJH2/);
  expect(tokenCalls).toHaveLength(0);
  expect(deviceAuthCalls).toBe(2);
});

test("an idle terminal expires without a token request", async () => {
  nextExpiresIn = 0.08;
  await expect(start(new PassThrough()).result).rejects.toThrow(/code expired/i);
  expect(tokenCalls).toHaveLength(0);
  expect(existsSync(pendingPath())).toBe(false);
});
