// sdk/loaded-worker.ts — THE PLATFORM HOST FOR EVERY LOADED MODULE.
// `enteredThroughPlatform` (core/lib/src/publication-check/module-resolution.ts) generates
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
// Anything else is refused by name: a `WorkerEntrypoint` or `DurableObject` subclass (the forms
// before capabilities, which read `env` and `ctx`) and a plain `{ fetch }` object.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
// @ts-ignore -- workerd hands node:async_hooks under nodejs_als; SDK is typed without @types/node
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import { carryCauseOnFetch, causeMarkOf, causeOfRequest, currentCause, runCausedBy } from "../cause.ts";
import {
  codedError,
  errorCode,
  ITERATE_CAUSE_HEADER,
  loopLimitOf,
  PERSON_METHOD_MAX_CHARS,
  reportIssue,
  thrownAsAnswer,
} from "../lib.ts";
import type { ScannedRange, StreamEvent, StreamEventInput } from "../stream/processor.ts";
import {
  currentOnBehalfOf,
  hasRpcReachableMethod,
  walkUnderCause,
  type OnBehalfOf,
  type RpcSteps,
} from "./call-with-cause.ts";
import { codeFailedFact, scrubbedError, type CodeFailedWhere } from "./code-failed.ts";
import { itxScope } from "./itx-scope.ts";
import { callMcpTarget } from "./mcp.ts";
import type {
  ItxEntrypointService,
  ShareOpened,
  StatefulCapabilities,
  StatelessCapabilities,
} from "./index.ts";

export type StatelessHostProps = {
  itx: ItxEntrypointService;
  export?: string;
  props?: unknown;
  commits?: Record<string, string>;
  // A share's session: who every call of this instance is for, when the call names nobody.
  onBehalfOf?: OnBehalfOf;
  // The member whose request this `fetch` serves: their own reach (`getMemberItx`).
  member?: ItxEntrypointService;
  // The person whose request this `fetch` serves: their view of one context (`getPersonItx`).
  person?: { personView(path: string, options?: unknown): Promise<unknown> };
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

/** The refusal of an export in a form from before capabilities, or undefined for one that loads. */
function refusalOf(exported: unknown, exportName: string): Error | undefined {
  const asFunction = "export default () => ({ fetch(request) { … } })";
  const asClass = "export default class extends RpcTarget { constructor(caps) { super(); … } }";
  const refuse = (what: string, write: string) =>
    codedError(
      "INVALID_INPUT",
      `this module's export ${JSON.stringify(exportName)} ${what}: a loaded export is an RpcTarget class that is made with its capabilities, or a function of them (iterate/sdk). Write: ${write}`,
    );
  if (typeof exported !== "function")
    return typeof exported === "object" && exported !== null
      ? refuse("is a plain object", asFunction)
      : refuse("is not a class or function", `${asFunction}, or ${asClass}`);
  if (exported.prototype instanceof WorkerEntrypoint)
    return refuse("extends WorkerEntrypoint", asClass);
  if (exported.prototype instanceof DurableObject) return refuse("extends DurableObject", asClass);
  // made with `new` alone, so a call of it as a factory would throw "cannot be invoked without 'new'"
  if (!(exported.prototype instanceof RpcTarget) && /^class\b/.test(Function.prototype.toString.call(exported)))
    return refuse("is a class that extends no RpcTarget", asClass);
  return undefined;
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
  "openShare",
]);

/** A PERSON METHOD'S ANSWER, AS ANY CALLER OF IT GETS IT: the copy of the JSON that it is,
 *  within `PERSON_METHOD_MAX_CHARS`. Whoever reaches a person method (a person's view, a share's
 *  thing through its session's handle) gets no stub, no function and no instance of a class: each
 *  would be a reach into the facet that its class did not list. */
export function personAnswerOf(answer: unknown, call: string): unknown {
  if (answer === undefined) return undefined;
  let json = "";
  try {
    json =
      JSON.stringify(answer, (_key, item: unknown) => {
        if (!isJsonNode(item)) throw new TypeError("not JSON");
        return item;
      }) ?? "";
  } catch {
    json = "";
  }
  if (json && json.length <= PERSON_METHOD_MAX_CHARS) return JSON.parse(json);
  (answer as { [Symbol.dispose]?: () => void } | null)?.[Symbol.dispose]?.();
  throw codedError(
    "FORBIDDEN",
    json
      ? `${call}: its answer is ${json.length} characters of JSON, over the ${PERSON_METHOD_MAX_CHARS} that a person method may answer`
      : `${call}: a person method answers JSON alone, never a stub, a function or an instance of a class`,
  );
}

function isJsonNode(value: unknown): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
    case "undefined":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (!value || Array.isArray(value)) return true;
      const prototype: unknown = Object.getPrototypeOf(value);
      return prototype === Object.prototype || prototype === null;
    }
    default:
      return false;
  }
}

/** What `hosts(code)` answers, written out: the two classes have private members, and a class
 *  with them cannot be an inferred type in the package's declarations (TS4094 fails the build of
 *  `dist`, which `tsc` without `--declaration` does not see). */
