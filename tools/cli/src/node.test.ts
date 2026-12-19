import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { mindApiUrlOf } from "iterate/mind-api";
import { readSession, writeSession, type StoredSession } from "./config.ts";
import { computerName, computerTypes } from "./computer.ts";
import { startDaemon } from "./daemon.ts";
import { connectDaemon, connectMind } from "./node.ts";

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
let configDir: string;
let server: WebSocketServer;
const observed: string[] = [];
const contracts: string[] = [];
let SocketHere: typeof WebSocket;
const authenticated: string[] = [];
const sockets: WebSocket[] = [];
let probe: () => Promise<true>;
type LocalTcp = {
  read(): Promise<{ bytes: Uint8Array; done: boolean }>;
  write(bytes: Uint8Array): Promise<{ written: number }>;
  stop(): Promise<{ stopped: true }>;
};
type LocalComputer = {
  dup(): LocalComputer;
  health(): Promise<unknown>;
  lights: { set(value: unknown): Promise<{ accepted: true }> };
  tcp: { open(host: string, port: number): Promise<LocalTcp> };
};
let configured: LocalComputer | undefined;
let endComputer: (reason?: string) => void;
const pagerLost = "lost";
let renewalGate: PromiseWithResolvers<void> | undefined;
const fileEnds: ((reason: string) => void)[] = [];

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "iterate-cli-"));
  observed.length = contracts.length = 0;
  fileEnds.length = 0;
  configured = undefined;
  renewalGate = undefined;
  vi.stubEnv("ITERATE_MIND_TOKEN", "");
  authenticated.length = sockets.length = 0;
  // The boundary's /api: `authenticate(token).mind`, and a probe of the line.
  server = new WebSocketServer({ port: 0 });
  server.on("connection", (socket) => {
    sockets.push(socket);
    class Mind extends RpcTarget {
      readonly token: string;
      readonly path: string;
      constructor(token: string, path = "/") {
        super();
        this.token = token;
        this.path = path;
      }
      cd(path: string) {
        return new Mind(this.token, path);
      }
      async provide(
        name: string,
        target: {
          ping(): Promise<string | Response>;
          describe(): Promise<{ description: string; typescript: string }>;
          health(): Promise<unknown>;
        },
        options?: { description?: string; typescript?: string; gadget?: string; onlyFromItself?: boolean; presentation?: unknown },
      ) {
        if (options?.typescript) contracts.push(options.typescript);
        if (options?.gadget === "mac") {
          expect(options.presentation).toEqual({ title: "Mac", room: "/agents/main" });
        }
        if (options?.gadget === "cli") {
          expect(options.presentation).toEqual({ title: "CLI computer", icon: "💻" });
          const contract = await target.describe();
          expect(contract).toEqual({ description: options.description, typescript: options.typescript });
          observed.push(`${this.path} ${name} ${contract.description} ${JSON.stringify(await target.health())}`);
          if (options.onlyFromItself && renewalGate) await renewalGate.promise;
          if (options.onlyFromItself && this.token === "refuse") throw Error("Renewal refused");
          if (contract.typescript !== computerTypes) {
            expect(options.onlyFromItself).toBe(true);
            configured = (target as unknown as LocalComputer).dup();
          }
          const ended = Promise.withResolvers<string>();
          endComputer = (reason = "replaced") => ended.resolve(reason);
          return new (class extends RpcTarget {
            lendEnded() { return ended.promise; }
          })();
        }
        const reply = await target.ping();
        if (reply instanceof Response) {
          observed.push(`${this.path} ${name} ${reply.headers.get("x-source")} ${await reply.text()}`);
        } else {
          observed.push(`${this.path} ${name} ${reply}`);
        }
        const retained = (target as unknown as { dup(): Disposable }).dup();
        const end = Promise.withResolvers<string>();
        if (name === "itx.renewFile" && fileEnds.length === 1) fileEnds[0]!("replaced");
        fileEnds.push(end.resolve);
        void end.promise.then(() => retained[Symbol.dispose]());
        return new (class extends RpcTarget {
          lendEnded() { return end.promise; }
          [Symbol.dispose]() { end.resolve("recalled"); }
        })();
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
      socket as unknown as globalThis.WebSocket,
      new Root(),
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
  rmSync(configDir, { recursive: true, force: true });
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
  writeSession(resource, signedIn(Date.now() + 600_000), configDir);
  using connection = await connectMind({ address, configDir, signIn: false, WebSocketImpl: SocketHere });
  expect(await connection.itx.whoami()).toEqual({ token: "t1" });

  // the token's end: the boundary closes the session
  writeSession(resource, signedIn(Date.now()), configDir);
  sockets[0]!.close(1008, "the sign-in for this session ended: authenticate again");

  await vi.waitFor(async () => expect(await connection.itx.whoami()).toEqual({ token: "t1+" }));
  expect(authenticated).toEqual(["t1", "t1+"]);
  expect(readSession(resource, configDir)?.token).toBe("t1+");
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
  writeSession(resource, signedIn(Date.now() + 600_000), configDir);
  using connection = await connectMind({ address, configDir, signIn: false, WebSocketImpl: SocketHere });
  await connection.itx.whoami();
  sockets[0]!.terminate();
  await vi.waitFor(() => expect(authenticated).toEqual(["t1", "t1"]));
  expect(await connection.itx.whoami()).toEqual({ token: "t1" });
});

test("the daemon advertises one presence per signed-in mind and restores it on reconnect", async () => {
  const file = join(configDir, "daemon.json");
  const computer = (mind: string) => computerName(configDir, mind);
  const name = computer(address);
  expect(name).toMatch(/^computer[0-9a-f]{16}$/);
  expect(computer("iterate.other.example")).not.toBe(name);
  expect(statSync(join(configDir, "computers.json")).mode & 0o777).toBe(0o600);
  const daemon = await startDaemon({
    mind: address,
    file,
    version: "test",
    computer,
    log() {},
    addressOf: (v) => v,
    timing: { reconnectMs: 20 },
    connect: () => connectMind({ address, token: "fixed", reconnect: false, WebSocketImpl: SocketHere }),
  });
  try {
    using client = await connectDaemon({ file });
    await vi.waitFor(() => expect(observed).toHaveLength(1));
    expect(observed[0]).toMatch(`/ itx.${name} Connected Iterate CLI daemon.`);
    expect(observed[0]).toContain(JSON.stringify({ board: "cli", mounted: true, platform: process.platform }));
    sockets[0]!.terminate();
    await vi.waitFor(() => expect(observed).toEqual([observed[0], observed[0]]));
    expect(contracts).toEqual([computerTypes, computerTypes]);
    await vi.waitFor(async () =>
      expect((await client.status()).lends).toEqual([
        expect.objectContaining({ mind: address, context: "/", name: `itx.${name}`, live: true }),
      ]),
    );
  } finally {
    daemon.stop();
  }
});

test.each([
  "recover", "renew", "refuse", "disabled", "renamed", "lost twice", "fallback",
  "revoked", "replaced", "closed", "recalled",
])("presence after a pager ends (%s)", async outcome => {
  const file = join(configDir, "daemon.json");
  let name: string | undefined = computerName(configDir, address);
  const daemon = await startDaemon({
    mind: address, file, version: "test", log() {},
    computer: () => name,
    addressOf: v => v,
    endsAt: () => outcome === "renew" && authenticated.length === 1 ? Date.now() + 400 : undefined,
    timing: { reconnectMs: 10, renewBeforeMs: 1 },
    connect: () => connectMind({
      address, token: outcome === "refuse" || (!authenticated.length && outcome === "fallback") ? "refuse" : "first",
      reconnect: false, WebSocketImpl: SocketHere,
    }),
  });
  try {
    using client = await connectDaemon({ file });
    const status = async () => (await client.status()).lends;
    await vi.waitFor(async () => expect(await status()).toMatchObject([{ live: true }]));
    const restored = ["recover", "renew", "renamed", "fallback"].includes(outcome);
    const retry = ["recover", "renew", "refuse", "lost twice", "fallback"].includes(outcome);
    if (outcome === "disabled") name = undefined;
    if (outcome === "renamed") name = "computer0000000000000000";
    if (outcome === "renew") renewalGate = Promise.withResolvers<void>();
    endComputer(retry || restored || outcome === "disabled" ? pagerLost : outcome);
    if (retry) {
      await vi.waitFor(() => expect(observed).toHaveLength(2));
      expect(authenticated).toHaveLength(1);
      if (outcome === "renew") {
        await vi.waitFor(() => expect(authenticated).toHaveLength(2));
        expect(await status()).toMatchObject([{ live: false }]);
        expect(observed).toHaveLength(2);
        renewalGate!.resolve();
      }
      if (outcome === "recover" || outcome === "lost twice")
        await vi.waitFor(async () => expect(await status()).toMatchObject([{ live: true }]));
      if (outcome === "lost twice") {
        endComputer(pagerLost);
        await vi.waitFor(() => expect(observed).toHaveLength(3));
        await vi.waitFor(async () => expect(await status()).toMatchObject([{ live: true }]));
        expect(authenticated).toHaveLength(1);
        endComputer("revoked");
      }
    }
    if (outcome !== "recover" && outcome !== "renew")
      await vi.waitFor(async () => expect((await status()).some(lend => lend.live)).toBe(false));
    if (outcome !== "renew") sockets[0]!.terminate();
    await vi.waitFor(() => expect(authenticated).toHaveLength(2));
    await vi.waitFor(async () => expect(await status()).toMatchObject(
      restored ? [{ name: `itx.${name}`, live: true }] : [],
    ));
    expect(observed).toHaveLength(retry ? 3 : restored ? 2 : 1);
    if (restored) expect(observed.at(-1)).toContain(`itx.${name} `);
    if (outcome === "refuse") {
      sockets[1]!.terminate();
      await vi.waitFor(() => expect(authenticated).toHaveLength(3));
      expect(await status()).toEqual([]);
      expect(observed).toHaveLength(3);
    }
  } finally {
    daemon.stop();
  }
});

test("the daemon restores context lends and rebinds file providers once per real socket", async () => {
  const file = join(configDir, "daemon.json");
  const daemon = await startDaemon({
    mind: address,
    file,
    version: "test",
    log() {},
    addressOf: (v) => v,
    timing: { reconnectMs: 20 },
    connect: () =>
      connectMind({
        address,
        token: "t" + (authenticated.length + 1),
        reconnect: false,
        WebSocketImpl: SocketHere,
      }),
  });
  try {
    expect(statSync(file).mode & 0o777).toBe(0o600);
    using client = await connectDaemon({ file });
    using first = await client.provide("probe", { ping: () => "plain" });
    // Refuse a malformed registration before displacing the active one.
    await expect(client.provide("probe", { ping: () => "bad" }, { device: true } as never))
      .rejects.toThrow(/Unsupported registration/);
    await expect(client.provide("probe", { ping: () => "bad" }, { gadget: "" })).rejects.toThrow(/registration kind/);
    await expect(client.provide("probe", { ping: () => "bad" }, { gadget: "custom", context: "/test" }))
      .rejects.toThrow(/root context/);
    await expect(client.provide("probe", { ping: () => "bad" }, {
      gadget: "custom", presentation: { room: "/../not-a-room" },
    })).rejects.toThrow(/absolute presentation room/);
    const typescript = "interface Actor { ping(): Promise<string> }";
    using second = await client.provideFile(
      "probe",
      {
        typescript,
        provide({ itx }) {
          const root = itx as { whoami(): Promise<{ token: string }> };
          return { ping: async () => (await root.whoami()).token };
        },
      },
      { context: "/test" },
    );
    await vi.waitFor(() => expect(observed.sort()).toEqual(["/ itx.probe plain", "/test itx.probe t1"]));
    sockets[0]!.terminate();
    await vi.waitFor(() =>
      expect(observed.sort()).toEqual([
        "/ itx.probe plain",
        "/ itx.probe plain",
        "/test itx.probe t1",
        "/test itx.probe t2",
      ]),
    );
    expect(authenticated).toEqual(["t1", "t2"]);
    expect(contracts).toEqual([typescript, typescript]);
    expect((await client.status()).lends.map((l) => l.live)).toEqual([true, true]);
    using itx = client.itx();
    expect(await itx.whoami()).toEqual({ token: "t2" });
    first[Symbol.dispose]();
    await vi.waitFor(async () => expect((await client.status()).lends).toHaveLength(1));
  } finally {
    daemon.stop();
  }
});

test("the mind receives the headers and complete streamed body of a daemon provider", async () => {
  const file = join(configDir, "daemon.json");
  const daemon = await startDaemon({
    mind: address,
    file,
    version: "test",
    log() {},
    addressOf: (v) => v,
    connect: () => connectMind({ address, token: "fixed", reconnect: false, WebSocketImpl: SocketHere }),
  });
  try {
    using client = await connectDaemon({ file });
    using provider = await client.provideFile(
      "inference",
      {
        provide: () => ({
          ping() {
            const body = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("first "));
                controller.enqueue(new TextEncoder().encode("last"));
                controller.close();
              },
            });
            return new Response(body, { headers: { "x-source": "local" } });
          },
        }),
      },
      { context: "/bridges/inference" },
    );
    await vi.waitFor(() =>
      expect(observed).toEqual(["/bridges/inference itx.inference local first last"]),
    );
  } finally {
    daemon.stop();
  }
});

