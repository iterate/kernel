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
      description: "Connected Iterate CLI daemon. health() reports the platform and connection only.",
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
type Handle = Local & Record<string, unknown> & { close(): unknown; signal?: AbortSignal };
type Provider = Local & { retain(input: { ports: Port[] }): Promise<{ gadget: Handle } | { error: string }> };
type StreamReply = { id?: string; done?: boolean; stopped?: boolean; error?: string; unconfirmed?: boolean };

function completed(method: string, reply?: StreamReply) {
  if (!reply || reply.unconfirmed === true) return false;
  if (reply.error !== undefined)
    return method === "stop" && reply.error === "closed" && reply.stopped === undefined;
  return method === "read" ? reply.done === true : reply.stopped === true;
}

// Signals replace health polling for operations on an existing stream.
const streamCalls: Record<string, readonly string[]> = {
  tcp: ["read", "write", "stop"],
  udp: ["receive", "send", "stop"],
  audio: ["write", "finish", "stop"],
  http: ["next", "respond", "stop"],
};
const selection = v.object({
  ports: v.pipe(v.array(v.picklist(gadgetPorts)), v.minLength(1), v.maxLength(gadgetPorts.length)),
});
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

async function untilStopped<T>(signal: AbortSignal, run: () => Promise<T>, reason = "Computer handle closed") {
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

export function createComputer(mind: string, path?: string, log: (line: string) => void = () => {}) {
  if (!path) return { target: new Computer() };
  if (!isAbsolute(path)) throw Error("Expected an absolute computer provider path");
  const controller = new AbortController();
  const { signal } = controller;
  const handles = new Map<() => Promise<void>, (ports: readonly Port[]) => void>();
  const provider: Promise<Provider | undefined> = import(pathToFileURL(path).href)
    .then((module) => signal.aborted ? undefined : module.default({ mind, signal }))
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
    const recipients = [...handles.values()];
    const current = local ? project(await local.health()) : { ...presence, capabilities: [] };
    check();
    for (const narrow of recipients) narrow(current.capabilities);
    return current;
  }
  async function acquire(input: unknown) {
    const selected = v.safeParse(selection, input);
    if (!selected.success) return { error: "closed" };
    const { ports } = selected.output;
    const local = await provider;
    if (!local || new Set(ports).size !== ports.length) return { error: "closed" };
    const initial = await currentStatus();
    check();
    if (!ports.every((key) => initial.capabilities.includes(key))) return { error: "closed" };
    const result = await local.retain({ ports: [...ports] });
    if (!("gadget" in result)) return { error: "closed" };
    const { gadget } = result;
    const lifetime = new AbortController();
    const grant = gadget.signal;
    const allowed = new Map(ports.map(key => [key, new AbortController()]));
    const calls = new Map<string, { access: AbortSignal; signalled: boolean }>();
    // Revoking a port interrupts the RPC, but the module still owns the local
    // resources. Keep their release calls scoped to this selection and port.
    const streams = new Map<string, Map<unknown, () => void>>();
    const closed = Promise.withResolvers<void>();
    const close = () => {
      if (handles.delete(close)) {
        lifetime.abort();
        streams.clear();
        grant?.removeEventListener("abort", dispose);
        // Revoke synchronously, even when the module takes time to release its bind.
        const release = async () => { await gadget.close(); };
        void release().then(closed.resolve, closed.reject);
      }
      return closed.promise;
    };
    const dispose = () => void close().catch(() => {});
    const cleanupDeadline = () => {
      const timer = setTimeout(dispose, 2000).unref();
      const clear = () => clearTimeout(timer);
      lifetime.signal.addEventListener("abort", clear, { once: true });
      return () => {
        lifetime.signal.removeEventListener("abort", clear);
        clear();
      };
    };
    // Once Stop is dispatched, only the owning handle can safely clean up
    // an unconfirmed release. Retrying the ID could stop a newer stream.
    // Withdrawal interrupts the caller, but the original Stop retains its deadline.
    const release = async (call: () => unknown, clear = cleanupDeadline()) => {
      let confirmed = false;
      try {
        const reply = await call() as StreamReply | undefined;
        confirmed = completed("stop", reply);
        return reply;
      } finally {
        clear();
        if (!confirmed) dispose();
      }
    };
    const open = async (key: string, call: () => unknown, access: AbortSignal) => {
      // A provider may already own the bind before it returns its ID.
      // Withdrawal starts one deadline for both the ID and the Stop receipt.
      let clear: (() => void) | undefined;
      const withdrawn = () => {
        if (!lifetime.signal.aborted) clear = cleanupDeadline();
      };
      access.addEventListener("abort", withdrawn, { once: true });
      try {
        const reply = await call() as StreamReply | undefined;
        if (lifetime.signal.aborted) return reply;
        const id = reply?.id;
        if (id === undefined && typeof reply?.error === "string" && reply.error && !reply.unconfirmed) {
          clear?.();
          return reply;
        }
        if (!reply || typeof id !== "string" || !id || reply.error !== undefined || reply.unconfirmed)
          throw Error("Unconfirmed computer stream open");
        const port = methods[key] as { stop(id: string): unknown };
        const stop = () => void release(() => port.stop(id), clear).catch(() => {});
        if (clear) stop();
        else {
          const resources = streams.get(key) ?? new Map<unknown, () => void>();
          resources.set(id, stop);
          streams.set(key, resources);
        }
        return reply;
      } catch (error) {
        // Even before withdrawal, an uncertain bind has no safe ID to stop.
        dispose();
        throw error;
      } finally {
        access.removeEventListener("abort", withdrawn);
      }
    };
    const revokePort = (key: Port) => {
      const controller = allowed.get(key);
      allowed.delete(key);
      controller?.abort();
      const open = streams.get(key);
      streams.delete(key);
      if (open) for (const stop of open.values()) stop();
    };
    const narrow = (keys: readonly Port[]) => {
      for (const key of allowed.keys()) if (!keys.includes(key)) revokePort(key);
    };
    handles.set(close, narrow);
    const active = () => {
      check();
      if (lifetime.signal.aborted || grant?.aborted) throw Error("Computer handle closed");
    };
    const health = async () => {
      active();
      const current = await currentStatus();
      active();
      const raw = await gadget.health();
      active();
      const retained = project(raw, [...allowed.keys()].filter(key => current.capabilities.includes(key)));
      narrow(retained.capabilities);
      return retained;
    };
    const methods: Record<string, unknown> = { health, close };
    try {
      grant?.addEventListener("abort", dispose, { once: true });
      active();
      for (const [key, controller] of allowed) {
        const port = gadget[key];
        if (!port) throw Error(`Missing computer capability ${key}`);
        // A provider can withdraw a single stream while a read is blocked.
        const scoped = (port as { signal?: AbortSignal }).signal;
        const access = AbortSignal.any([lifetime.signal, controller.signal]);
        calls.set(key, { access, signalled: grant instanceof AbortSignal || scoped instanceof AbortSignal });
        if (scoped) {
          if (scoped.aborted) throw Error("Computer capability revoked");
          scoped.addEventListener("abort", () => revokePort(key), { once: true, signal: access });
        }
        methods[key] = typeof port === "function" ? port.bind(gadget) : port;
      }
      // Admission requires every requested port. After delivery each has its own lifetime.
      const admission = AbortSignal.any(Array.from(calls.values(), port => port.access));
      const status = await untilStopped(admission, health, "Computer capability revoked");
      if (allowed.size !== ports.length) throw Error("Computer capability revoked");
      active();
      const target = rpcTargetOf(methods, async (key, call, method, args) => {
        if (key === "close") return close();
        // A retained admission check shares the selected port's lifetime.
        // Whole-handle health still reports whichever siblings remain.
        if (key === "health" && args.length) {
          const selected = typeof args[0] === "string" && calls.get(args[0]);
          if (!selected) throw Error("Computer capability revoked");
          return untilStopped(selected.access, health, "Computer capability revoked");
        }
        const port = calls.get(key);
        const access = port?.access ?? lifetime.signal;
        const stream = streamCalls[key]?.includes(method);
        const opening = (method === "open" || method === "listen") && streamCalls[key];
        if (access.aborted && (stream || opening)) return { error: "closed" };
        active();
        // A failed health check precedes the bind. Once submitted, a lost
        // reply stays uncertain and the owner must still release a late ID.
        if (opening) {
          try {
            await untilStopped(access, health);
          } catch {
            if (!access.aborted) return { error: "unavailable" };
          }
          if (access.aborted) return { error: "closed" };
        }
        return untilStopped(access, async () => {
          // Release an owned stream even when the provider cannot report health.
          const id = args[0];
          if (method === "stop" && streams.get(key)?.delete(id)) return release(call);
          if (!opening && key !== "health" && !(stream && port?.signalled)) {
            try {
              await health();
            } catch (error) {
              // No request was submitted. A lost reply from fetch itself stays uncertain.
              if (key === "fetch" && !access.aborted) return { error: "unavailable" };
              throw error;
            }
            if (access.aborted) throw Error("Computer capability revoked");
          }
          active();
          const resources = method === "finish" || method === "read" ? streams.get(key) : undefined;
          const current = resources?.get(id);
          const answer = opening
            ? await open(key, call, access)
            : await call() as StreamReply | undefined;
          // A final reply from a previous use of this ID cannot retire its successor.
          if (current && completed(method, answer) && resources?.get(id) === current)
            resources.delete(id);
          active();
          return answer;
        });
      });
      Object.defineProperty(target, Symbol.dispose, { value: dispose });
      return { gadget: target, status };
    } catch (error) {
      dispose();
      throw error;
    }
  }
  class Configured extends Computer {
    override describe() {
      return {
        description: "Connected Iterate CLI daemon. Use health() to see locally granted capabilities.",
        typescript: `type Provider = import("@repos/gadgets/api/gadget.mjs").CustomProvider;
type Grant = Extract<Awaited<ReturnType<Provider["retain"]>>, { gadget: unknown }>;
interface Actor extends Provider {
  retain(request: Parameters<Provider["retain"]>[0]): Promise<(Grant & { status: Awaited<ReturnType<Actor["health"]>> }) | { error: "closed" }>;
  describe(): Promise<{ description: string; typescript: string }>;
  health(): Promise<import("@repos/gadgets/api/gadget.mjs").GadgetStatus & { board: "cli"; mounted: true; platform: string }>;
}`,
      };
    }
    override health() {
      return untilStopped(signal, currentStatus, "Computer disconnected");
    }
    retain(input: unknown) {
      return untilStopped(signal, () => acquire(input), "Computer disconnected");
    }
  }
  return {
    target: new Configured(),
    revoke() {
      controller.abort();
      for (const close of handles.keys()) void close().catch(() => {});
    },
  };
}