export type StatelessHost = WorkerEntrypoint<Record<string, never>, StatelessHostProps> & {
  fetch(request: Request): Promise<Response>;
  callWithCause(
    cause: unknown,
    steps: RpcSteps,
    callerPath?: string,
    onBehalfOf?: OnBehalfOf,
  ): Promise<unknown>;
};
export type StatefulHost = DurableObject<Record<string, never>, StatefulHostProps> & {
  open(itx: ItxEntrypointService, root?: ItxEntrypointService): void;
  openAndCall(
    itx: ItxEntrypointService,
    root: ItxEntrypointService | undefined,
    cause: unknown,
    steps: RpcSteps,
    onBehalfOf?: OnBehalfOf,
    callerPath?: string,
  ): Promise<unknown>;
  openAndCallAsPerson(
    itx: ItxEntrypointService,
    root: ItxEntrypointService | undefined,
    cause: unknown,
    onBehalfOf: OnBehalfOf,
    steps: RpcSteps,
  ): Promise<unknown>;
  fetch(request: Request): Promise<Response>;
  callWithCause(
    cause: unknown,
    steps: RpcSteps,
    onBehalfOf?: OnBehalfOf,
    callerPath?: string,
  ): Promise<unknown>;
  callAsPerson(cause: unknown, onBehalfOf: OnBehalfOf, steps: RpcSteps): Promise<unknown>;
  catchUpFromLog(): Promise<void>;
  revive(): Promise<void>;
};

