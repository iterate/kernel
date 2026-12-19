// The daemon's computer. Keep the separate, explicitly started use-my-computer
// provider and its permissions out of this target.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { RpcTarget } from "capnweb";
import * as v from "valibot";
import { writePrivateJson } from "./config.ts";
import { gadgetPorts, limits } from "./gadget-ports.ts";
import { rpcTargetOf } from "./provide.ts";

const names = v.record(v.string(), v.pipe(v.string(), v.regex(/^computer[0-9a-f]{16}$/)));

// The single daemon owns this file. Never derive a public identifier from the user's
// host label, hardware, account or credentials. Each canonical mind gets its own ID.
export function computerName(directory: string, address: string) {
  const path = join(directory, "computers.json");
  const saved = existsSync(path) ? v.parse(names, JSON.parse(readFileSync(path, "utf8"))) : {};
  if (Object.hasOwn(saved, address)) return saved[address];
  const name = "computer" + randomBytes(8).toString("hex");
  writePrivateJson(path, { ...saved, [address]: name });
  return name;
}

const presence = { board: "cli", mounted: true, platform: process.platform } as const;

export class Computer extends RpcTarget {
  describe() {
    return {
      description:
        "Connected Iterate CLI daemon. health() reports the platform and connection only.",
      typescript: computerTypes,
    };
  }

  async health() {
    return { ...presence };
  }
}

export const computerTypes = `interface Actor {
  describe(): Promise<{ description: string; typescript: string }>;
  health(): Promise<{ board: "cli"; mounted: true; platform: string }>;
}`;

// A trusted local module supplies only this mind's opted-in gadget methods.
// Never pass it the authenticated root, or take its location from a remote call.
type Local = { health(): unknown };
type Port = (typeof gadgetPorts)[number];
type Handle = Local & Partial<Record<Port, unknown>> & { close(): unknown; signal?: AbortSignal };
type Provider = Local & {
  retain(input: { ports: Port[] }): Promise<{ gadget: Handle } | { error: string }>;
};
type Stream = "audio" | "tcp" | "udp" | "http";
type Reply = {
  id?: string;
  requestId?: string;
  signal?: AbortSignal;
  error?: string;
  unconfirmed?: boolean;
  stopped?: boolean;
  done?: boolean;
  sent?: boolean;
  name?: string;
  framed?: boolean;
  maxResponseBytes?: number;
};
type Operation = (...args: unknown[]) => Promise<Reply>;
type PortMethods = Record<string, Operation> & { signal?: AbortSignal };

const status = v.looseObject({
  mounted: v.literal(true),
  capabilities: v.pipe(v.array(v.string()), v.maxLength(32)),
});

function project(raw: unknown, ports: readonly Port[] = gadgetPorts) {
  const local = v.parse(status, raw);
  const capabilities = ports.filter((key) => local.capabilities.includes(key));
  const values = Object.fromEntries(
    capabilities.filter((key) => Object.hasOwn(local, key)).map((key) => [key, local[key]]),
  );
  return { ...presence, capabilities, ...v.parse(limits, values) };
}

class GadgetError extends Error {
  readonly dispatch: "not-sent" | "replied" | "unknown";
  constructor(cause: unknown, dispatch: GadgetError["dispatch"]) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "GadgetError";
    this.dispatch = dispatch;
  }
}

