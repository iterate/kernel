import * as v from "valibot";
import {
  itxExpressionStepName,
  normalizedItxExpression,
  type ItxExpression,
} from "iterate/expression";
import { codedError, releaseRpcSessions, releasedAnswer } from "iterate/lib";
import type { StreamProcessorDurableObject } from "iterate/stream/target";
import type { StreamEvent } from "iterate/stream/processor";
import { failureKind, ONCE_NOW, retryPlatformFailures } from "iterate/platform-retry";
import type { Caller } from "./caller.ts";
import { DurableObjectNameCodec, type DurableObjectAddress } from "./context/paths.ts";
import { StaleTable } from "./context/rule-snapshots.ts";
import type { IterateContextNamespace } from "./iterate-context.ts";
import type { IterateContextDurableObject } from "./iterate-context-durable-object.ts";
import { settlementOfRun, type WaitForEventAt } from "./context/run.ts";
import type { ReachableContext } from "./stream/stream.ts";
import { unavailable } from "./unavailable.ts";

export function contextStub(
  namespace: Pick<IterateContextNamespace, "getByName">,
  address: DurableObjectAddress,
  area: string,
  { readsRunSettlements = true }: { readsRunSettlements?: boolean } = {},
) {
  return {
    fetch(request: Request): Promise<Response> {
      return namespace.getByName(address.name).fetch(request);
    },
    async invoke(
      itxExpression: ItxExpression,
      args: unknown[],
      caller: Caller,
      givenUp?: AbortSignal,
    ): Promise<unknown> {
      // Stamp a direct person call before the first dispatch. The receiver
      // cannot see time spent behind its own cold startup or input gate.
      const index = itxExpression[1] === "builtins" ? 2 : 1;
      const step = itxExpression[index];
      const method = Array.isArray(step) ? step[0] : step;
      const submittedAt = (caller.principal || caller.onBehalfOf || caller.person) &&
        itxExpression.length === index + 1 && (method === "append" || method === "appendOffsets")
        ? Date.now() : undefined;
      let answer: unknown;
      try {
        answer = await retryPlatformFailures(
          async () => {
            const call = namespace.getByName(address.name).invokeSafe(itxExpression, args, caller, submittedAt);
            const release = () => releaseRpcSessions([call]);
            givenUp?.addEventListener("abort", release, { once: true });
            try {
              // workerd's RPC types turn the answer's union into `never`.
              const result = (await call) as Awaited<
                ReturnType<IterateContextDurableObject["invokeSafe"]>
              >;
              if ("staleTable" in result) {
                const table = structuredClone(result.staleTable);
                release();
                return new StaleTable(table);
              }
              if (!result.ok) {
                const { code, message, data } = result.error;
                throw codedError(code, message, data);
              }
              // workerd puts the session's disposer on the wrapper. Plain data is copied and the
              // session let go; an answer that holds a stub gets the disposer, for its holder.
              const { data, [Symbol.dispose]: dispose } = result;
              return releasedWhenPlain(data, dispose && (() => dispose.call(result)));
            } catch (error) {
              release();
              throw error;
            } finally {
              givenUp?.removeEventListener("abort", release);
            }
          },
          {
            area,
            schedule: ONCE_NOW,
            idempotent: isIdempotentItxCall(itxExpression, args),
            kind: failureKind,
            describe: () => ({
              name: itxExpression.map(itxExpressionStepName).join("."),
              path: address.path,
            }),
            signal: givenUp,
          },
        );
      } catch (error) {
        throw unavailable(error);
      }
      if (answer instanceof StaleTable) throw answer;
      if (!readsRunSettlements) return answer;
      return settlementOfRun(answer, waitForEventOnContext(namespace)) ?? answer;
    },
  };
}