export function hosts(code: Record<string, unknown>): {
  Stateless: new (
    ...args: ConstructorParameters<
      typeof WorkerEntrypoint<Record<string, never>, StatelessHostProps>
    >
  ) => StatelessHost;
  Stateful: new (
    ...args: ConstructorParameters<typeof DurableObject<Record<string, never>, StatefulHostProps>>
  ) => StatefulHost;
} {
  class Stateless extends WorkerEntrypoint<Record<string, never>, StatelessHostProps> {
    #resolveExport(): { exported: unknown; exportName: string } {
      const exportName = this.ctx.props.export || "default";
      const exported = code[exportName];
      if (exported === undefined)
        throw new Error(`this module exports no ${JSON.stringify(exportName)}`);
      return { exported, exportName };
    }

    #makeTarget(): Record<string, unknown> {
      const { itx, props, commits, onBehalfOf, member, person } = this.ctx.props;
      const { exported, exportName } = this.#resolveExport();
      const hold = this.ctx.waitUntil.bind(this.ctx);
      const waitUntil = (promise: Promise<unknown>) =>
        hold(
          promise.catch((error: unknown) => {
            reportIssue("config.wait-until", scrubbedError(error));
            recordCodeFailed(itx, hold, "waitUntil", error);
          }),
        );

      const refusal = refusalOf(exported, exportName);
      if (refusal) throw refusal;
      // the cast: `refusalOf` let it through, so it is a function
      const made = exported as { prototype?: unknown };

      const capabilities: StatelessCapabilities = {
        getItx: () => itxScope(itx),
        getMemberItx: () => (member ? itxScope(member) : null),
        // the cast: the view is the platform's stub, of whatever shape the caller names
        getPersonItx: (path, options) =>
          (person ? person.personView(path, options) : Promise.resolve(null)) as never,
        fetch: (input, init) => fetchWithCause(itx, input, init),
        props,
        commits: commits ?? {},
        waitUntil,
        onBehalfOf: () => currentOnBehalfOf() ?? onBehalfOf,
      };

      // Pure `RpcTarget` class or factory function `(capabilities) => target`.
      if (made.prototype instanceof RpcTarget) {
        const Ctor = exported as new (caps: StatelessCapabilities) => Record<string, unknown>;
        return new Ctor(capabilities);
      }
      const factory = exported as (caps: StatelessCapabilities) => Record<string, unknown>;
      return factory(capabilities) ?? {};
    }

    override async fetch(request: Request): Promise<Response> {
      const { itx } = this.ctx.props;
      const hold = this.ctx.waitUntil.bind(this.ctx);
      return await callInProgress.run({ itx }, async () => {
        const target = this.#makeTarget();
        const serve = target.fetch;
        if (typeof serve !== "function")
          return new Response("This mind's config has no fetch method, so it serves no page.\n", {
            status: 501,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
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

    // Throws are answered as data (`thrownAsAnswer`), never rejected across the stateless JSRPC
    // hop, where Cloudflare's edge logs every rejection as "code had hung" (#238, #279).
    async callWithCause(
      cause: unknown,
      steps: RpcSteps,
      callerPath?: string,
      asker?: OnBehalfOf,
    ): Promise<unknown> {
      try {
        return await this.#runCallWithCause(cause, steps, callerPath, asker);
      } catch (error) {
        return thrownAsAnswer(error);
      }
    }

    #runCallWithCause(
      cause: unknown,
      steps: RpcSteps,
      callerPath?: string,
      asker?: OnBehalfOf,
    ): Promise<unknown> {
      const { itx } = this.ctx.props;
      const onBehalfOf = asker ?? this.ctx.props.onBehalfOf;
      return callInProgress.run({ itx }, () => {
        const target = this.#makeTarget();
        const first = steps[0];
        if (steps.length === 1 && Array.isArray(first)) {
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
              onBehalfOf,
            );
          }
          if (first[0] === "openShare") {
            const [, opened, { signed }] = first as [string, ShareOpened, { signed: boolean }];
            const { exported } = this.#resolveExport();
            if ((exported as { signedBy?: unknown }).signedBy === "member" && !signed)
              throw codedError(
                "FORBIDDEN",
                "this thing is shared only by a share/created that a member signed",
              );
            return walkUnderCause(target, cause, [["open", opened]], callerPath, onBehalfOf);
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
              onBehalfOf,
            );
          }
        }
        return walkUnderCause(target, cause, steps, callerPath, onBehalfOf);
      });
    }
  }

  class Stateful extends DurableObject<Record<string, never>, StatefulHostProps> {
    #itx?: ItxEntrypointService;
    #root?: ItxEntrypointService;
    #made?: Record<string, unknown>;
    #initGates: Promise<unknown>[] = [];

    #resolveExport(): { exported: unknown; exportName: string } {
      const exportName = this.ctx.props.export;
      const exported = code[exportName];
      if (exported === undefined)
        throw codedError(
          "INVALID_INPUT",
          `this module exports no class or function ${JSON.stringify(exportName)}`,
        );
      const refusal = refusalOf(exported, exportName);
      if (refusal) throw refusal;
      return { exported, exportName };
    }

    open(itx: ItxEntrypointService, root?: ItxEntrypointService): void {
      if (!itx)
        throw codedError("INVALID_INPUT", "open requires an ItxEntrypoint");
      this.#itx = itx;
      this.#root = root;
      // Construct the author's target here inside `open()` so any `blockConcurrencyWhile(...)`
      // gate started by the constructor holds the very next RPC call (just as when workerd
      // constructed the class directly).
      callInProgress.run({ itx }, () => this.#target());
    }

    async #awaitInitGates(): Promise<void> {
      while (this.#initGates.length > 0) {
        const snapshot = [...this.#initGates];
        await Promise.all(snapshot);
        for (const gate of snapshot) {
          const idx = this.#initGates.indexOf(gate);
          if (idx >= 0) this.#initGates.splice(idx, 1);
        }
      }
    }

    async openAndCall(
      itx: ItxEntrypointService,
      root: ItxEntrypointService | undefined,
      cause: unknown,
      steps: RpcSteps,
      onBehalfOf?: OnBehalfOf,
      callerPath?: string,
    ): Promise<unknown> {
      if (!this.#itx) this.open(itx, root);
      await this.#awaitInitGates();
      return await this.callWithCause(cause, steps, onBehalfOf, callerPath);
    }

    async openAndCallAsPerson(
      itx: ItxEntrypointService,
      root: ItxEntrypointService | undefined,
      cause: unknown,
      onBehalfOf: OnBehalfOf,
      steps: RpcSteps,
    ): Promise<unknown> {
      if (!this.#itx) this.open(itx, root);
      await this.#awaitInitGates();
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
      const { exported } = this.#resolveExport();
      const fn = exported as { prototype?: unknown };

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
          gate.then(
            () => {
              const idx = this.#initGates.indexOf(gate);
              if (idx >= 0) this.#initGates.splice(idx, 1);
            },
            () => {
              const idx = this.#initGates.indexOf(gate);
              if (idx >= 0) this.#initGates.splice(idx, 1);
            },
          );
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
        return await runCausedBy(
          causeOfRequest(request),
          () => (serve as (req: Request) => Promise<Response>).call(target, request),
          "clear",
        );
      });
    }

    callWithCause(
      cause: unknown,
      steps: RpcSteps,
      onBehalfOf?: OnBehalfOf,
      callerPath?: string,
    ): Promise<unknown> {
      const itx = this.#requireOpen();
      // No refusal of the platform's hooks (catchUpFromLog, revive) here: the context's own call of
      // them comes this way when it carries a cause, and this host cannot tell it from a caller's.
      // The context refuses a caller's (core/itx/src/context/facet-host.ts `#callOn`).
      return callInProgress.run({ itx }, () => {
        const target = this.#target();
        return walkUnderCause(target, cause, steps, callerPath, onBehalfOf);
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
        if (!hasRpcReachableMethod(view, method)) {
          throw codedError(
            "FORBIDDEN",
            `facet ${JSON.stringify(this.ctx.props.name)}: ${JSON.stringify(method)} is not offered to a person`,
          );
        }
        const answer = await walkUnderCause(view, cause, steps, undefined, onBehalfOf);
        return personAnswerOf(answer, `facet ${JSON.stringify(this.ctx.props.name)}: ${method}`);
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