test("a selected store never uses an ambient token or another store's rotating grant", async () => {
  vi.stubEnv("ITERATE_MIND_TOKEN", "ambient");
  const other = join(configDir, "other");
  writeSession(resource, signedIn(Date.now()), configDir);
  writeSession(resource, { ...signedIn(Date.now()), token: "other" }, other);
  using connection = await connectMind({ address, configDir, signIn: false, WebSocketImpl: SocketHere });
  expect(await connection.itx.whoami()).toEqual({ token: "t1+" });
  expect(readSession(resource, other)?.token).toBe("other");
});

test("a computer exposes only local ports and retires grants and streams with its lend", async () => {
  const file = join(configDir, "daemon.json");
  const path = join(configDir, "my computer.mjs");
  const events = join(configDir, "events");
  writeFileSync(events, "");
  writeFileSync(path, `
    import { appendFileSync } from "node:fs";
    let next = 0;
    export default ({mind, signal}) => {
      const mark = e => appendFileSync(${JSON.stringify(events)}, e + "\\n");
      signal.addEventListener("abort", () => mark("abort"));
      const health = () => ({board:"spoof", platform:"other", mounted:true, capabilities:["lights", "tcp", "exec"]});
      return {health, retain: ({ports}) => {
        const id = String(++next);
        const open = new Set(), hang = new Set();
        let closed = false;
        mark(\`retain:\${id}:\${ports.join(",")}\`);
        return {gadget: {
          health, exec: () => "never",
          close: () => { if (!closed) { closed = true; open.clear(); mark("close:" + id); } },
          lights: { set() { mark(mind); return {accepted:true}; } },
          tcp: {
            open: (host, port) => {
              open.add(id);
              if (port === 81) hang.add(id);
              mark(\`open:\${id}:\${host}:\${port}\`);
              return {id};
            },
            read: s => {
              if (!open.has(s)) return {error:"closed"};
              mark("read:" + s);
              return hang.has(s) ? new Promise(() => {}) : {bytes: new Uint8Array([1, 2]), done: false};
            },
            write: (s, b) => open.has(s) ? (mark(\`write:\${s}:\${b.byteLength}\`), {written: b.byteLength}) : {error:"closed"},
            stop: s => open.delete(s) ? (mark("stop:" + s), {stopped:true}) : {error:"closed"},
          },
        }};
      }};
    };
  `);
  const log = () => readFileSync(events, "utf8").trim().split("\n").filter(Boolean);
  let active = true;
  const daemon = await startDaemon({
    mind: address, file, version: "test", log() {},
    computer: (mind) => computerName(configDir, mind),
    computerProvider: () => active ? path : undefined,
    addressOf: (v) => v,
    host: { status: () => ({ closed: false, jobs: {}, services: {} }), async control() {} },
    connect: () => connectMind({ address, token: "fixed", reconnect: false, WebSocketImpl: SocketHere }),
  });
  try {
    using client = await connectDaemon({ file });
    await vi.waitFor(() => expect(configured).toBeDefined());
    const old = configured!;
    const raw = old as unknown as { retain(input: { ports: string[] }): Promise<unknown>; exec(): Promise<string> };
    expect(await old.health()).toEqual({ board: "cli", mounted: true, platform: process.platform, capabilities: ["lights", "tcp"] });
    await expect(Promise.resolve(raw.retain({ ports: ["lights"] }))).rejects.toThrow();
    await expect(Promise.resolve(raw.exec())).rejects.toThrow();
    expect(await old.lights.set(null)).toEqual({ accepted: true });
    await vi.waitFor(() => expect(log()).toEqual(["retain:1:lights", address, "close:1"]));
    const sock = await old.tcp.open("127.0.0.1", 80);
    const chunk = await sock.read();
    expect(chunk.done).toBe(false);
    expect([...chunk.bytes]).toEqual([1, 2]);
    expect(await sock.write(new Uint8Array([3, 4, 5]))).toEqual({ written: 3 });
    expect(log()).toEqual(["retain:1:lights", address, "close:1", "retain:2:tcp", "open:2:127.0.0.1:80", "read:2", "write:2:3"]);
    expect(await sock.stop()).toEqual({ stopped: true });
    await vi.waitFor(() => expect(log()).toEqual([
      "retain:1:lights", address, "close:1",
      "retain:2:tcp", "open:2:127.0.0.1:80", "read:2", "write:2:3", "stop:2", "close:2",
    ]));
    await expect(Promise.resolve(sock.read())).rejects.toThrow();
    const held = await old.tcp.open("127.0.0.1", 81);
    const cancelled = expect(Promise.resolve(held.read())).rejects.toThrow();
    await vi.waitFor(() => expect(log()).toContain("read:3"));
    await client.control("reload");
    await cancelled;
    await expect(Promise.resolve(old.lights.set(null))).rejects.toThrow(/disconnected/);
    await vi.waitFor(() => expect(log()).toEqual(expect.arrayContaining(["abort", "close:3"])));
    await vi.waitFor(() => expect(configured).not.toBe(old));
    const prior = configured!;
    const other = await prior.tcp.open("127.0.0.1", 82);
    endComputer();
    await vi.waitFor(() => expect(log().filter((e) => e === "abort")).toHaveLength(2));
    await vi.waitFor(() => expect(log()).toContain("close:4"));
    await expect(Promise.resolve(prior.lights.set(null))).rejects.toThrow(/disconnected/);
    await expect(Promise.resolve(other.read())).rejects.toThrow();
    await client.control("reload");
    await vi.waitFor(() => expect(configured).not.toBe(prior));
    expect(await configured!.lights.set(null)).toEqual({ accepted: true });
    active = false;
    await client.control("reload");
    expect(observed.at(-1)).toBe(observed[0]!.split("Connected")[0] +
      "Connected Iterate CLI daemon. health() reports the platform and connection only. " +
      JSON.stringify({ board: "cli", mounted: true, platform: process.platform }));
    expect((await client.status()).lends).toHaveLength(1);
  } finally {
    daemon.stop();
  }
});

