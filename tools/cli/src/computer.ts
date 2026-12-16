// The daemon's computer. Keep the separate, explicitly started use-my-computer
// provider and its permissions out of this target.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { RpcTarget } from "capnweb";
import * as v from "valibot";
import { writePrivateJson } from "./config.ts";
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
type Handle = Local & Record<string, unknown> & { close(): unknown };
type Provider = Local & { retain(): Promise<{ device: Handle } | { error: string }> };
const status = v.object({
  mounted: v.literal(true),
  capabilities: v.pipe(v.array(v.string()), v.maxLength(32)),
});
const ports = new Set([
  "lights", "screen", "setup", "ble", "wifi", "audio", "fetch", "tcp", "udp", "http", "diagnostics",
]);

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
  class Configured extends Computer {
    override describe() {
      return {
        description: "Connected Iterate CLI daemon. Use health() to see locally granted capabilities.",
        typescript: `interface Actor {
  describe(): Promise<{ description: string; typescript: string }>;
  health(): Promise<{ board: "cli"; mounted: true; platform: string; capabilities: string[] }>;
  retain(): ReturnType<import("@repos/gadgets/devices/gadget.mjs").CustomProvider["retain"]>;
}`,
      };
    }
    override async health() {
      check();
      const local = await provider;
      check();
      const current = local && v.parse(status, await local.health());
      check();
      return { ...presence, capabilities: current?.capabilities.filter((k) => ports.has(k)) ?? [] };
    }
    async retain() {
      let initial = (await this.health()).capabilities;
      const local = await provider;
      check();
      if (!local || !initial.length) return { error: "closed" };
      const result = await local.retain();
      if (!("device" in result)) return { error: "closed" };
      const device = result.device;
      const close = async () => {
        if (handles.delete(close)) await device.close();
      };
      handles.add(close);
      const active = () => {
        check();
        if (!handles.has(close)) throw Error("Computer handle closed");
      };
      const health = async () => {
        active();
        const current = await this.health();
        active();
        const retained = v.parse(status, await device.health());
        active();
        initial = initial.filter((k) => current.capabilities.includes(k) && retained.capabilities.includes(k));
        if (!initial.length) await close();
        return { ...presence, capabilities: [...initial] };
      };
      try {
        const methods: Record<string, unknown> = {
          health,
          close,
          describe: () => typeof device.describe === "function" ? device.describe() : this.describe(),
        };
        const grant = await health();
        if (!grant.capabilities.length) return { error: "closed" };
        for (const key of grant.capabilities) {
          const port = device[key];
          if (!port) throw Error(`Missing computer capability ${key}`);
          methods[key] = typeof port === "function" ? port.bind(device) : port;
        }
        const target = rpcTargetOf(methods, async key => {
          if (key === "close" || key === "health") return;
          const live = await health();
          active();
          if (key !== "describe" && !live.capabilities.includes(key))
            throw Error("Computer capability revoked");
        });
        Object.defineProperty(target, Symbol.dispose, { value: () => void close().catch(() => {}) });
        return { device: target };
      } catch (error) {
        await close();
        throw error;
      }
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
