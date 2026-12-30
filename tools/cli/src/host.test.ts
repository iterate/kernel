import { gadgetPorts } from "./gadget-ports.ts";
import { pathToFileURL } from "node:url";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createComputer } from "./computer.ts";
import { startDaemon } from "./daemon.ts";
import { readHost } from "./host.ts";
import { connectDaemon } from "./node.ts";

const source = join(import.meta.dirname, "../../../../gadgets/api/gadget.mjs");
test.skipIf(!existsSync(source))("the CLI matches the sibling Gadgets port contract", async () => {
  expect(gadgetPorts).toEqual((await import(pathToFileURL(source).href)).gadgetPorts);
});

const options = {
  minds: {
    work: { address: "iterate.work.example", configHome: "/one" },
    home: { address: "iterate.home.example", configHome: "/two" },
  },
  defaultMind: "work",
};

test("the manifest is an offline allowlist, with no shell or implicit fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const file = join(dir, "host.json");
  const parse = (extra: object) => {
    writeFileSync(file, JSON.stringify({ ...options, ...extra }));
    return readHost(file);
  };
  try {
    const provider = {
      provide: "/local dir/bridge.mjs",
      name: "bridge",
      mind: "home",
      context: "/test",
    };
    const host = parse({ services: { a: provider, b: { ...provider, context: "/" } } });
    expect(host.computers).toEqual(new Set(host.stores.keys()));
    const spec = { services: { a: provider } };
    expect(() => parse({ ...spec, device: "desk" })).toThrow();
    const current = parse({ ...spec, gadget: "desk" });
    expect(current.services.a!.env).toMatchObject({ ITERATE_GADGET: "desk" });
    expect(current.services.a!.env).not.toHaveProperty("ITERATE_DEVICE");
    expect(() => parse({ gadget: "desk", device: "other" })).toThrow();
    const privateHome = parse({
      minds: { ...options.minds, home: { ...options.minds.home, announceComputer: false } },
    });
    expect(privateHome.computers).toEqual(new Set([host.mind]));
    const grant = (computerProvider: string, announceComputer = true) =>
      parse({
        minds: {
          ...options.minds,
          work: { ...options.minds.work, computerProvider, announceComputer },
        },
      });
    const local = "/local dir/grant.ts";
    expect(grant(local).computerProviders).toEqual(new Map([[host.mind, local]]));
    for (const path of ["relative.ts", "~/grant.ts", "https://iterate.example/grant.ts"])
      expect(() => grant(path)).toThrow();
    expect(() => grant(local, false)).toThrow();
    expect(host.stores.get(host.resolve("home"))).toBe("/two/iterate");
    expect(host.resolve("https://iterate.work.example/")).toBe(host.mind);
    expect(host.stores.get(host.mind)).toBe("/one/iterate");
    expect(host.services.a!.argv.slice(-4)).toEqual([
      provider.provide,
      host.resolve("home"),
      "/test",
      "bridge",
    ]);
    expect(() => host.resolve("iterate.other.example")).toThrow();
    expect(() => parse({ services: { a: provider, b: provider } })).toThrow();
    expect(() => parse({ services: { a: { ...provider, mind: "unknown" } } })).toThrow();
    expect(() => parse({ services: { a: { argv: ["x"], shell: true } } })).toThrow();
    expect(() => parse({ jobs: { "a/../b": { argv: ["x"] } } })).toThrow();
    expect(() => parse({ jobs: { a: { argv: ["x"], every: "0s" } } })).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("simultaneous starts elect one owner even offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const file = join(dir, "daemon.json");
  const start = () =>
    startDaemon({
      file,
      version: "test",
      mind: "iterate.test.example",
      addressOf: (v) => v,
      connect: async () => {
        throw new Error("offline");
      },
      log() {},
    });
  const attempts = await Promise.allSettled([start(), start()]);
  try {
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    using daemon = await connectDaemon({ file });
    expect((await daemon.status()).minds[0]?.state).toBe("reconnecting");
  } finally {
    for (const a of attempts) if (a.status === "fulfilled") a.value.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon dispatches explicit wake, on-demand status sampling, and reconnect hooks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "host-"));
  const file = join(dir, "daemon.json");
  const sampled: (boolean | undefined)[] = [];
  const controls: [string, string | undefined][] = [];
  let reconnects = 0;
  let attempt = 0;
  const firstClosed = Promise.withResolvers<{ code: number; reason: string }>();
  const daemon = await startDaemon({
    file,
    version: "test",
    mind: "iterate.test.example",
    addressOf: (v) => v,
    timing: { reconnectMs: 10 },
    connect: async (address) => {
      attempt++;
      if (attempt === 1) {
        return {
          address,
          itx: { dup: () => ({ [Symbol.dispose]() {} }), [Symbol.dispose]() {} } as never,
          closed: firstClosed.promise,
          [Symbol.dispose]() {},
        };
      }
      return {
        address,
        itx: { dup: () => ({ [Symbol.dispose]() {} }), [Symbol.dispose]() {} } as never,
        closed: new Promise(() => {}),
        [Symbol.dispose]() {},
      };
    },
    host: {
      status(sample) {
        sampled.push(sample);
        return { closed: false, services: {}, jobs: {} };
      },
      async control(action, name) {
        controls.push([action, name]);
      },
      onReconnect() {
        reconnects++;
      },
    },
    log() {},
  });
  try {
    using client = await connectDaemon({ file });
    await vi.waitFor(async () => {
      expect((await client.status()).minds[0]?.state).toBe("connected");
    });
    // Initial connect is not a reconnect; handshake/plain status never requests sampling.
    expect(reconnects).toBe(0);
    expect(sampled.every((s) => s === undefined)).toBe(true);

    // Explicit on-demand health sampling forwards sample: true.
    await client.status({ sample: true });
    expect(sampled.at(-1)).toBe(true);

    // Explicit wake control dispatches to host.
    await client.control("wake");
    expect(controls).toEqual([["wake", undefined]]);

    // Dropping and reconnecting the mind triggers onReconnect once.
    firstClosed.resolve({ code: 1006, reason: "dropped" });
    await vi.waitFor(() => {
      expect(reconnects).toBe(1);
    });
  } finally {
    daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a late retain cannot outlive the connection that requested it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "grant.mjs");
  const entered = join(dir, "entered");
  const closed = join(dir, "closed");
  try {
    writeFileSync(
      path,
      `
      import { writeFileSync } from "node:fs";
      export default ({signal}) => ({
        health: () => ({ mounted: true, capabilities: ["lights"] }),
        async retain() {
          writeFileSync(${JSON.stringify(entered)}, "");
          await new Promise(done => signal.addEventListener("abort", done));
          return { gadget: { close() { writeFileSync(${JSON.stringify(closed)}, "yes"); } } };
        }
      });
    `,
    );
    const computer = createComputer("iterate.example", path);
    const pending = direct(computer).lights.set(null);
    await vi.waitFor(() => expect(existsSync(entered)).toBe(true));
    computer.revoke?.();
    await expect(pending).rejects.toThrow(/disconnected/);
    await vi.waitFor(() => expect(existsSync(closed)).toBe(true));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["retain", "health", "refusal", "withdrawal"])(
  "cancelled or failed %s closes the grant once",
  async (stage) => {
    const dir = mkdtempSync(join(tmpdir(), "computer-"));
    const path = join(dir, "grant.mjs");
    try {
      writeFileSync(
        path,
        `
      export const entered = Promise.withResolvers();
      export const waiting = Promise.withResolvers();
      export let closed = 0;
      export const lights = new AbortController();
      const health = () => ({ mounted: true, capabilities: ["lights"] });
      const wait = () => { entered.resolve(); return waiting.promise; };
      export default () => ({
        health,
        async retain() {
          if ("${stage}" === "retain") await wait();
          return { gadget: { health: wait, lights: { signal: lights.signal }, close() { closed++; } } };
        }
      });
    `,
      );
      const fixture = await import(pathToFileURL(path).href);
      const computer = createComputer("iterate.example", path);
      const pending = direct(computer).lights.set(null);
      await fixture.entered.promise;
      if (stage === "withdrawal") {
        fixture.lights.abort();
        await expect(pending).rejects.toThrow("Computer capability revoked");
        fixture.waiting.resolve();
        computer.revoke?.();
      } else if (stage === "refusal") {
        fixture.waiting.reject(Error("No access"));
        await expect(pending).rejects.toThrow("No access");
        computer.revoke?.();
      } else {
        computer.revoke?.();
        await expect(pending).rejects.toThrow(/disconnected/);
        fixture.waiting.resolve();
      }
      await vi.waitFor(() => expect(fixture.closed).toBe(1));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

type Socket = Disposable & {
  stop(): Promise<{ stopped: true }>;
  read(): Promise<unknown>;
  send(bytes: Uint8Array): Promise<unknown>;
  receive(): Promise<unknown>;
  write(bytes: Uint8Array): Promise<unknown>;
  finish(): Promise<unknown>;
  next(): Promise<{ reply: { respond(status: number, body: Uint8Array): Promise<unknown> } }>;
};
type StreamPort = { open(host?: string, port?: number): Promise<Socket> };
function direct(computer: ReturnType<typeof createComputer>) {
  return computer.target as unknown as {
    health(): Promise<unknown>;
    lights: { set(value: null): Promise<unknown> };
    reading(): Promise<unknown>;
    fetch(url: string): Promise<unknown>;
    udp: StreamPort;
    tcp: StreamPort;
    audio: StreamPort;
    http: { listen(options: object): Promise<{ listener: Socket; name: string }> };
  };
}

// Each local grant deliberately reuses the same private ID. Only the returned
// RPC object knows the matching owner, even during a delayed stop or reconnect.
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "local.mjs");
  writeFileSync(
    path,
    `
    export const keys = ["udp", "tcp", "audio", "http", "reading", "fetch"];
    export const owners = [], events = [];
    export const options = {
      health: () => ({ mounted:true, capabilities:[...keys,"exec"], private:true,
        udp: { maxBytes:500, maxSockets:2, private:true } }),
      retained: () => ({ mounted:true, capabilities:keys }),
      open: () => ({id:"shared", name:"local"}),
      stop: () => ({stopped:true}),
      receive: () => ({bytes:Uint8Array.of(9)}),
      signal: "port",
    };
    export default () => ({
      health: () => options.health(),
      retain({ports}) {
        if (ports.length !== 1) throw Error("unexpected selection");
        const [key] = ports;
        const owner = { key, access:new AbortController(), closed:0, stops:[] };
        owners.push(owner);
        const check = id => {
          if (id !== "shared") throw Error("wrong id");
          events.push(key);
        };
        const open = (...args) => options.open(...args);
        const port = {
          signal: options.signal === "port" ? owner.access.signal : undefined,
          open, listen:open,
          receive(id) { check(id); return options.receive(); },
          send(id, data) { check(id); return {sent:data.length}; },
          write(id, data) { check(id); return {written:data.length}; },
          read(id) { check(id); return {bytes:Uint8Array.of(1),done:true}; },
          finish(id) { check(id); return {stopped:true}; },
          next(id) { check(id); return {requestId:"secret",signal:owner.access.signal,method:"GET"}; },
          respond(id, rid, status) { check(id); return {sent:rid==="secret" && status===200}; },
          stop(id) { owner.stops.push(id); return options.stop(); },
        };
        return {gadget:{
          signal: options.signal === "whole" ? owner.access.signal : undefined,
          close() { owner.closed++; },
          health: () => options.retained(),
          [key]:key==="reading" ? () => ({error:7}) :
            key==="fetch" ? () => {events.push(key);return {status:200}} : port,
        }};
      },
    });
  `,
  );
  const local = await import(pathToFileURL(path).href);
  const computer = createComputer("iterate.example", path);
  return {
    root: direct(computer),
    owners: local.owners as {
      key: string;
      access: AbortController;
      closed: number;
      stops: string[];
    }[],
    keys: local.keys as string[],
    events: local.events as string[],
    options: local.options,
    [Symbol.dispose]() {
      computer.revoke?.();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("only known ports and their safe limits are advertised, and one-shot calls release their own grant", async () => {
  using f = await fixture();
  expect(await f.root.health()).toEqual({
    mounted: true,
    board: "cli",
    platform: process.platform,
    capabilities: ["audio", "fetch", "tcp", "udp", "http", "reading"],
    udp: { maxBytes: 500, maxSockets: 2 },
  });
  await expect(f.root.lights.set(null)).rejects.toThrow(/unavailable/);
  expect(f.owners).toHaveLength(0);
  expect(await f.root.reading()).toEqual({ error: 7 });
  expect(f.owners).toMatchObject([{ key: "reading", closed: 1 }]);
});

test.each(["missing", "invalid", "failed", "withdrawn"])(
  "a %s grant refuses bind and fetch before dispatch",
  async (mode) => {
    using f = await fixture();
    f.options.retained = () => {
      if (mode === "failed") throw Error("offline");
      if (mode === "withdrawn") f.owners.at(-1)!.access.abort();
      if (mode === "invalid") return {};
      return { mounted: true, capabilities: [] };
    };
    f.options.open = () => f.events.push("open");
    await expect(f.root.http.listen({})).rejects.toThrow();
    await expect(f.root.fetch("https://example.org")).rejects.toThrow();
    expect(f.events).toEqual([]);
    expect(f.owners.map((x) => x.closed)).toEqual([1, 1]);
  },
);

test.each(["port", "whole", "none"])(
  "withdrawal interrupts only the selected operation (%s signal)",
  async (scope) => {
    using f = await fixture();
    f.options.signal = scope;
    const entered = Promise.withResolvers<void>();
    f.options.receive = () => {
      entered.resolve();
      return new Promise(() => {});
    };
    const old = await f.root.udp.open();
    const peer = await f.root.tcp.open();
    let checks = 0;
    const status = f.options.retained;
    f.options.retained = () => {
      checks++;
      return status();
    };
    const pending = expect(old.receive()).rejects.toThrow();
    await entered.promise;
    expect(checks).toBe(scope === "none" ? 1 : 0);
    if (scope === "none") {
      f.keys.shift();
      await expect(old.send(Uint8Array.of(1))).rejects.toThrow();
      f.keys.unshift("udp");
    } else f.owners[0].access.abort();
    await pending;
    await expect(old.receive()).rejects.toThrow();
    expect(f.owners[0]).toMatchObject({ closed: 1, stops: ["shared"] });
    expect(await peer.write(Uint8Array.of(2))).toEqual({ written: 1 });
    await peer.stop();
    const fresh = await f.root.udp.open();
    expect(await fresh.send(Uint8Array.of(3))).toEqual({ sent: 1 });
    fresh[Symbol.dispose]();
    await vi.waitFor(() => expect(f.owners[2]).toMatchObject({ closed: 1, stops: ["shared"] }));
  },
);

test("a stale health check can only withdraw sockets acquired before it started", async () => {
  using f = await fixture();
  const old = await f.root.udp.open();
  const status = f.options.health;
  const entered = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  f.options.health = async () => {
    entered.resolve();
    await resume.promise;
    return { mounted: true, capabilities: [] };
  };
  const stale = f.root.health();
  await entered.promise;
  f.options.health = status;
  const fresh = await f.root.udp.open();
  resume.resolve();
  await stale;
  await expect(old.receive()).rejects.toThrow();
  expect(await fresh.receive()).toEqual({ bytes: Uint8Array.of(9) });
  await fresh.stop();
});

test.each(["throw", "conflict", "missing", "empty", "unconfirmed", "busy"])(
  "invalid open %s closes only its grant without guessing an ID",
  async (mode) => {
    using f = await fixture();
    const peer = await f.root.udp.open();
    f.options.open = () => {
      if (mode === "throw") throw Error("lost");
      if (mode === "missing") return;
      if (mode === "empty") return { id: "" };
      if (mode === "conflict") return { id: "shared", error: "failed" };
      if (mode === "busy") return { error: "busy" };
      return { id: "shared", unconfirmed: true };
    };
    await expect(f.root.udp.open()).rejects.toThrow();
    expect(f.owners[1]).toMatchObject({ closed: 1, stops: [] });
    expect(await peer.receive()).toEqual({ bytes: Uint8Array.of(9) });
    await peer.stop();
  },
);

test.each([
  "throw",
  "reject",
  "missing",
  "malformed",
  "conflict",
  "unconfirmed",
  "absent",
  "stopped",
])("stop %s is issued once, including concurrent calls and disposal", async (mode) => {
  using f = await fixture();
  const socket = await f.root.udp.open();
  f.options.stop = () => {
    if (mode === "throw") throw Error("lost");
    if (mode === "reject") return Promise.reject(Error("lost"));
    if (mode === "missing") return;
    if (mode === "absent") return { error: "closed" };
    if (mode === "conflict") return { error: "failed", stopped: true };
    return { stopped: mode !== "malformed", unconfirmed: mode === "unconfirmed" };
  };
  const results = await Promise.allSettled([socket.stop(), socket.stop()]);
  expect(results.map((r) => r.status)).toEqual(
    Array(2).fill(["absent", "stopped"].includes(mode) ? "fulfilled" : "rejected"),
  );
  socket[Symbol.dispose]();
  expect(f.owners[0]).toMatchObject({ closed: 1, stops: ["shared"] });
  await expect(socket.receive()).rejects.toThrow();
});

test("a provider may withdraw synchronously inside stop without a second stop", async () => {
  using f = await fixture();
  const socket = await f.root.udp.open();
  f.options.stop = () => {
    f.owners[0].access.abort();
    return { stopped: true };
  };
  await expect(socket.stop()).rejects.toMatchObject({ dispatch: "unknown" });
  expect(f.owners[0]).toMatchObject({ closed: 1, stops: ["shared"] });
});

test.each(["open", "stop", "late stop"])(
  "one deadline covers stalled %s without stopping a reused ID",
  async (stall) => {
    using f = await fixture();
    const gate = Promise.withResolvers<{ id: string }>();
    const entered = Promise.withResolvers<void>();
    const original = f.options.open;
    f.options.open = () => {
      entered.resolve();
      return gate.promise;
    };
    f.options.stop = () => new Promise(() => {});
    const opening = f.root.udp.open();
    await entered.promise;
    if (stall === "stop") {
      gate.resolve({ id: "shared" });
      await opening;
    }
    vi.useFakeTimers();
    try {
      const pending = stall !== "stop" && expect(opening).rejects.toThrow();
      f.owners[0].access.abort();
      await pending;
      await vi.advanceTimersByTimeAsync(1500);
      if (stall === "late stop") gate.resolve({ id: "shared" });
      await vi.advanceTimersByTimeAsync(499);
      expect(f.owners[0].closed).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.owners[0].closed).toBe(1);
      f.options.open = original;
      f.options.stop = () => ({ stopped: true });
      const fresh = await f.root.udp.open();
      gate.resolve({ id: "shared" });
      await vi.advanceTimersByTimeAsync(2000);
      expect(f.owners[0].stops).toEqual(stall === "open" ? [] : ["shared"]);
      expect(f.owners[1].closed).toBe(0);
      await fresh.stop();
    } finally {
      vi.useRealTimers();
    }
  },
);

test("EOF, drain and HTTP replies belong only to their returned objects", async () => {
  using f = await fixture();
  const tcp = await f.root.tcp.open(),
    audio = await f.root.audio.open();
  expect(await tcp.read()).toMatchObject({ done: true });
  expect(await audio.finish()).toEqual({ stopped: true });
  await Promise.all([tcp.stop(), audio.stop()]);
  expect(f.owners.map((o) => o.stops)).toEqual([[], []]);
  expect(f.owners.map((o) => o.closed)).toEqual([1, 1]);
  const { listener, name } = await f.root.http.listen({});
  expect(name).toBe("local");
  const request = await listener.next();
  expect(Object.keys(request).sort()).toEqual(["method", "reply"]);
  expect(await request.reply.respond(200, new Uint8Array())).toEqual({ sent: true });
  await expect(request.reply.respond(200, new Uint8Array())).rejects.toThrow(/answered/);
  await listener.stop();
  await expect(listener.next()).rejects.toThrow();
});
