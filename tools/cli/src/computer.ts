// The daemon's computer. Keep the separate, explicitly started use-my-computer
// provider and its permissions out of this target.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { RpcTarget } from "capnweb";
import * as v from "valibot";
import { writePrivateJson } from "./config.ts";
import { gadgetPorts } from "./gadget-ports.ts";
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
const selection = v.object({
  ports: v.pipe(v.array(v.picklist(gadgetPorts)), v.minLength(1), v.maxLength(gadgetPorts.length)),
});
const size = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const limits = {
  lights: v.object({
    kind: v.picklist(["mono-green", "backlight", "ring"]),
    color: v.boolean(),
    mask: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  }),
  audio: v.object({ format: v.literal("pcm_s16le"), rate: v.literal(48000), channels: v.literal(1), maxBytes: size }),
  ble: v.object({ pairing: v.literal("catalog"), approval: v.literal("system") }),
  wifi: v.object({
    pairing: v.literal("hotspot"),
    transports: v.array(v.picklist(["tcp", "udp", "http"])),
    encodings: v.array(v.picklist(["json", "form"])),
  }),
  setup: v.object({
    open: v.literal(true),
    foreground: v.literal(true),
    gadgetWiFi: v.boolean(),
    bluetooth: v.optional(v.literal("catalog")),
    sessionSeconds: size,
  }),
  fetch: v.object({ maxBytes: size }),
  udp: v.object({ maxBytes: size, maxSockets: size }),
  tcp: v.object({ maxBytes: size, tls: v.boolean() }),
  http: v.object({
    fetch: v.literal(true),
    methods: v.pipe(v.array(v.picklist(["GET", "POST"])), v.maxLength(2)),
    maxBytes: size,
    maxResponseBytes: size,
    bonjour: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(80))), v.maxLength(32))),
  }),
};
const status = v.looseObject({
  mounted: v.literal(true),
  capabilities: v.pipe(v.array(v.string()), v.maxLength(32)),
});

function project(raw: unknown, ports: readonly Port[] = gadgetPorts) {
  const local = v.parse(status, raw);
  const capabilities = ports.filter((key) => local.capabilities.includes(key));
  const metadata: Record<string, unknown> = {};
  for (const key of capabilities) {
    if (Object.hasOwn(limits, key) && local[key] !== undefined)
      metadata[key] = v.parse(limits[key as keyof typeof limits], local[key]);
  }
  return { ...presence, capabilities, ...metadata };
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
  const handles = new Set<() => Promise<void>>();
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
    const current = local ? project(await local.health()) : { ...presence, capabilities: [] };
    check();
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
    const close = async () => {
      if (!handles.delete(close)) return;
      lifetime.abort();
      grant?.removeEventListener("abort", dispose);
      await gadget.close();
    };
    const dispose = () => void close().catch(() => {});
    handles.add(close);
    const active = () => {
      check();
      if (lifetime.signal.aborted || grant?.aborted) throw Error("Computer handle closed");
    };
    const health = async () => {
      active();
      const current = await currentStatus();
      active();
      const retained = project(await gadget.health(), ports);
      active();
      if (!ports.every((key) => current.capabilities.includes(key) && retained.capabilities.includes(key))) {
        dispose();
        throw Error("Computer capability revoked");
      }
      return retained;
    };
    try {
      grant?.addEventListener("abort", dispose, { once: true });
      const methods: Record<string, unknown> = { health, close };
      await untilStopped(lifetime.signal, health);
      active();
      for (const key of ports) {
        const port = gadget[key];
        if (!port) throw Error(`Missing computer capability ${key}`);
        methods[key] = typeof port === "function" ? port.bind(gadget) : port;
      }
      const target = rpcTargetOf(methods, async (key, call) => {
        if (key === "close") return close();
        active();
        return untilStopped(lifetime.signal, async () => {
          // A local provider with immediate revocation needs no health round trip per packet.
          if (!grant && key !== "health") await health();
          active();
          const answer = await call();
          active();
          return answer;
        });
      });
      Object.defineProperty(target, Symbol.dispose, { value: dispose });
      return { gadget: target };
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
interface Actor extends Provider {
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
      for (const close of handles) void close().catch(() => {});
    },
  };
}
