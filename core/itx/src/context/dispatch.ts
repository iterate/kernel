import { RpcTarget } from "capnweb";
import { RpcStub as NativeRpcStub, RpcTarget as WorkerRpcTarget } from "cloudflare:workers";
import {
  InvokeHandle,
  normalizedItxExpression,
  print,
  type ItxExpression,
  type ItxExpressionInput,
} from "iterate/expression";
import { codedError, releaseRpcSessions } from "iterate/lib";

const PIPELINED_RPC_BRANDS: (abstract new (...args: never[]) => unknown)[] = [];
export function registerPipelinedRpcBrand(brand: abstract new (...args: never[]) => unknown): void {
  PIPELINED_RPC_BRANDS.push(brand);
}
const pipelined = (v: unknown): boolean => PIPELINED_RPC_BRANDS.some((b) => v instanceof b);

const RPC_SESSION_BRANDS: (abstract new (...args: never[]) => unknown)[] = [];
export function registerRpcSessionBrand(brand: abstract new (...args: never[]) => unknown): void {
  RPC_SESSION_BRANDS.push(brand);
}
export const holdsRpcSession = (v: unknown): boolean => RPC_SESSION_BRANDS.some((b) => v instanceof b);

export const isMissingRpcMethod = (error: unknown, method: string): boolean =>
  String(error).includes(`does not implement the method "${method}"`);

// workerd keeps a rejected call's session, and the far actor, open until its promise is disposed,
// and an idle isolate may not collect it for many minutes.
export async function awaitAnswerReleasedIfRejected(answer: unknown): Promise<unknown> {
  try {
    return await answer;
  } catch (error) {
    if (holdsRpcSession(answer)) releaseRpcSessions([answer]);
    throw error;
  }
}

const FUNCTION_PROTOTYPE_CALLS: ReadonlySet<unknown> = new Set([
  Function.prototype.apply,
  Function.prototype.bind,
  Function.prototype.call,
]);

function stepGet(value: object, key: string): unknown {
  if (key === "__proto__" || key === "constructor" || key === "prototype") return undefined;
  const found = Reflect.get(value, key);
  if (FUNCTION_PROTOTYPE_CALLS.has(found)) return undefined;
  return found;
}

// Call with `Reflect.apply`, never `stub[m].apply(…)`: `.apply` on an RPC stub is a pipelined remote
// path that serializes the stub, and a facet stub then throws DataCloneError. Do not simplify.
export async function walkSteps(
  start: { value: unknown; receiver: unknown },
  steps: ItxExpression,
  rpcSessionsSteppedPast?: unknown[],
): Promise<{ value: unknown; receiver: unknown }> {
  let { value, receiver } = start;
  for (const [stepIndex, step] of steps.entries()) {
    if (!pipelined(value)) value = await value;
    const name = typeof step === "string" ? step : step[0];
    if (
      (value instanceof FacetHandle || (value instanceof InvokeHandle && value.takesTheRest)) &&
      name !== "invoke" &&
      name !== "applyRoot"
    )
      return { value: await value.invoke(steps.slice(stepIndex)), receiver: undefined };
    if (stepIndex > 0 && holdsRpcSession(value)) rpcSessionsSteppedPast?.push(value);
    if (value == null)
      throw new Error(
        `hit ${String(value)} at step ${stepIndex + 1} of ${print(steps)} (${JSON.stringify(step)})`,
      );
    if (typeof step === "string") {
      receiver = value;
      value = stepGet(value as object, step);
    } else {
      const [method, ...args] = step;
      if (method === "") {
        value = callOn(value, receiver, args);
        receiver = undefined;
        if (!pipelined(value)) value = await value;
        continue;
      }
      const fn = stepGet(value as object, method);
      if (typeof fn !== "function")
        throw codedError(
          "NOT_A_METHOD",
          `${JSON.stringify(method)} is not a method at step ${stepIndex + 1} of ${print(steps)}`,
        );
      receiver = undefined;
      value = Reflect.apply(fn, value, args);
      if (!pipelined(value)) value = await value;
    }
  }
  return { value: pipelined(value) ? value : await value, receiver };
}

