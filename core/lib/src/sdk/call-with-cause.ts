// @ts-ignore -- without Node's types the import has none; it is typed where it is constructed
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { RpcStub as CapnwebRpcStub, RpcTarget as CapnwebRpcTarget } from "capnweb";
import type { GoldenTicket } from "../api.ts";
import { runCausedBy } from "../cause.ts";
import { codedError } from "../lib.ts";
import type { Principal } from "../principal.ts";
import type { StreamEvent } from "../stream/processor.ts";

export type OnBehalfOf = NonNullable<StreamEvent["source"]["onBehalfOf"]> & { member?: true };

/** WHO ASKED FOR A `forPerson(asked)` CALL: either a signed-in person (`OnBehalfOf`) or an
 *  anonymous visitor (`principal: null`, `member: false`), optionally bearing a `GoldenTicket`. */
export type PersonAsked = Omit<OnBehalfOf, "principal" | "member" | "via"> & {
  principal: Principal | null;
  member?: boolean;
  via?: { appPage: string } | null;
  ticket?: GoldenTicket;
};

export type RpcSteps = (string | [string, ...unknown[]])[];

const walkCaller = new (NodeAsyncLocalStorage as new <T>() => {
  run<R>(store: T, code: () => R): R;
  getStore(): T | undefined;
})<{ callerPath: string | undefined; onBehalfOf: OnBehalfOf | undefined }>();

const PLATFORM_ONLY_WALK_METHODS: ReadonlySet<string> = new Set([
  "callWithCause",
  "getItx",
  "forPerson",
  "processMindEvent",
  "openShare",
  "deliverEvent",
  "mcpCall",
  "fetchAsVisitor",
  "keepCode",
  "email",
]);

class HandleSentinel extends RpcTarget {}

export const isHandleSentinel = (value: unknown): boolean => value instanceof HandleSentinel;

function isRestTakingHandle(
  value: unknown,
): value is { takesTheRest: true; invoke(steps: RpcSteps): unknown } {
  return (
    value instanceof CapnwebRpcTarget &&
    (value as { takesTheRest?: unknown }).takesTheRest === true &&
    typeof (value as { invoke?: unknown }).invoke === "function"
  );
}

function assertStepAllowed(name: string, index: number): void {
  if (name === "getItx") throw codedError("NOT_A_METHOD", "getItx is the code's own");
  if (PLATFORM_ONLY_WALK_METHODS.has(name) || (index > 0 && name === "processEvent"))
    throw codedError("NOT_A_METHOD", `${name} is the platform's alone`);
}

export function walkUnderCause(
  host: object,
  cause: unknown,
  steps: RpcSteps,
  callerPath?: string,
  onBehalfOf?: OnBehalfOf,
): Promise<unknown> {
  return runCausedBy(cause, () =>
    walkCaller.run({ callerPath, onBehalfOf }, async () => {
      let value: unknown = host;
      for (const [index, step] of steps.entries()) {
        if (isRestTakingHandle(value)) {
          const rest = steps.slice(index);
          for (const tail of rest)
            assertStepAllowed(typeof tail === "string" ? tail : tail[0], index + 1);
          value = await value.invoke(rest);
          break;
        }
        const [name, ...args] = typeof step === "string" ? [step] : step;
        assertStepAllowed(name, index);
        const member = memberRpcReaches(value, name);
        value =
          typeof step === "string"
            ? await member
            :
              await Reflect.apply(member as (...a: unknown[]) => unknown, value, args);
      }
      if (value instanceof (CapnwebRpcStub as unknown as new () => object)) {
        (value as Partial<Disposable>)[Symbol.dispose]?.();
        return new HandleSentinel();
      }
      if (isRestTakingHandle(value)) return new HandleSentinel();
      return value;
    }),
  );
}

export const currentCallerPath = (): string | undefined => walkCaller.getStore()?.callerPath;

export const currentOnBehalfOf = (): OnBehalfOf | undefined => walkCaller.getStore()?.onBehalfOf;

export function hasRpcReachableMethod(value: unknown, name: string): boolean {
  if (PLATFORM_ONLY_WALK_METHODS.has(name) || name === "processEvent") return false;
  try {
    return typeof memberRpcReaches(value, name) === "function";
  } catch {
    return false;
  }
}

function memberRpcReaches(value: unknown, name: string): unknown {
  if (value instanceof (RpcStub as unknown as new () => object))
    return (value as Record<string, unknown>)[name];
  const prototype = typeof value === "object" && value ? Object.getPrototypeOf(value) : undefined;
  const reaches =
    value instanceof RpcTarget ||
    value instanceof DurableObject ||
    value instanceof WorkerEntrypoint
      ? name in value && !Object.hasOwn(value, name) && !(name in Object.prototype)
      :
        (prototype === Object.prototype || prototype === Array.prototype || prototype === null) &&
        Object.hasOwn(value as object, name);
  if (!reaches) throw codedError("NOT_A_METHOD", `${name} is no method Workers RPC would reach`);
  return (value as Record<string, unknown>)[name];
}
