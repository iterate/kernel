import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { mindApiUrlOf } from "iterate/mind-api";
import { readSession, writeSession, type StoredSession } from "./config.ts";
import { connectMind } from "./node.ts";

// The issuer's refresh: a new token for the stored session, as the mind's issuer answers it.
vi.mock("./oauth.ts", () => ({
  refreshOAuthSession: async ({ session }: { session: StoredSession }) => ({
    ...session,
    token: `${session.token}+`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  }),
}));

const address = "iterate.renew.example";
const resource = mindApiUrlOf(address);
let server: WebSocketServer;
let SocketHere: typeof WebSocket;
const authenticated: string[] = [];
const sockets: WebSocket[] = [];
let probe: () => Promise<true>;

beforeEach(async () => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "iterate-cli-")));
  vi.stubEnv("ITERATE_MIND_TOKEN", "");
  authenticated.length = sockets.length = 0;
  // The boundary's /api: `authenticate(token).mind`, and a probe of the line.
  server = new WebSocketServer({ port: 0 });
  server.on("connection", (socket) => {
    sockets.push(socket);
    class Mind extends RpcTarget {
      readonly token: string;
      constructor(token: string) {
        super();
        this.token = token;
      }
      whoami() {
        return { token: this.token };
      }
    }
    class Root extends RpcTarget {
      authenticate(token: string) {
        authenticated.push(token);
        return { mind: new Mind(token) };
      }
      itxLivenessProbe() {
        return true;
      }
    }
    const peer = newWebSocketRpcSession<{ itxLivenessProbe(): true }>(
      socket as unknown as globalThis.WebSocket, new Root(),
    );
    probe = async () => await peer.itxLivenessProbe();
  });
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as { port: number };
  SocketHere = class extends WebSocket {
    constructor() {
      super(`ws://127.0.0.1:${port}`);
    }
  } as unknown as typeof WebSocket;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

const signedIn = (expiresAt: number): StoredSession => ({
  issuer: "https://iterate.renew.example",
  tokenEndpoint: "https://iterate.renew.example/oauth2/token",
  clientId: "cli",
  token: "t1",
  refreshToken: "r1",
  expiresAt: new Date(expiresAt).toISOString(),
});

test("a connection whose sign-in ends (1008) renews its token by the stored session's refresh and dials again behind the same itx", async () => {
  writeSession(resource, signedIn(Date.now() + 600_000));
  using connection = await connectMind({ address, signIn: false, WebSocketImpl: SocketHere });
  expect(await connection.itx.whoami()).toEqual({ token: "t1" });

  // the token's end: the boundary closes the session
  writeSession(resource, signedIn(Date.now()));
  sockets[0]!.close(1008, "the sign-in for this session ended: authenticate again");

  await vi.waitFor(async () => expect(await connection.itx.whoami()).toEqual({ token: "t1+" }));
  expect(authenticated).toEqual(["t1", "t1+"]);
  expect(readSession(resource)?.token).toBe("t1+");
  const ended = await Promise.race([connection.closed, new Promise((r) => setTimeout(() => r("open"), 50))]);
  expect(ended).toBe("open");
});

test("a fixed token is not renewed: its end is the connection's end", async () => {
  using connection = await connectMind({ address, token: "fixed", WebSocketImpl: SocketHere });
  expect(await connection.itx.whoami()).toEqual({ token: "fixed" });
  expect(await probe()).toBe(true);
  sockets[0]!.close(1008, "the sign-in for this session ended: authenticate again");
  expect((await connection.closed).code).toBe(1008);
  expect(authenticated).toEqual(["fixed"]);
});

test("a dropped socket is dialled again with the same token", async () => {
  writeSession(resource, signedIn(Date.now() + 600_000));
  using connection = await connectMind({ address, signIn: false, WebSocketImpl: SocketHere });
  await connection.itx.whoami();
  sockets[0]!.terminate();
  await vi.waitFor(() => expect(authenticated).toEqual(["t1", "t1"]));
  expect(await connection.itx.whoami()).toEqual({ token: "t1" });
});