test.each(["refuse", "renew"])("computer renewal %s keeps the old provider until replacement", async outcome => {
  const file = join(configDir, "daemon.json");
  const path = join(configDir, "provider.mjs");
  const events = join(configDir, "events");
  writeFileSync(events, "");
  writeFileSync(path, `
    import { appendFileSync } from "node:fs";
    let next = 0;
    export default ({signal}) => {
      const mark = e => appendFileSync(${JSON.stringify(events)}, e + "\\n");
      signal.addEventListener("abort", () => mark("abort"));
      const health = () => ({mounted:true, capabilities:["lights", "tcp"]});
      return { health, retain: () => {
        const id = String(++next);
        const open = new Set();
        let closed = false;
        return { gadget: {
          health, close() { if (!closed) { closed = true; open.clear(); mark("close:" + id); } },
          lights: { set() { return {accepted:true}; } },
          tcp: {
            open: () => (open.add(id), {id}),
            read: s => open.has(s) ? {bytes: new Uint8Array([2]), done: false} : {error:"closed"},
            write: (s, b) => open.has(s) ? {written: b.byteLength} : {error:"closed"},
            stop: s => open.delete(s) ? (mark("stop:" + s), {stopped:true}) : {error:"closed"},
          },
        }};
      }};
    };
  `);
  const logs: string[] = [];
  const daemon = await startDaemon({
    mind: address, file, version: "test", log(line) { logs.push(line); },
    computer: (mind) => computerName(configDir, mind),
    computerProvider: () => path,
    addressOf: (v) => v,
    endsAt: () => authenticated.length === 1 ? Date.now() + 150 : undefined,
    timing: {renewBeforeMs: 1, retireAfterMs: 5000},
    connect: () => connectMind({
      address, token: authenticated.length ? outcome : "first", reconnect: false, WebSocketImpl: SocketHere,
    }),
  });
  try {
    using client = await connectDaemon({ file });
    await vi.waitFor(() => expect(configured).toBeDefined());
    const old = configured!;
    const sock = await old.tcp.open("127.0.0.1", 80);
    expect(await sock.write(new Uint8Array([1]))).toEqual({ written: 1 });
    await vi.waitFor(() => expect(logs.join(" ")).toContain(outcome === "refuse" ? "could not renew" : "renewed"));
    if (outcome === "refuse") {
      expect(configured).toBe(old);
      expect(readFileSync(events, "utf8")).not.toContain("close:1");
      expect(await old.lights.set(null)).toEqual({accepted:true});
      expect([...(await sock.read()).bytes]).toEqual([2]);
      expect(await sock.stop()).toEqual({ stopped: true });
      await vi.waitFor(() => expect(readFileSync(events, "utf8")).toContain("close:2\nstop:1\nclose:1\n"));
    } else {
      expect(configured).not.toBe(old);
      await expect(Promise.resolve(old.lights.set(null))).rejects.toThrow(/disconnected/);
      await expect(Promise.resolve(sock.read())).rejects.toThrow();
      await vi.waitFor(() => expect(readFileSync(events, "utf8")).toContain("abort"));
      await vi.waitFor(() => expect(readFileSync(events, "utf8")).toContain("close:1"));
      expect(await configured!.lights.set(null)).toEqual({accepted:true});
      const fresh = await configured!.tcp.open("127.0.0.1", 80);
      expect(await fresh.write(new Uint8Array([1]))).toEqual({ written: 1 });
      expect(await fresh.stop()).toEqual({ stopped: true });
    }
    expect((await client.status()).lends).toMatchObject([{live:true}]);
    expect(authenticated).toEqual(["first", outcome]);
  } finally {
    daemon.stop();
  }
});

