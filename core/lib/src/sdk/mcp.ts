import { RpcTarget } from "cloudflare:workers";
import type { Person, Principal } from "../principal.ts";
import { codedError } from "../lib.ts";

export type McpClient = {
  name?: string;
  version?: string;
  person?: Person;
  member?: Principal;
};

export type McpToolDescription = {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
};

export type McpServerTarget = {
  instructions?(): string | Promise<string>;
  tools?(): McpToolDescription[] | Promise<McpToolDescription[]>;
  skills?(): Record<string, string | Uint8Array> | Promise<Record<string, string | Uint8Array>>;
};

export async function callMcpTarget(
  host: object,
  base: object,
  target: string,
  targetArgs: unknown[],
  method: string,
  args: unknown[],
): Promise<unknown> {
  const make = declaredMethod(host, target, base);
  if (!make) throw codedError("NOT_A_METHOD", `the config has no method ${target}`);
  const made: unknown = await Reflect.apply(make, host, targetArgs);
  if (!(made instanceof RpcTarget))
    throw codedError(
      "NOT_A_METHOD",
      `${target}() must answer an RpcTarget: the MCP server's class`,
    );
  const call = declaredMethod(made, method);
  if (!call) return undefined;
  return await Reflect.apply(call, made, args);
}

function declaredMethod(value: object, name: string, base?: object) {
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    if (!Object.hasOwn(value, name)) return undefined;
    const member = Object.getOwnPropertyDescriptor(value, name)?.value as unknown;
    return typeof member === "function" ? (member as (...args: unknown[]) => unknown) : undefined;
  }
  for (
    let prototype: unknown = proto;
    prototype &&
    prototype !== Object.prototype &&
    prototype !== RpcTarget.prototype &&
    prototype !== base;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    if (!Object.hasOwn(prototype, name)) continue;
    const member = Object.getOwnPropertyDescriptor(prototype, name)?.value as unknown;
    return typeof member === "function" && name !== "constructor"
      ? (member as (...args: unknown[]) => unknown)
      : undefined;
  }
  return undefined;
}
