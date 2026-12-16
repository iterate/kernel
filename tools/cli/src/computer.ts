// The daemon's presence only. Keep the separate, explicitly started use-my-computer
// provider and its permissions out of this target.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RpcTarget } from "capnweb";
import * as v from "valibot";
import { writePrivateJson } from "./config.ts";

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

export class Computer extends RpcTarget {
  describe() {
    return {
      description: "Connected Iterate CLI daemon. health() reports the platform and connection only.",
      typescript: computerTypes,
    };
  }

  health() {
    return { board: "cli", mounted: true, platform: process.platform } as const;
  }
}

export const computerTypes = `interface Actor {
  describe(): Promise<{ description: string; typescript: string }>;
  health(): Promise<{ board: "cli"; mounted: true; platform: string }>;
}`;
