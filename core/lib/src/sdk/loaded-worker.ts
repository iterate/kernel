// sdk/loaded-worker.ts — THE PLATFORM HOST FOR EVERY LOADED MODULE.
// `enteredThroughPlatform` (core/mind-worker/src/context/module-resolution.ts) generates
// `node_modules/.platform/entry.js`, which imports `hosts(code)` from here and exports:
//   - `default` (`Stateless`, a `WorkerEntrypoint`) for `itx.workers.get` and `itx.run`
//   - `Stateful` (a `DurableObject`) for `itx.facets.get`
//
// Capabilities NEVER travel in `env` (`env: {}`, `globalOutbound: null`):
//   - `Stateless` receives `{ itx, export, props }` in `this.ctx.props`.
//   - `Stateful` receives plain-JSON identity in `this.ctx.props` and `{ itx, root? }` via
//     `open(itx, root?)` (Cloudflare's edge refuses Fetchers inside DO facet `props`).
//
// Author modules export either:
//   - a pure `RpcTarget` class `new Export(capabilities)`
//   - a factory function `(capabilities) => target`
// (During K1's zero-downtime migration window, old `WorkerEntrypoint` / `DurableObject` classes
// and plain `{ fetch }` objects are also accepted and logged as `loaded.old-form`.)

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
// @ts-ignore -- workerd hands node:async_hooks under nodejs_als; SDK is typed without @types/node
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import { carryCauseOnFetch, causeMarkOf, causeOfRequest, currentCause, runCausedBy } from "../cause.ts";
import { codedError, errorCode, ITERATE_CAUSE_HEADER, loopLimitOf, reportIssue } from "../lib.ts";
import type { ScannedRange, StreamEvent, StreamEventInput } from "../stream/processor.ts";
import { walkUnderCause, type OnBehalfOf, type RpcSteps } from "./call-with-cause.ts";
import { codeFailedFact, scrubbedError, type CodeFailedWhere } from "./code-failed.ts";
import { itxScope } from "./itx-scope.ts";
import { callMcpTarget } from "./mcp.ts";
import type {
  ItxEntrypointService,
  StatefulCapabilities,
  StatelessCapabilities,
} from "./index.ts";

export type StatelessHostProps = {
  itx: ItxEntrypointService;
  export?: string;
  props?: unknown;
};

export type StatefulHostProps = {
  iterateContextName: string;
  name: string;
  path: string;
  export: string;
  codeId?: string;
  fedByPushes?: true;
  shared?: true;
};

const AsyncLocalStorage = NodeAsyncLocalStorage as new <T>() => {
  run<R>(store: T, code: () => R): R;
  getStore(): T | undefined;
};

// THE CALL IN PROGRESS: whose egress an ambient `fetch()` routes through (since `globalOutbound` is
// `null`). Outside a call, ambient `fetch()` throws — use the `fetch` capability or `itx.fetch`.
const callInProgress = new AsyncLocalStorage<{ itx: ItxEntrypointService }>();

let fetchPatched = false;
function installAmbientFetchPatch(): void {
  if (fetchPatched) return;
  fetchPatched = true;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = callInProgress.getStore();
    if (!call)
      throw new Error(
        "fetch() outside a call: use the `fetch` capability, or `itx.fetch` of a scope",
      );
    return fetchWithCause(call.itx, input, init);
  };
}

async function fetchWithCause(
  itx: ItxEntrypointService,
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const mark = causeMarkOf(currentCause());
  if (mark) request.headers.set(ITERATE_CAUSE_HEADER, mark);
  const answer = await itx.fetch(request);
  const refused = await loopLimitOf(answer);
  if (refused) throw refused;
  return answer;
}

// Call `carryCauseOnFetch()` first so `cause.ts` sets `loaded = true` (newest-cause tracking),
// then replace `globalThis.fetch` with our per-call `AsyncLocalStorage` egress patch.
carryCauseOnFetch();
installAmbientFetchPatch();