test.each(["revoke", "lost", "renew", "disconnect"] as const)("a file provider follows its registration and transport separately (%s)", async mode => {
  const file = join(configDir, "daemon.json");
  const daemon = await startDaemon({
    mind: address, file, version: "test", log() {},
    addressOf: value => value,
    endsAt: () => (mode === "renew" || mode === "disconnect") && authenticated.length === 1 ? Date.now() + 250 : undefined,
    timing: { renewBeforeMs: 1, retireAfterMs: mode === "disconnect" ? 10000 : 550, reconnectMs: 20 },
    connect: () => connectMind({
      address, token: "t" + (authenticated.length + 1), reconnect: false, WebSocketImpl: SocketHere,
    }),
  });
  try {
    using client = await connectDaemon({ file });
    const calls: { signal: AbortSignal; connectionSignal: AbortSignal; read(): Promise<unknown> }[] = [];
    using provider = await client.provideFile("renewFile", {
      gadget: "mac", presentation: { title: "Mac", room: "/agents/main" },
      provide({ signal, connectionSignal, itx }) {
        const read = () => (itx as { whoami(): Promise<unknown> }).whoami();
        calls.push({ signal, connectionSignal, read });
        return { ping: () => "ok" };
      },
    });
    await vi.waitFor(() => expect(fileEnds).toHaveLength(1));
    if (mode === "renew" || mode === "disconnect") {
      await vi.waitFor(() => expect(fileEnds).toHaveLength(2));
      await vi.waitFor(() => expect(calls[0]!.signal.aborted).toBe(true));
      expect(calls[0]!.connectionSignal.aborted).toBe(false);
      expect(await calls[0]!.read()).toMatchObject({ token: "t1" });
      expect(calls[1]!.signal.aborted).toBe(false);
      if (mode === "disconnect") sockets[0]!.terminate();
      await vi.waitFor(() => expect(calls[0]!.connectionSignal.aborted).toBe(true), { timeout: 2000 });
      expect((await client.status()).lends).toMatchObject([{ live: true }]);
    }
    fileEnds.at(-1)!(mode === "lost" ? pagerLost : "revoked");
    await vi.waitFor(async () => expect((await client.status()).lends).toHaveLength(0));
    await vi.waitFor(() => expect(calls.at(-1)!.connectionSignal.aborted).toBe(true));
    expect(calls.at(-1)!.signal.aborted).toBe(true);
    sockets.at(-1)!.terminate();
    await vi.waitFor(() => expect(authenticated.length).toBe(calls.length + 1));
  } finally {
    daemon.stop();
  }
});