async function untilStopped<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
  reason = "Computer handle closed",
) {
  if (signal.aborted) throw Error(reason);
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(Error(reason));
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([run(), stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

export function createComputer(
  mind: string,
  path?: string,
  log: (line: string) => void = () => {},
) {
  if (!path) return { target: new Computer() };
  if (!isAbsolute(path)) throw Error("Expected an absolute computer provider path");
  const controller = new AbortController();
  const { signal } = controller;
  const active = new Map<() => void, Port>();
  const provider: Promise<Provider | undefined> = import(pathToFileURL(path).href)
    .then((module) => (signal.aborted ? undefined : module.default({ mind, signal })))
    .catch(() => {
      log(`Could not load computer provider for ${mind}`);
      return undefined;
    });
  const check = () => {
    if (signal.aborted) throw Error("Computer disconnected");
  };
  async function currentStatus() {
    check();
    const local = await provider;
    check();
    // A delayed observation cannot revoke grants issued after the check began.
    const recipients = [...active];
    const current = local ? project(await local.health()) : { ...presence, capabilities: [] };
    check();
    for (const [withdraw, key] of recipients) if (!current.capabilities.includes(key)) withdraw();
    return current;
  }

  // A local selection owns exactly one operation or stream. Nothing on the wire
  // can choose another port, supply a resource ID or call the module directly.
  async function acquire(key: Port) {
    check();
    const local = await provider;
    if (!local || !(await currentStatus()).capabilities.includes(key))
      throw Error("Computer capability unavailable");
    check();
    const result = await local.retain({ ports: [key] });
    if (!("gadget" in result)) throw Error("Computer capability unavailable");
    const { gadget } = result;
    const port = gadget[key] as PortMethods;
    const closed = new AbortController();
    const access = closed.signal;
    const scoped = port?.signal;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active.delete(withdraw);
      closed.abort();
      void Promise.resolve()
        .then(() => gadget.close())
        .catch(() => log("Computer provider close failed"));
    };
    let cleanup = release;
    const withdraw = () => {
      if (access.aborted) return;
      closed.abort();
      cleanup();
    };
    active.set(withdraw, key);
    const validate = async () => {
      await currentStatus();
      access.throwIfAborted();
      const held = project(await gadget.health(), [key]);
      if (!held.capabilities.includes(key)) withdraw();
      access.throwIfAborted();
    };
    try {
      check();
      if (!port) throw Error("Missing computer capability");
      for (const grant of [gadget.signal, scoped]) {
        if (grant !== undefined && (!(grant instanceof AbortSignal) || grant.aborted))
          throw Error("Computer capability revoked");
        grant?.addEventListener("abort", withdraw, { once: true, signal: access });
      }
      await untilStopped(access, validate, "Computer capability revoked");
      check();
      access.throwIfAborted();
      return {
        access,
        port,
        release,
        onWithdraw(fn: () => void) {
          cleanup = fn;
        },
        async send(method: string, args: unknown[], existing = false) {
          let sent = false;
          try {
            return await untilStopped(access, async () => {
              if (existing && !scoped && !gadget.signal) await validate();
              access.throwIfAborted();
              check();
              sent = true;
              const reply = await (method
                ? port[method](...args)
                : (gadget[key] as Operation).apply(gadget, args));
              if (key !== "reading") {
                if (reply?.unconfirmed)
                  throw new GadgetError("Computer reply unconfirmed", "unknown");
                if (reply?.error) throw new GadgetError(reply.error, "replied");
              }
              return reply;
            });
          } catch (error) {
            if (error instanceof GadgetError) throw error;
            throw new GadgetError(error, sent ? "unknown" : "not-sent");
          }
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async function admitted(key: Port) {
    try {
      return await untilStopped(signal, () => acquire(key), "Computer disconnected");
    } catch (error) {
      throw new GadgetError(error, "not-sent");
    }
  }

  function use(key: Port, method = "") {
    return async (...args: unknown[]) => {
      const grant = await admitted(key);
      try {
        return await grant.send(method, args);
      } finally {
        grant.release();
      }
    };
  }

  function open(key: Stream) {
    return async (...args: unknown[]) => {
      const grant = await admitted(key);
      const { access, port, release } = grant;
      let id: string | undefined,
        expired = false;
      const withdrawal = Promise.withResolvers<never>();
      void withdrawal.promise.catch(() => {});
      let stopped: Promise<{ stopped: true }> | undefined;
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        clearTimeout(timer);
        release();
      };
      // One deadline covers a late open and its stop. Never retry an uncertain
      // ID: by then the module might have assigned it to a different owner.
      const interrupted = new GadgetError("Computer handle closed", "unknown");
      const deadline = Promise.withResolvers<never>();
      void deadline.promise.catch(() => {});
      function expire() {
        timer ??= setTimeout(() => {
          expired = true;
          finish();
          deadline.reject(interrupted);
        }, 2000).unref();
      }
      // The local Stop continues to its receipt even if its caller loses access.
      async function shutdown() {
        expire();
        try {
          const result = await Promise.race([port.stop(id), deadline.promise]);
          const absent = result?.error === "closed" && result.stopped === undefined;
          if (
            !result ||
            result.unconfirmed ||
            (!absent && (result.error || result.stopped !== true))
          )
            throw Error("Computer stop unconfirmed");
          return { stopped: true as const };
        } catch (error) {
          throw new GadgetError(error, "unknown");
        } finally {
          finish();
        }
      }
      const stop = async () => {
        if (stopped) return stopped;
        if (access.aborted) throw interrupted;
        // A provider can revoke access synchronously inside stop(). Publish the
        // pending receipt first so withdrawal cannot issue the same Stop twice.
        const receipt = Promise.withResolvers<{ stopped: true }>();
        stopped = Promise.race([receipt.promise, withdrawal.promise]);
        receipt.resolve(shutdown());
        return stopped;
      };
      const dispose = () => void stop().catch(() => {});
      grant.onWithdraw(() => {
        withdrawal.reject(interrupted);
        if (signal.aborted) {
          expired = true;
          deadline.reject(interrupted);
          finish();
        } else if (!id) expire();
        else if (!stopped) void shutdown().catch(() => {});
      });
      const opening = async () => {
        try {
          const reply = await port[key === "http" ? "listen" : "open"](...args);
          if (reply?.id === undefined && reply?.error && !reply.unconfirmed)
            throw new GadgetError(reply.error, "replied");
          if (
            expired ||
            !reply ||
            reply.unconfirmed ||
            reply.error !== undefined ||
            typeof reply.id !== "string" ||
            !reply.id
          )
            throw Error("Invalid computer resource");
          id = reply.id;
          if (access.aborted) await shutdown();
          return reply;
        } catch (error) {
          if (access.aborted) finish();
          throw error;
        }
      };
      if (access.aborted) throw new GadgetError("Computer handle closed", "not-sent");
      const opened = await untilStopped(access, opening).catch((error) => {
        if (!access.aborted) finish();
        throw error instanceof GadgetError ? error : new GadgetError(error, "unknown");
      });
      const writes = new Set<Promise<Reply>>();
      const send = async (method: string, ...data: unknown[]) => {
        if (stopped || access.aborted) throw new GadgetError("Computer handle closed", "not-sent");
        const pending = grant.send(method, [id, ...data], true);
        if (method === "write") writes.add(pending);
        const result = await pending.finally(() => writes.delete(pending));
        if ((method === "read" && result.done) || method === "finish") {
          if (method === "finish" && !result.stopped)
            throw new GadgetError("Missing finish receipt", "unknown");
          stopped ??= Promise.resolve({ stopped: true });
          if (writes.size) {
            expire();
            await Promise.race([Promise.allSettled(writes), deadline.promise]).catch(() => {});
          }
          finish();
        }
        return result;
      };
      const next = async () => {
        const { requestId, signal: _signal, ...request } = await send("next");
        if (!requestId) throw new GadgetError("Invalid HTTP request", "unknown");
        let answered = false;
        return {
          ...request,
          reply: rpcTargetOf({
            async respond(...values: unknown[]) {
              if (answered) throw new GadgetError("Request already answered", "not-sent");
              answered = true;
              const receipt = await send("respond", requestId, ...values);
              if (!receipt.sent) throw new GadgetError("Missing HTTP send receipt", "unknown");
              return receipt;
            },
          }),
        };
      };
      const write = (bytes: Uint8Array) => send("write", bytes);
      const methods =
        key === "tcp"
          ? { write, read: () => send("read") }
          : key === "udp"
            ? { send: (bytes: Uint8Array) => send("send", bytes), receive: () => send("receive") }
            : key === "audio"
              ? { write, finish: () => send("finish") }
              : { next };
      const child = rpcTargetOf({ ...methods, stop });
      Object.defineProperty(child, Symbol.dispose, { value: dispose });
      if (key !== "http") return child;
      const { name, maxResponseBytes, framed } = opened;
      return { name, listener: child, maxResponseBytes, framed };
    };
  }

  class Configured extends Computer {
    override describe() {
      return {
        description:
          "Connected Iterate CLI daemon. Call health() for locally enabled capabilities. Stop streams when finished.",
        typescript: `type Ports = import("@repos/gadgets/api/gadget.mjs").GadgetInterfaces;
interface Actor extends Partial<Ports> {
  describe(): Promise<{ description: string; typescript: string }>;
  health(): Promise<import("@repos/gadgets/api/gadget.mjs").GadgetStatus & { board: "cli"; mounted: true; platform: string }>;
}`,
      };
    }
    override health() {
      return untilStopped(signal, currentStatus, "Computer disconnected");
    }
    get lights() {
      return rpcTargetOf({ set: use("lights", "set") });
    }
    get screen() {
      return rpcTargetOf({ info: use("screen", "info"), setImage: use("screen", "setImage") });
    }
    get capture() {
      return rpcTargetOf({ snapshot: use("capture", "snapshot") });
    }
    get setup() {
      return rpcTargetOf({ open: use("setup", "open") });
    }
    get ble() {
      return rpcTargetOf({
        pair: use("ble", "pair"),
        run: use("ble", "run"),
        forget: use("ble", "forget"),
      });
    }
    get wifi() {
      return rpcTargetOf({ start: use("wifi", "start"), status: use("wifi", "status") });
    }
    get tcp() {
      return rpcTargetOf({ open: open("tcp") });
    }
    get udp() {
      return rpcTargetOf({ open: open("udp") });
    }
    get audio() {
      return rpcTargetOf({ open: open("audio") });
    }
    get http() {
      return rpcTargetOf({ listen: open("http") });
    }
    reading() {
      return use("reading")();
    }
    diagnostics(...args: unknown[]) {
      return use("diagnostics")(...args);
    }
    fetch(...args: unknown[]) {
      return use("fetch")(...args);
    }
  }
  return {
    target: new Configured(),
    revoke() {
      controller.abort();
      for (const withdraw of active.keys()) withdraw();
    },
  };
}