// K1 compatibility: old-form `WorkerEntrypoint` subclasses (and raw tests) still call `this.getItx()`
// and `this.callWithCause(...)` on the prototype. Deleted in K2.
Object.defineProperties(WorkerEntrypoint.prototype, {
  callWithCause: {
    value(this: WorkerEntrypoint, cause: unknown, steps: RpcSteps, callerPath?: string) {
      return walkUnderCause(this, cause, steps, callerPath);
    },
    writable: true,
    configurable: true,
  },
  getItx: {
    value(this: { env: { ITX: ItxEntrypointService } }) {
      return itxScope(this.env.ITX);
    },
    writable: true,
    configurable: true,
  },
});

const loggedOldForm = new Set<string>();
function noteOldForm(kind: string, moduleName: string | undefined, exportName: string): void {
  const key = `${kind}:${moduleName ?? ""}:${exportName}`;
  if (loggedOldForm.has(key)) return;
  loggedOldForm.add(key);
  console.info({ event: "loaded.old-form", kind, module: moduleName, export: exportName });
}

function ctxWithProps(ctx: ExecutionContext, props: unknown): ExecutionContext {
  const hold = ctx.waitUntil.bind(ctx);
  return Object.create(ctx, {
    props: { value: props, enumerable: true, configurable: true },
    waitUntil: { value: (p: Promise<unknown>) => hold(p), writable: true, configurable: true },
    passThroughOnException: {
      value: () => ctx.passThroughOnException(),
      writable: true,
      configurable: true,
    },
  });
}

function recordCodeFailed(
  itx: ItxEntrypointService,
  hold: (p: Promise<unknown>) => void,
  where: CodeFailedWhere,
  caught: unknown,
  request?: Request,
): void {
  try {
    const fact = codeFailedFact(where, caught, request);
    if (!fact) return;
    hold(
      (async () => {
        try {
          using scope = itxScope(itx);
          await scope.append(fact);
        } catch (error) {
          if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") reportIssue("config.code-failed", error);
        }
      })(),
    );
  } catch (error) {
    reportIssue("config.code-failed", error);
  }
}

const STATELESS_PLATFORM_METHODS = new Set([
  "fetch",
  "deliverEvent",
  "processEvent",
  "processMindEvent",
  "callWithCause",
  "mcpCall",
]);

/** Platform-internal hooks that live on a facet's target or host shell and must never be reached
 *  directly by a caller's `callWithCause` walk. Note: `"open"` is intentionally NOT here because
 *  `Stateful.open` lives on the host shell, not the target, and user facets (e.g. canvas) may have
 *  their own `open(...)` method. */
const FACET_INTERNAL_METHODS = new Set([
  "callWithCause",
  "openAndCall",
  "callAsPerson",
  "openAndCallAsPerson",
  "processEventBatch",
  "catchUpFromLog",
  "revive",
  "forPerson",
  "getItx",
]);