export async function callOn(value: unknown, receiver: unknown, args: unknown[]): Promise<unknown> {
  if (typeof value === "function") return Reflect.apply(value, receiver, args);
  if (value instanceof InvokeHandle) return value.applyRoot(args);
  throw codedError("NOT_A_METHOD", `target is not callable but ${args.length} arg(s) were passed`);
}

// Only a kernel lookup can be reconstructed by repeating its expression.
// A user program can return an InvokeHandle with state of its own.
export class LookupHandle extends InvokeHandle {}

export class FacetHandle extends LookupHandle {}

export class RpcStubHandle extends LookupHandle {}

const ITX_HANDLE_REFERENCE_KEY = "$itxHandleExpression";
type ItxHandleReference = { [ITX_HANDLE_REFERENCE_KEY]: ItxExpression };

const isItxHandleReference = (value: unknown): value is ItxHandleReference =>
  Boolean(value) &&
  typeof value === "object" &&
  Array.isArray((value as Record<string, unknown>)[ITX_HANDLE_REFERENCE_KEY]);

// workerd gives every object an RPC call answered with, but a stub, a disposer for that call.
const isRpcResultWithDisposer = (value: unknown): value is Disposable =>
  typeof (value as Partial<Disposable> | null | undefined)?.[Symbol.dispose] === "function";

export function rpcSuccess(data: unknown) {
  // A disposer on ordinary data keeps the context open. A native stub's
  // disposer must run on that stub, never on the envelope workerd releases.
  if (!isRpcResultWithDisposer(data)) return { ok: true as const, data };
  let live = true;
  return {
    ok: true as const,
    data,
    // The receiver sees a native stub for local targets too. Only a forwarded
    // stub can outlive disposal of this envelope via an independent dup().
    forwardedStub: data instanceof NativeRpcStub,
    [Symbol.dispose]() {
      if (!live) return;
      live = false;
      data[Symbol.dispose]();
    },
  };
}

export function itxAnswerDetachedFromSession(
  result: unknown,
  call: ItxExpressionInput,
  args: unknown[] = [],
): unknown {
  const reference = (): ItxHandleReference => {
    const expression = normalizedItxExpression(call);
    const last = expression.at(-1);
    return {
      [ITX_HANDLE_REFERENCE_KEY]:
        args.length === 0
          ? expression
          : typeof last === "string" && expression.length > 1
            ? [...expression.slice(0, -1), [last, ...args]]
            : [...expression, ["", ...args]],
    };
  };
  // Only the kernel's expression handles describe a lookup. Replaying an ordinary
  // factory would create a different object and could repeat its side effects.
  if (holdsRpcSession(result)) return result;
  if (result instanceof LookupHandle || isItxHandleReference(result)) return reference();
  if (
    result instanceof RpcTarget ||
    result instanceof WorkerRpcTarget ||
    typeof result === "function"
  )
    return result;
  if (!isRpcResultWithDisposer(result)) return result;
  let copy: unknown;
  try {
    copy = structuredClone(result);
  } catch {
    return result; // a stream, a Response, data holding a stub: not data a copy can carry
  }
  releaseRpcSessions([result]);
  return copy;
}

export const itxHandleReferenceOf = (expression: ItxExpression): unknown => ({
  [ITX_HANDLE_REFERENCE_KEY]: expression,
});

export function materializeItxHandleReference(
  result: unknown,
  invoke: (expression: ItxExpression) => unknown,
): unknown {
  if (!isItxHandleReference(result)) return result;
  const expression = result[ITX_HANDLE_REFERENCE_KEY];
  return new LookupHandle((steps) =>
    invoke(
      typeof steps === "string" || steps[0] === "itx"
        ? normalizedItxExpression(steps as ItxExpressionInput)
        : [...expression, ...steps],
    ),
  );
}
