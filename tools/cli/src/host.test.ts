import { execFileSync } from "node:child_process";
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
test.skipIf(!existsSync(source))("the CLI matches the sibling Gadgets port and limits contract", () => {
  execFileSync(process.execPath, [join(import.meta.dirname, "../scripts/gadget-ports.mjs"), "--check"]);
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
    const provider = { provide: "/local dir/bridge.mjs", name: "bridge", mind: "home", context: "/test" };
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
      parse({ minds: { ...options.minds, work: { ...options.minds.work, computerProvider, announceComputer } } });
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

test("a late retain cannot outlive the connection that requested it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "grant.mjs");
  const entered = join(dir, "entered");
  const closed = join(dir, "closed");
  try {
    writeFileSync(path, `
      import { writeFileSync } from "node:fs";
      export default ({signal}) => ({
        health: () => ({ mounted: true, capabilities: ["lights"] }),
        async retain() {
          writeFileSync(${JSON.stringify(entered)}, "");
          await new Promise(done => signal.addEventListener("abort", done));
          return { gadget: { close() { writeFileSync(${JSON.stringify(closed)}, "yes"); } } };
        }
      });
    `);
    const computer = createComputer("iterate.example", path);
    if (!("retain" in computer.target)) throw Error("Missing local provider");
    const pending = computer.target.retain({ ports: ["lights"] });
    await vi.waitFor(() => expect(existsSync(entered)).toBe(true));
    computer.revoke?.();
    await expect(pending).rejects.toThrow(/disconnected/);
    await vi.waitFor(() => expect(existsSync(closed)).toBe(true));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["retain", "health", "refusal", "withdrawal"])("cancelled or failed %s closes the grant once", async stage => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "grant.mjs");
  try {
    writeFileSync(path, `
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
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    if (!("retain" in computer.target)) throw Error("Missing local provider");
    const pending = computer.target.retain({ ports: ["lights"] });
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
});

test("selected ports project safe limits, stream without polling, and stop together on revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "ports.mjs");
  try {
    writeFileSync(path, `
      export const events = [];
      export const access = new AbortController();
      export const waiting = Promise.withResolvers();
      export default () => {
        const health = () => {
          events.push("health");
          return {
            mounted: true, capabilities: ["reading", "udp", "audio", "exec"],
            udp: {maxBytes: 500, maxSockets: 2, address: "hidden"},
            audio: {format:"pcm_s16le", rate:48000, channels:1, maxBytes:2048},
            private: "hidden",
          };
        };
        return {health, retain: ({ports}) => {
          events.push(ports);
          return {gadget: {
            health, signal: access.signal,
            close() { events.push("closed"); },
            reading() { events.push("reading"); return {value: 4}; },
            udp: { receive() { events.push("waiting"); return waiting.promise; } }
          }};
        }};
      };
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    if (!("retain" in computer.target)) throw Error("Missing local provider");
    const registration = await computer.target.health();
    expect(registration.capabilities).toEqual(["audio", "udp", "reading"]);
    const reply = await computer.target.retain({ ports: ["udp", "reading"] });
    if (!reply.gadget) throw Error("Missing retained handle");
    const handle = reply.gadget as unknown as {
      health(): Promise<unknown>;
      reading(): Promise<unknown>;
      udp: { receive(): Promise<unknown> };
      close(): Promise<void>;
    };
    expect(reply.status).toEqual({
      board: "cli", platform: process.platform, mounted: true,
      capabilities: ["udp", "reading"], udp: { maxBytes: 500, maxSockets: 2 },
    });
    expect(await handle.health()).toEqual(reply.status);
    expect(fixture.events).toContainEqual(["udp", "reading"]);
    fixture.events.length = 0;
    expect(await handle.reading()).toEqual({ value: 4 });
    const pending = handle.udp.receive();
    fixture.access.abort();
    await expect(pending).rejects.toThrow("closed");
    await expect(handle.udp.receive()).resolves.toEqual({ error: "closed" });
    await expect(handle.reading()).rejects.toThrow("closed");
    fixture.waiting.resolve({});
    await handle.close();
    computer.revoke?.();
    expect(fixture.events).toEqual(["health", "health", "reading", "waiting", "closed"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dropping a local port cancels its pending calls and preserves other ports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "ports.mjs");
  try {
    writeFileSync(path, `
      export const ports = ["reading", "udp"];
      export let sent = 0;
      export const entered = Promise.withResolvers();
      const health = () => ({ mounted: true, capabilities: ports });
      export default () => ({ health, retain: () => ({ gadget: {
        health, close() {}, reading: () => 7,
        udp: {
          receive() { entered.resolve(); return new Promise(() => {}); },
          send() { sent++; },
        },
      }}) });
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    if (!("retain" in computer.target)) throw Error("Missing local provider");
    const { gadget } = await computer.target.retain({ ports: ["reading", "udp"] });
    const handle = gadget as unknown as {
      health(): Promise<unknown>;
      reading(): Promise<number>;
      udp: { receive(): Promise<unknown>; send(): Promise<void> };
    };
    const pending = handle.udp.receive();
    await fixture.entered.promise;
    fixture.ports.pop();
    // Existing resource operations must enforce revocation without a preceding health call.
    await expect(handle.udp.send()).rejects.toThrow("closed");
    expect(fixture.sent).toBe(0);
    expect(await handle.health()).toMatchObject({ capabilities: ["reading"] });
    await expect(pending).rejects.toThrow("closed");
    fixture.ports.push("udp");
    await expect(handle.udp.receive()).resolves.toEqual({ error: "closed" });
    expect(await handle.reading()).toBe(7);
    computer.revoke?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["withdrawn", "failed", "invalid"])("%s health check refuses only the pending bind", async mode => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "listen.mjs");
  try {
    writeFileSync(path, `
      export const entered = Promise.withResolvers();
      export const resume = Promise.withResolvers();
      export const grant = new AbortController();
      export let binds = 0;
      const health = () => ({ mounted: true, capabilities: ["http", "reading"] });
      let checks = 0;
      export default () => ({ health, retain: () => ({ gadget: {
        async health() {
          if (++checks === 2) { entered.resolve(); return resume.promise; }
          return health();
        },
        http: { signal: grant.signal, listen() { binds++; return { id: "listener" }; } },
        reading: () => 7, close() {},
      } }) });
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    if (!("retain" in computer.target)) throw Error("Missing local provider");
    const { gadget } = await computer.target.retain({ ports: ["http", "reading"] });
    const handle = gadget as unknown as { http: { listen(): Promise<unknown> }; reading(): Promise<number> };
    const opening = handle.http.listen();
    await fixture.entered.promise;
    if (mode === "withdrawn") {
      fixture.grant.abort();
      await expect(opening).resolves.toEqual({ error: "closed" });
      fixture.resume.resolve({ mounted: true, capabilities: ["http", "reading"] });
    } else {
      if (mode === "failed") fixture.resume.reject(Error("offline"));
      else fixture.resume.resolve({ mounted: true });
      await expect(opening).resolves.toEqual({ error: "unavailable" });
    }
    expect(await handle.reading()).toBe(7);
    expect(fixture.binds).toBe(0);
    if (mode !== "withdrawn") await expect(handle.http.listen()).resolves.toEqual({ id: "listener" });
    computer.revoke?.();
    await expect(handle.http.listen()).resolves.toEqual({ error: "closed" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["failed", "invalid", "withdrawn"])("%s health refuses fetch before submission only", async mode => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "fetch.mjs");
  try {
    writeFileSync(path, `
      export let posts = 0;
      const health = () => ({ mounted: true, capabilities: ["fetch", "reading"] });
      let checks = 0;
      export default () => ({ health, retain: () => ({ gadget: {
        health() {
          if (++checks !== 2) return health();
          if ("${mode}" === "failed") throw Error("offline");
          if ("${mode}" === "withdrawn") return { mounted: true, capabilities: ["reading"] };
          return { mounted: true };
        },
        fetch() { posts++; throw Error("offline"); },
        reading: () => 7, close() {},
      } }) });
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    if (!("retain" in computer.target)) throw Error("Missing local provider");
    const { gadget } = await computer.target.retain({ ports: ["fetch", "reading"] });
    const handle = gadget as unknown as {
      fetch(url: string, init: { method: string }): Promise<unknown>;
      reading(): Promise<number>;
    };
    const post = () => handle.fetch("https://test.example/", { method: "POST" });
    const withdrawn = mode === "withdrawn";
    await expect(post()).resolves.toEqual({ error: withdrawn ? "closed" : "unavailable" });
    expect(fixture.posts).toBe(0);
    if (withdrawn) await expect(post()).resolves.toEqual({ error: "closed" });
    else await expect(post()).rejects.toThrow("offline");
    expect(fixture.posts).toBe(withdrawn ? 0 : 1);
    expect(await handle.reading()).toBe(7);
    computer.revoke?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("only a definite refusal leaves the opening selection usable without an ID", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "open.mjs");
  try {
    writeFileSync(path, `
      export const events = [];
      export const gate = Promise.withResolvers();
      const health = () => ({ mounted: true, capabilities: ["udp"] });
      let owner;
      export default () => ({ health, retain() {
        const gadget = {
          health,
          async close() {
            events.push("close");
            try {
              if (gadget.pending) await gate.promise;
            } finally {
              if (owner === gadget) owner = undefined;
            }
          },
          udp: {
            open(mode) {
              if (owner) return { error: "busy" };
              owner = gadget;
              if (mode === "delayed") { gadget.pending = true; throw Error("lost reply"); }
              if (mode === "throw") throw Error("lost reply");
              if (mode === "missing") return;
              if (mode === "conflict") return { id: "local", error: "failed" };
              if (mode === "uncertain") return { id: "local", unconfirmed: true };
              return { id: "local" };
            },
            stop() { events.push("stop"); }
          }
        };
        return { gadget };
      }});
    `);
    const { events, gate } = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    const host = computer.target;
    if (!("retain" in host)) throw Error("Missing local provider");
    const retain = async () => (await host.retain({ ports: ["udp"] })).gadget as unknown as {
      udp: { open(mode?: string): Promise<unknown> };
      close(): Promise<void>;
    };
    const other = await retain();
    for (const mode of ["throw", "missing", "conflict", "uncertain"]) {
      const failed = await retain();
      await expect(failed.udp.open(mode)).rejects.toThrow();
      expect(events).toEqual(["close"]);
      await failed.close();
      const fresh = await retain();
      expect(await fresh.udp.open()).toEqual({ id: "local" });
      expect(await other.udp.open()).toEqual({ error: "busy" });
      expect(events).toEqual(["close"]);
      await fresh.close();
      events.length = 0;
    }
    const delayed = await retain();
    await expect(delayed.udp.open("delayed")).rejects.toThrow();
    const closing = delayed.close();
    expect(await other.udp.open()).toEqual({ error: "busy" });
    gate.reject(Error("release lost"));
    await expect(closing).rejects.toThrow("release lost");
    await expect(delayed.close()).rejects.toThrow("release lost");
    expect(events).toEqual(["close"]);
    expect(await other.udp.open()).toEqual({ id: "local" });
    computer.revoke?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["open", "late Stop", "Stop"])("UDP withdrawal frees the local bind even with a stalled %s", async (stall) => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "bind.mjs");
  try {
    writeFileSync(path, `
      export const ports = ["tcp", "udp"];
      export const bound = new Set();
      export const stops = [];
      export const stalled = [];
      export const closed = [];
      export const delayed = new Map();
      export const waiting = Promise.withResolvers();
      const health = () => ({ mounted: true, capabilities: ports });
      export default () => ({ health, retain: () => ({ gadget: {
        health, close() { closed.push("close"); bound.clear(); },
        tcp: { open: () => ({id:"peer"}), write: () => ({written:1}) },
        udp: {
          async open(id) {
            if (bound.has(id)) return { error:"busy" };
            bound.add(id);
            const gate = delayed.get(id);
            if (gate) { delayed.delete(id); gate.entered.resolve(); await gate.reply.promise; }
            return {id};
          },
          receive() { waiting.resolve(); return new Promise(() => {}); },
          stop(id) {
            stops.push(id);
            if (stalled.length) return stalled.shift();
            bound.delete(id);
            return {stopped:true};
          }
        },
      }}) });
    `);
    const local = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    const host = computer.target;
    if (!("retain" in host)) throw Error("Missing local provider");
    const retain = async () => (await host.retain({ ports: ["tcp", "udp"] })).gadget as unknown as {
      close(): Promise<void>;
      tcp: { open(): Promise<unknown>; write(id: string): Promise<unknown> };
      udp: { open(id: string): Promise<unknown>; stop(id: string): Promise<unknown>; receive(id: string): Promise<unknown> };
    };
    const delay = (id: string) => {
      const gate = { entered: Promise.withResolvers<void>(), reply: Promise.withResolvers<void>() };
      local.delayed.set(id, gate);
      return gate;
    };
    const old = await retain();
    await old.tcp.open();
    await old.udp.open("done");
    await old.udp.stop("done");
    await old.udp.open("peer");
    const read = expect(old.udp.receive("peer")).rejects.toThrow("closed");
    const late = delay("late");
    const opening = expect(old.udp.open("late")).rejects.toThrow("closed");
    await Promise.all([local.waiting.promise, late.entered.promise]);
    local.ports.pop();
    await host.health();
    await Promise.all([read, opening]);
    expect(local.stops).toEqual(["done", "peer"]);
    local.ports.push("udp");
    await expect(old.udp.open("peer")).resolves.toEqual({ error: "closed" });
    const fresh = await retain();
    const gate = stall === "Stop" ? undefined : delay("peer");
    const bind = fresh.udp.open("peer");
    if (gate) await gate.entered.promise;
    else expect(await bind).toEqual({ id: "peer" });
    late.reply.resolve();
    await vi.waitFor(() => expect(local.stops).toEqual(["done", "peer", "late"]));
    expect([...local.bound]).toEqual(["peer"]);
    expect(await old.tcp.write("peer")).toEqual({ written: 1 });
    // A later withdrawal stalls on the reused bind. Only its owner must close.
    vi.useFakeTimers();
    const stuck = Promise.withResolvers();
    if (stall !== "open") local.stalled.push(stuck.promise);
    const withdrawn = gate && expect(bind).rejects.toThrow("closed");
    local.ports.pop();
    await host.health();
    await withdrawn;
    await vi.advanceTimersByTimeAsync(1500);
    if (stall === "late Stop") gate!.reply.resolve();
    await vi.advanceTimersByTimeAsync(499);
    expect(local.closed).toEqual([]);
    expect(await fresh.tcp.write("peer")).toEqual({ written: 1 });
    await vi.advanceTimersByTimeAsync(1);
    expect(local.closed).toEqual(["close"]);
    expect(await old.tcp.write("peer")).toEqual({ written: 1 });
    local.ports.push("udp");
    const next = await retain();
    expect(await next.udp.open("peer")).toEqual({ id: "peer" });
    gate?.reply.resolve();
    stuck.resolve({ stopped: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(local.closed).toEqual(["close"]);
    expect([...local.bound]).toEqual(["peer"]);
    local.stalled.push(new Promise(() => {}));
    local.ports.pop();
    await host.health();
    expect(vi.getTimerCount()).toBe(1);
    await next.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(local.stops).toEqual(stall === "open"
      ? ["done", "peer", "late", "peer"]
      : ["done", "peer", "late", "peer", "peer"]);
    computer.revoke?.();
  } finally {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["throw", "reject", "pending", "late", "timeout", "failed", "missing", "malformed", "conflict",
  "unconfirmed-stop", "unconfirmed-closed", "closed", "stopped", "offline"])(
  "explicit UDP Stop (%s) releases the binding exactly once",
  async (result) => {
    const dir = mkdtempSync(join(tmpdir(), "computer-"));
    const path = join(dir, "stop.mjs");
    try {
      writeFileSync(path, `
        export const ports = ["udp", "tcp"];
        export const events = [];
        export const entered = Promise.withResolvers();
        export const receipt = Promise.withResolvers();
        const owners = new Map();
        const health = () => {
          if ("${result}" === "offline" && owners.has("5050")) throw Error("provider offline");
          return { mounted: true, capabilities: ports };
        };
        export default () => ({ health, retain() {
          const handle = {};
          return { gadget: {
            health, signal: ${result === "offline" ? "undefined" : "new AbortController().signal"},
            close() {
              events.push("close");
              for (const [id, owner] of owners) if (owner === handle) owners.delete(id);
            },
            tcp: { open: () => ({ id: "peer" }), write: () => ({ written: 1 }) },
            udp: {
              open(id = "5050") {
                if (owners.has(id)) return { error: "busy" };
                owners.set(id, handle);
                return { id };
              },
              stop(id) {
                events.push(id);
                const result = id === "5051" ? "stopped" : "${result}";
                entered.resolve();
                if (result === "late") return receipt.promise.then(() => {
                  if (owners.get(id) === handle) owners.delete(id);
                  return { stopped: true };
                });
                if (result === "pending" || result === "timeout") return new Promise(() => {});
                if (result === "unconfirmed-stop") return { stopped: true, unconfirmed: true };
                if (result === "unconfirmed-closed") return { error: "closed", unconfirmed: true };
                if (result === "throw") throw Error("stop failed");
                if (result === "reject") return Promise.reject(Error("stop failed"));
                if (result === "failed") return { error: "failed" };
                if (result === "missing") return;
                if (result === "conflict") return { stopped: true, error: "failed" };
                if (result === "malformed") return { stopped: "yes" };
                owners.delete(id);
                return result === "closed" ? { error: "closed" } : { stopped: true };
              }
            }
          }};
        }});
      `);
      const local = await import(pathToFileURL(path).href);
      const computer = createComputer("iterate.example", path);
      const host = computer.target;
      if (!("retain" in host)) throw Error("Missing local provider");
      const retain = async () => (await host.retain({ ports: ["udp", "tcp"] })).gadget as unknown as {
        udp: { open(id?: string): Promise<unknown>; stop(id: string): Promise<unknown> };
        tcp: { open(): Promise<unknown>; write(id: string): Promise<unknown> };
        close(): Promise<void>;
      };
      const old = await retain();
      await old.tcp.open();
      expect(await old.udp.open()).toEqual({ id: "5050" });
      const withdraw = result === "pending" || result === "late";
      if (withdraw) expect(await old.udp.open("5051")).toEqual({ id: "5051" });
      const stops = withdraw ? ["5050", "5051"] : ["5050"];
      if (withdraw || result === "timeout") vi.useFakeTimers();
      const stop = old.udp.stop("5050");
      if (result === "closed" || result === "stopped" || result === "offline") {
        expect(await stop).toEqual(result === "closed" ? { error: "closed" } : { stopped: true });
        expect(await old.tcp.write("peer")).toEqual({ written: 1 });
        expect(local.events).toEqual(["5050"]);
      } else {
        const failed = expect(stop).rejects.toThrow();
        if (withdraw || result === "timeout") await local.entered.promise;
        if (withdraw) {
          // A second successful Stop must not clear the first one's deadline.
          expect(await old.udp.stop("5051")).toEqual({ stopped: true });
          await vi.advanceTimersByTimeAsync(1000);
          local.ports.shift();
          await host.health();
          local.ports.unshift("udp");
          await failed;
          expect(await old.tcp.write("peer")).toEqual({ written: 1 });
          if (result === "late") local.receipt.resolve();
        }
        if (withdraw || result === "timeout") {
          await vi.advanceTimersByTimeAsync(withdraw ? 999 : 1999);
          expect(local.events).toEqual(stops);
          await vi.advanceTimersByTimeAsync(1);
        }
        if (!withdraw) await failed;
        if (result === "late") expect(await old.tcp.write("peer")).toEqual({ written: 1 });
        expect(local.events).toEqual(result === "late" ? stops : [...stops, "close"]);
      }
      local.ports.shift();
      await host.health();
      local.ports.unshift("udp");
      const fresh = await retain();
      expect(await fresh.udp.open()).toEqual({ id: "5050" });
      await old.close();
      expect(local.events).toEqual([...stops, "close"]);
      computer.revoke?.();
      expect(local.events).toEqual([...stops, "close", "close"]);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("port cleanup ignores completed drains and EOF but releases a reused ID after a late read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "retire.mjs");
  try {
    writeFileSync(path, `
      export const ports = ["audio", "http", "tcp"];
      export const stops = [];
      export const late = Promise.withResolvers();
      const health = () => ({ mounted: true, capabilities: ports });
      const open = id => ({id});
      export default () => ({ health, retain: () => ({ gadget: {
        health, signal: new AbortController().signal, close() { stops.push("closed"); },
        audio: {open, finish: id => id === "end" ? {stopped:true} : {stopped:true,unconfirmed:true},
                stop(id) { stops.push(id); return {stopped:true}; }},
        tcp: {open, read: id => id === "old" ? late.promise : {done:true,unconfirmed:id !== "end"},
              stop(id) { stops.push(id); return {stopped:true}; }},
        http: {listen:open, stop(id) { stops.push(id); return {error:"failed"}; }}
      }}) });
    `);
    const local = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    const host = computer.target;
    if (!("retain" in host)) throw Error("Missing local provider");
    const { gadget } = await host.retain({ ports: [...local.ports] });
    const { audio, tcp, http } = gadget as unknown as Record<string, Record<string, (id: string) => Promise<unknown>>>;
    await audio.open("end");
    await audio.finish("end");
    await tcp.open("end");
    await tcp.read("end");
    await audio.open("drain");
    await audio.finish("drain");
    await tcp.open("eof");
    await tcp.read("eof");
    await tcp.open("old");
    const read = tcp.read("old");
    await tcp.stop("old");
    await tcp.open("old");
    local.late.resolve({done:true});
    await read;
    await http.listen("server");
    local.ports.splice(0, 3);
    await host.health();
    expect(local.stops.toSorted()).toEqual(["closed", "drain", "eof", "old", "old", "server"]);
    computer.revoke?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each(["open", "signal", "provider"] as const)(
  "a single streaming grant stays revoked on a retained handle (%s)",
  async (trigger) => {
    const dir = mkdtempSync(join(tmpdir(), "computer-"));
    const path = join(dir, "selection.mjs");
    try {
      writeFileSync(path, `
        export const events = [];
        export const scoped = new AbortController();
        export const selected = ["tcp", "reading"];
        const health = () => {
          events.push("health");
          return {mounted:true, capabilities:[...selected]};
        };
        let count = 0;
        export default () => ({health, retain: () => ({gadget: {
          health, close() {}, reading: () => 7,
          tcp: {
            signal: count++ === 0 ? scoped.signal : new AbortController().signal,
            open() { events.push("opened"); return {id:"1"}; },
            stop() { events.push("stopped"); return {stopped:true}; },
            read() { events.push("blocked"); return new Promise(() => {}); },
            write(block) { events.push("write"); if (block) return new Promise(() => {}); },
          },
        }})});
      `);
      const fixture = await import(pathToFileURL(path).href);
      const computer = createComputer("iterate.example", path);
      const host = computer.target;
      if (!("retain" in host)) throw Error("Missing local provider");
      const retain = async () => (await host.retain({ ports: ["tcp", "reading"] })).gadget as unknown as {
        health(key?: string): Promise<{ capabilities: string[] }>;
        reading(): Promise<number>;
        tcp: { open(): Promise<unknown>; read(): Promise<unknown>; write(block?: boolean): Promise<unknown> };
      };
      const old = await retain();
      await old.tcp.open();
      fixture.events.length = 0;
      await old.tcp.write();
      const stopped = old.tcp.read().then(() => "returned", () => "closed");
      const inFlight = old.tcp.write(true).then(() => "returned", () => "closed");
      expect(fixture.events).toEqual(["write", "blocked", "write"]);
      fixture.selected.shift();
      if (trigger === "open") await expect(old.tcp.open()).resolves.toEqual({ error: "closed" });
      if (trigger === "signal") fixture.scoped.abort();
      if (trigger === "provider") await host.health();
      expect(await Promise.race([stopped, new Promise(resolve => setTimeout(resolve, 100))])).toBe("closed");
      expect(await inFlight).toBe("closed");
      fixture.selected.unshift("tcp");
      await expect(old.health("tcp")).rejects.toThrow();
      await expect(old.health("udp")).rejects.toThrow();
      expect((await old.health("reading")).capabilities).toEqual(["reading"]);
      expect((await old.health()).capabilities).toEqual(["reading"]);
      await expect(old.tcp.open()).resolves.toEqual({ error: "closed" });
      await expect(old.tcp.write()).resolves.toEqual({ error: "closed" });
      expect(fixture.events).not.toContain("opened");
      expect(fixture.events.filter((event: string) => event === "write")).toHaveLength(2);
      expect(fixture.events.filter((event: string) => event === "stopped")).toHaveLength(1);
      expect(await old.reading()).toBe(7);
      const fresh = await retain();
      expect(await fresh.tcp.open()).toEqual({ id: "1" });
      computer.revoke?.();
      await expect(fresh.tcp.open()).resolves.toEqual({ error: "closed" });
      expect(fixture.events.filter((event: string) => event === "opened")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("an older health check cannot withdraw a newer UDP grant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "health.mjs");
  try {
    writeFileSync(path, `
      export const ports = ["udp"];
      export const entered = Promise.withResolvers();
      export const release = Promise.withResolvers();
      export const packets = [];
      const health = () => ({ mounted: true, capabilities: [...ports] });
      export default () => ({
        async health() {
          const snapshot = health();
          if (!ports.length) {
            entered.resolve();
            await release.promise;
          }
          return snapshot;
        },
        retain: () => ({ gadget: {
          health, close() {}, signal: new AbortController().signal,
          udp: { receive() {
            const packet = Promise.withResolvers();
            packets.push(packet);
            return packet.promise;
          } },
        } }),
      });
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    const host = computer.target;
    if (!("retain" in host)) throw Error("Missing local provider");
    const retain = async () => (await host.retain({ ports: ["udp"] })).gadget as unknown as {
      udp: { receive(): Promise<unknown> };
    };
    const old = await retain();
    fixture.ports.pop();
    const stale = host.health();
    await fixture.entered.promise;
    fixture.ports.push("udp");
    const fresh = await retain();
    const delivery = fresh.udp.receive();
    fixture.release.resolve();
    await stale;
    await expect(old.udp.receive()).resolves.toEqual({ error: "closed" });
    fixture.packets[0].resolve("first");
    await expect(delivery).resolves.toBe("first");
    const pending = fresh.udp.receive();
    fixture.ports.pop();
    await host.health();
    await expect(pending).rejects.toThrow("closed");
    await expect(fresh.udp.receive()).resolves.toEqual({ error: "closed" });
    computer.revoke?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([true, false])("only signalled streams skip health checks (handle signal %s)", async whole => {
  const dir = mkdtempSync(join(tmpdir(), "computer-"));
  const path = join(dir, "raw.mjs");
  try {
    writeFileSync(path, `
      export const offered = ["fetch", "ble", "audio", "http"];
      export const held = [...offered];
      export const audio = new AbortController();
      export const events = [];
      const health = capabilities => () => {
        events.push("health");
        return { mounted: true, capabilities };
      };
      export default () => ({
        health: health(offered),
        retain: () => ({ gadget: {
          health: health(held), signal: ${whole ? "new AbortController().signal" : "undefined"}, close() {},
          fetch() { events.push("fetch"); },
          ble: { run() { events.push("ble"); } },
          audio: { signal: audio.signal, write() { events.push("write"); } },
          http: { next() { events.push("next"); } },
        }}),
      });
    `);
    const fixture = await import(pathToFileURL(path).href);
    const computer = createComputer("iterate.example", path);
    const host = computer.target;
    if (!("retain" in host)) throw Error("Missing local provider");
    const { gadget } = await host.retain({ ports: [...fixture.offered] });
    const handle = gadget as unknown as {
      fetch(): Promise<unknown>;
      ble: { run(): Promise<void> };
      audio: { write(): Promise<unknown> };
      http: { next(): Promise<unknown> };
    };
    fixture.offered.shift();
    await expect(handle.fetch()).resolves.toEqual({ error: "closed" });
    fixture.offered.unshift("fetch");
    fixture.held.splice(1, 1);
    await expect(handle.ble.run()).rejects.toThrow();
    fixture.held.splice(1, 0, "ble");
    await expect(handle.fetch()).resolves.toEqual({ error: "closed" });
    await expect(handle.ble.run()).rejects.toThrow();
    expect(fixture.events.every((event: string) => event === "health")).toBe(true);
    fixture.events.length = 0;
    await handle.audio.write();
    await handle.http.next();
    expect(fixture.events).toEqual(whole ? ["write", "next"] : ["write", "health", "health", "next"]);
    fixture.audio.abort();
    fixture.offered.pop();
    await host.health();
    fixture.events.length = 0;
    await expect(handle.audio.write()).resolves.toEqual({ error: "closed" });
    await expect(handle.http.next()).resolves.toEqual({ error: "closed" });
    expect(fixture.events).toEqual([]);
    computer.revoke?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