export function hosts(code: Record<string, unknown>, moduleName?: string) {
  class Stateless extends WorkerEntrypoint<Record<string, never>, StatelessHostProps> {
    #resolveExport(): { exported: unknown; exportName: string } {
      const exportName = this.ctx.props.export || "default";
      const exported = code[exportName];
      if (exported === undefined)
        throw new Error(`this module exports no ${JSON.stringify(exportName)}`);
      return { exported, exportName };
    }

    #makeTarget(): { target: Record<string, unknown>; isOldEntrypoint: boolean } {
      const { itx, props } = this.ctx.props;
      const { exported, exportName } = this.#resolveExport();
      const hold = this.ctx.waitUntil.bind(this.ctx);
      const waitUntil = (promise: Promise<unknown>) =>
        hold(
          promise.catch((error: unknown) => {
            reportIssue("config.wait-until", scrubbedError(error));
            recordCodeFailed(itx, hold, "waitUntil", error);
          }),
        );

      // Plain `{ fetch(request, env, ctx) }` object (K1 adapter).
      if (
        typeof exported === "object" &&
        exported !== null &&
        typeof (exported as { fetch?: unknown }).fetch === "function"
      ) {
        noteOldForm("plain-fetch-object", moduleName, exportName);
        const obj = exported as { fetch(req: Request, env: unknown, ctx: ExecutionContext): Promise<Response> };
        return {
          target: {
            fetch: (request: Request) => obj.fetch(request, { ITX: itx }, ctxWithProps(this.ctx, props)),
          },
          isOldEntrypoint: false,
        };
      }

      if (typeof exported !== "function")
        throw new Error(`this module's export ${JSON.stringify(exportName)} is not a class or function`);

      // Old-form `WorkerEntrypoint` subclass (K1 adapter).
      if (exported.prototype instanceof WorkerEntrypoint) {
        noteOldForm("worker-entrypoint", moduleName, exportName);
        const Ctor = exported as new (ctx: ExecutionContext, env: { ITX: ItxEntrypointService }) => Record<string, unknown>;
        return {
          target: new Ctor(ctxWithProps(this.ctx, props), { ITX: itx }),
          isOldEntrypoint: true,
        };
      }

      const capabilities: StatelessCapabilities = {
        getItx: () => itxScope(itx),
        fetch: (input, init) => fetchWithCause(itx, input, init),
        props,
        waitUntil,
      };

      // Pure `RpcTarget` class or factory function `(capabilities) => target`.
      if (exported.prototype instanceof RpcTarget) {
        const Ctor = exported as new (caps: StatelessCapabilities) => Record<string, unknown>;
        return { target: new Ctor(capabilities), isOldEntrypoint: false };
      }
      const factory = exported as (caps: StatelessCapabilities) => Record<string, unknown>;
      return { target: factory(capabilities) ?? {}, isOldEntrypoint: false };
    }

    override async fetch(request: Request): Promise<Response> {
      const { itx } = this.ctx.props;
      const hold = this.ctx.waitUntil.bind(this.ctx);
      return await callInProgress.run({ itx }, async () => {
        const { target, isOldEntrypoint } = this.#makeTarget();
        const serve = target.fetch;
        if (typeof serve !== "function")
          return new Response("This mind's config has no fetch method, so it serves no page.\n", {
            status: 501,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        if (isOldEntrypoint) {
          // Old IterateConfigEntrypoint wraps its own fetch with cause + code-failed.
          return await (serve as (req: Request) => Promise<Response>).call(target, request);
        }
        return await runCausedBy(
          causeOfRequest(request),
          async () => {
            try {
              return await (serve as (req: Request) => Promise<Response>).call(target, request);
            } catch (error) {
              recordCodeFailed(itx, hold, "fetch", error, request);
              throw error;
            }
          },
          "clear",
        );
      });
    }

    callWithCause(cause: unknown, steps: RpcSteps, callerPath?: string): Promise<unknown> {
      const { itx } = this.ctx.props;
      return callInProgress.run({ itx }, () => {
        const { target, isOldEntrypoint } = this.#makeTarget();
        const first = steps[0];
        // Platform-owned `deliverEvent` and `mcpCall` dispatch on new-form targets, wrapped in
        // `walkUnderCause` so `callerPath()` and `currentCause()` work inside them.
        if (!isOldEntrypoint && steps.length === 1 && Array.isArray(first)) {
          if (first[0] === "deliverEvent") {
            const event = first[1] as StreamEvent;
            return walkUnderCause(
              {
                async deliver() {
                  using scope = itxScope(itx);
                  const signer = event.source.signer?.principal;
                  if (signer?.kind === "mind") {
                    if (typeof target.processMindEvent === "function")
                      await (target.processMindEvent as (arg: unknown) => Promise<void>)({
                        event,
                        mind: signer.actor,
                        hostname: signer.hostname,
                        itx: scope,
                      });
                  } else if (typeof target.processEvent === "function") {
                    await (target.processEvent as (arg: unknown) => Promise<void>)({
                      event,
                      itx: scope,
                    });
                  }
                },
              },
              cause,
              [["deliver"]],
              callerPath,
            );
          }
          if (first[0] === "mcpCall") {
            const [, targetMethod, targetArgs, method, args] = first as [
              string,
              string,
              unknown[],
              string,
              unknown[],
            ];
            if (STATELESS_PLATFORM_METHODS.has(targetMethod))
              throw new Error(
                `${targetMethod} is the platform's method, and answers no MCP server`,
              );
            return walkUnderCause(
              {
                mcp() {
                  return callMcpTarget(
                    target,
                    RpcTarget.prototype,
                    targetMethod,
                    targetArgs,
                    method,
                    args,
                  );
                },
              },
              cause,
              [["mcp"]],
              callerPath,
            );
          }
        }
        return walkUnderCause(target, cause, steps, callerPath);
      });
    }
  }

  class Stateful extends DurableObject<Record<string, never>, StatefulHostProps> {
    #itx?: ItxEntrypointService;
    #root?: ItxEntrypointService;
    #made?: Record<string, unknown>;
    #isOldDurableObject = false;
    #initGates: Promise<unknown>[] = [];

    #resolveExport(): { exported: unknown; exportName: string } {
      const exportName = this.ctx.props.export;
      const exported = code[exportName];
      if (typeof exported !== "function")
        throw new Error(`this module exports no class or function ${JSON.stringify(exportName)}`);
      return { exported, exportName };
    }

    open(itx: ItxEntrypointService, root?: ItxEntrypointService): void {
      this.#itx = itx;
      this.#root = root;
      // Construct the author's target here inside `open()` so any `blockConcurrencyWhile(...)`
      // gate started by the constructor holds the very next RPC call (just as when workerd
      // constructed the class directly).
      callInProgress.run({ itx }, () => this.#target());
    }

    async openAndCall(
      itx: ItxEntrypointService,
      root: ItxEntrypointService | undefined,
      cause: unknown,
      steps: RpcSteps,
      onBehalfOf?: OnBehalfOf,
    ): Promise<unknown> {
      if (!this.#itx) this.open(itx, root);
      if (this.#initGates.length > 0) {
        const gates = this.#initGates.splice(0);
        await Promise.all(gates);
      }
      return await this.callWithCause(cause, steps, onBehalfOf);
    }

    async openAndCallAsPerson(
      itx: ItxEntrypointService,
      root: ItxEntrypointService | undefined,
      cause: unknown,
      onBehalfOf: OnBehalfOf,
      steps: RpcSteps,
    ): Promise<unknown> {
      if (!this.#itx) this.open(itx, root);
      if (this.#initGates.length > 0) {
        const gates = this.#initGates.splice(0);
        await Promise.all(gates);
      }
      return await this.callAsPerson(cause, onBehalfOf, steps);
    }

    #requireOpen(): ItxEntrypointService {
      if (!this.#itx)
        throw new Error("FACET_NOT_OPENED: facet has not been opened with capabilities");
      return this.#itx;
    }

    #target(): Record<string, unknown> {
      const itx = this.#requireOpen();
      if (this.#made) return this.#made;
      const { exported, exportName } = this.#resolveExport();
      const fn = exported as {
        prototype?: unknown;
        publicMethods?: readonly string[];
        personMethods?: readonly string[];
      };

      // Old-form `DurableObject` subclass (K1 adapter).
      if (fn.prototype instanceof DurableObject) {
        noteOldForm("durable-object", moduleName, exportName);
        this.#isOldDurableObject = true;
        const Ctor = exported as new (
          ctx: DurableObjectState,
          env: { ITX: ItxEntrypointService },
        ) => Record<string, unknown>;
        this.#made = new Ctor(this.ctx, { ITX: this.#root ?? itx });
        return this.#made;
      }

      const { iterateContextName, name, path, fedByPushes, codeId } = this.ctx.props;
      const capabilities: StatefulCapabilities = {
        getItx: () => itxScope(this.#requireOpen()),
        ...(this.#root && { getRootItx: () => itxScope(this.#root!) }),
        fetch: (input, init) => fetchWithCause(this.#requireOpen(), input, init),
        iterateContextName,
        name,
        path,
        storage: this.ctx.storage,
        sql: this.ctx.storage.sql,
        kv: this.ctx.storage.kv,
        blockConcurrencyWhile: (callback) => {
          const gate = this.ctx.blockConcurrencyWhile(callback);
          this.#initGates.push(gate);
          return gate;
        },
        ...(fedByPushes && { fedByPushes }),
        ...(codeId !== undefined && { codeId }),
      };

      if (fn.prototype instanceof RpcTarget) {
        const Ctor = exported as new (caps: StatefulCapabilities) => Record<string, unknown>;
        this.#made = new Ctor(capabilities);
      } else {
        const factory = exported as (caps: StatefulCapabilities) => Record<string, unknown>;
        this.#made = factory(capabilities) ?? {};
      }
      return this.#made;
    }

    override async fetch(request: Request): Promise<Response> {
      const itx = this.#requireOpen();
      return await callInProgress.run({ itx }, async () => {
        const target = this.#target();
        const serve = target.fetch;
        if (typeof serve !== "function")
          throw new Error(`facet ${JSON.stringify(this.ctx.props.name)} has no fetch method`);
        if (this.#isOldDurableObject) {
          return await (serve as (req: Request) => Promise<Response>).call(target, request);
        }
        return await runCausedBy(
          causeOfRequest(request),
          () => (serve as (req: Request) => Promise<Response>).call(target, request),
          "clear",
        );
      });
    }

    callWithCause(cause: unknown, steps: RpcSteps, onBehalfOf?: OnBehalfOf): Promise<unknown> {
      const itx = this.#requireOpen();
      const first = steps[0];
      const firstName = typeof first === "string" ? first : Array.isArray(first) ? first[0] : "";
      if (FACET_INTERNAL_METHODS.has(firstName)) {
        return Promise.reject(
          codedError(
            "FORBIDDEN",
            `facet ${JSON.stringify(this.ctx.props.name)}: ${JSON.stringify(firstName)} is a platform-internal hook`,
          ),
        );
      }
      return callInProgress.run({ itx }, () => {
        const target = this.#target();
        return walkUnderCause(target, cause, steps, undefined, onBehalfOf);
      });
    }

    async callAsPerson(
      cause: unknown,
      onBehalfOf: OnBehalfOf,
      steps: RpcSteps,
    ): Promise<unknown> {
      const itx = this.#requireOpen();
      const [step] = steps;
      const method = Array.isArray(step) ? step[0] : "";
      if (steps.length !== 1 || !Array.isArray(step) || !method || method === "fetch") {
        throw codedError(
          "FORBIDDEN",
          `facet ${JSON.stringify(this.ctx.props.name)}: a person's view may invoke one method call alone (never fetch)`,
        );
      }
      return await callInProgress.run({ itx }, async () => {
        const target = this.#target();
        const forPerson = target.forPerson;
        if (typeof forPerson !== "function") {
          throw codedError(
            "FORBIDDEN",
            `facet ${JSON.stringify(this.ctx.props.name)}: does not offer a person view (no forPerson method)`,
          );
        }
        const view = await runCausedBy(cause, () =>
          (forPerson as (asked: OnBehalfOf) => unknown).call(target, onBehalfOf),
        );
        if (
          !view ||
          typeof view !== "object" ||
          view === target ||
          view instanceof (RpcStub as unknown as new () => object)
        ) {
          throw codedError(
            "FORBIDDEN",
            `facet ${JSON.stringify(this.ctx.props.name)}: forPerson() must return a scoped capability object, never the facet itself or a stub`,
          );
        }
        try {
          return await walkUnderCause(view, cause, steps, undefined, onBehalfOf);
        } catch (error) {
          if (errorCode(error) === "NOT_A_METHOD") {
            throw codedError(
              "FORBIDDEN",
              `facet ${JSON.stringify(this.ctx.props.name)}: ${JSON.stringify(method)} is not offered to a person`,
            );
          }
          throw error;
        }
      });
    }

    processEventBatch(
      events: StreamEvent[],
      range: ScannedRange,
      directAppend?: (event: StreamEventInput) => Promise<unknown>,
    ): Promise<void> {
      const itx = this.#requireOpen();
      return callInProgress.run({ itx }, () => {
        const target = this.#target();
        return (
          target.processEventBatch as (
            e: StreamEvent[],
            r: ScannedRange,
            d?: (event: StreamEventInput) => Promise<unknown>,
          ) => Promise<void>
        ).call(target, events, range, directAppend);
      });
    }

    catchUpFromLog(): Promise<void> {
      const itx = this.#requireOpen();
      return callInProgress.run({ itx }, () => {
        const target = this.#target();
        return (target.catchUpFromLog as () => Promise<void>).call(target);
      });
    }

    revive(): Promise<void> {
      const itx = this.#requireOpen();
      return callInProgress.run({ itx }, () => {
        const target = this.#target();
        return (target.revive as () => Promise<void>).call(target);
      });
    }
  }

  return { Stateless, Stateful };
}