/** A JSON object as an answer holds one: Object's own prototype and string keys alone. Its call's
 *  disposer, which workerd puts on an answer under `Symbol.dispose`, is not a key of the data. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return (
    value instanceof Object &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).every((key) => typeof key === "string" || key === Symbol.dispose)
  );
}

const PLAIN_SCALAR_KINDS = new Set(["string", "number", "bigint", "boolean", "undefined"]);
type PlainScalar = string | number | bigint | boolean | null | undefined;
function isPlainScalar(value: unknown): value is PlainScalar {
  return value === null || PLAIN_SCALAR_KINDS.has(typeof value);
}

const NOT_PLAIN = Symbol("not plain");
function plainCopy(value: unknown): unknown {
  if (isPlainScalar(value)) return value;
  if (Array.isArray(value)) {
    const copy = value.map(plainCopy);
    return copy.includes(NOT_PLAIN) ? NOT_PLAIN : copy;
  }
  if (!isJsonObject(value)) return NOT_PLAIN;
  const copy = {};
  for (const [key, held] of Object.entries(value)) {
    const copied = plainCopy(held);
    if (copied === NOT_PLAIN) return NOT_PLAIN;
    // Defined, never assigned: an event's payload is anyone's JSON, and a key named `__proto__`
    // is data there. An assignment would set the copy's prototype in place of the key.
    Object.defineProperty(copy, key, {
      value: copied,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy;
}

function releasedWhenPlain<T>(held: T, dispose: (() => void) | undefined): T {
  if (!dispose) return held;
  const copy = plainCopy(held);
  if (copy !== NOT_PLAIN) {
    dispose();
    return copy as T;
  }
  if (held instanceof Object && !(Symbol.dispose in held))
    Object.defineProperty(held, Symbol.dispose, { value: dispose, configurable: true });
  return held;
}

export function reachableContext(
  namespace: Pick<IterateContextNamespace, "getByName">,
  address: DurableObjectAddress,
  area: string,
  options?: { readsRunSettlements?: boolean },
): ReachableContext {
  const hop = contextStub(namespace, address, area, options);
  const stub = () => namespace.getByName(address.name);
  return {
    fetch: hop.fetch,
    append: (...events) => releasedAnswer(stub().append(...events)),
    read: (...page) => releasedAnswer(stub().read(...page)),
    reserveSend: (key) => releasedAnswer(stub().reserveSend(key)),
    releaseSend: (key) => stub().releaseSend(key),
    sentBefore: (key) => stub().sentBefore(key),
    invoke: (call, args = [], caller = { principal: null }) =>
      hop.invoke(normalizedItxExpression(call), args, caller),
  };
}

export function waitForEventOnContext(
  namespace: Pick<IterateContextNamespace, "getByName">,
): WaitForEventAt {
  return async (path, filter, givenUp) => {
    const found = await contextStub(
      namespace,
      DurableObjectNameCodec.address(path),
      "itx-run",
    ).invoke(["itx", "builtins", ["waitForEvent", filter]], [], { principal: null }, givenUp);
    try {
      return structuredClone(found) as StreamEvent;
    } finally {
      releaseRpcSessions([found]);
    }
  };
}

const IDEMPOTENT_CALLS: ReadonlySet<string> = new Set([
  "whoami",
  "readEvents",
  "waitForEvent",
  "kv.get",
  "kv.list",
  "rewriteRules.list",
  "rewriteRules.forScripts",
  "subscriptions.list",
  "processors.list",
  "processors.enable",
  ...(
    [
      "snapshot",
      "liveSnapshot",
      "liveChangesSince",
      "waitUntilProcessed",
    ] satisfies (keyof StreamProcessorDurableObject)[]
  ).map((read) => `facets.get.${read}`),
  "repos.list",
  ...["tip", "readFile", "modules", "listFiles", "log", "branches", "origin"].map(
    (verb) => `repos.get.${verb}`,
  ),
  "sandboxes.list",
]);

const KeyedDurableEvent = v.object({
  idempotencyKey: v.pipe(v.string(), v.minLength(1)),
  ephemeral: v.optional(v.literal(false)),
});

function isIdempotentItxCall(itxExpression: ItxExpression, args: unknown[]): boolean {
  if (args.length > 0) return false;
  let steps = itxExpression.slice(itxExpression[1] === "builtins" ? 2 : 1);
  while (Array.isArray(steps[0]) && steps[0][0] === "cd") steps = steps.slice(1);
  const [call] = steps;
  if (steps.length === 1 && Array.isArray(call) && (call[0] === "append" || call[0] === "appendOffsets"))
    return (
      call.length > 1 &&
      call
        .slice(1)
        .every(
          (event) =>
            (event as { ephemeral?: unknown } | null)?.ephemeral !== true &&
            v.safeParse(KeyedDurableEvent, event).success,
        )
    );
  return IDEMPOTENT_CALLS.has(steps.map(itxExpressionStepName).join("."));
}
