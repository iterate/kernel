import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { RpcStub as CapnwebRpcStub } from "capnweb";
// @ts-ignore -- workerd hands node:async_hooks under nodejs_als; SDK is typed without @types/node
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import { carryCauseOnFetch, causeMarkOf, causeOfRequest, currentCause, runCausedBy } from "../cause.ts";
import { ITERATE_FACET_SOCKET_EDGE_HEADER } from "../mind-ingress.ts";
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
  isHandleSentinel,
  walkUnderCause,
  type OnBehalfOf,
  type PersonAsked,
  type RpcSteps,
} from "./call-with-cause.ts";
import { codeFailedFact, scrubbedError, type CodeFailedWhere } from "./code-failed.ts";
import { isItxScope, itxScope } from "./itx-scope.ts";
import type {
  ItxEntrypointService,
  MemberRunOptions,
  StatefulCapabilities,
  StatelessCapabilities,
} from "./index.ts";

export type StatelessHostProps = {
  itx: ItxEntrypointService;
  export?: string;
  props?: unknown;
  commits?: Record<string, string>;
  member?: ItxEntrypointService & {
    memberRun?(options: MemberRunOptions, cause?: unknown): Promise<unknown>;
  };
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

carryCauseOnFetch();
installAmbientFetchPatch();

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
    onBehalfOf: OnBehalfOf | PersonAsked,
    steps: RpcSteps,
  ): Promise<unknown>;
  fetch(request: Request): Promise<Response>;
  callWithCause(
    cause: unknown,
    steps: RpcSteps,
    onBehalfOf?: OnBehalfOf,
    callerPath?: string,
  ): Promise<unknown>;
  callAsPerson(
    cause: unknown,
    onBehalfOf: OnBehalfOf | PersonAsked,
    steps: RpcSteps,
  ): Promise<unknown>;
  catchUpFromLog(): Promise<void>;
  revive(): Promise<void>;
};

function instantiateTarget<Caps>(exported: unknown, capabilities: Caps): Record<string, unknown> {
  const fn = exported as { prototype?: unknown };
  if (fn.prototype instanceof RpcTarget) {
    const Ctor = exported as new (caps: Caps) => Record<string, unknown>;
    return new Ctor(capabilities);
  }
  const factory = exported as (caps: Caps) => Record<string, unknown>;
  return factory(capabilities) ?? {};
}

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
      const { itx, props, commits, member } = this.ctx.props;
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

      const capabilities: StatelessCapabilities = {
        getItx: () => itxScope(itx),
        getMemberItx: () => (member ? itxScope(member) : null),
        memberRun: (options) =>
          member?.memberRun
            ? member.memberRun(options, currentCause())
            : Promise.reject(
                codedError("FORBIDDEN", "memberRun: this request has no verified member"),
              ),
        fetch: (input, init) => fetchWithCause(itx, input, init),
        props,
        commits: commits ?? {},
        waitUntil,
        onBehalfOf: () => currentOnBehalfOf(),
      };

      return instantiateTarget(exported, capabilities);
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

    // Return thrown errors as data across stateless JSRPC hops so workerd does not log hung code.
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
      const onBehalfOf = asker;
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
      onBehalfOf: OnBehalfOf | PersonAsked,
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

    #target(requireOpen = true): Record<string, unknown> {
      if (requireOpen) this.#requireOpen();
      if (this.#made) return this.#made;
      const { exported } = this.#resolveExport();

      const { iterateContextName, name, path, fedByPushes, codeId, shared } = this.ctx.props;
      const capabilities: StatefulCapabilities = {
        getItx: () => itxScope(this.#requireOpen()),
        ...((shared || this.#root) && {
          getRootItx: () => {
            if (!this.#root)
              throw new Error("FACET_NOT_OPENED: facet has not been opened with root capabilities");
            return itxScope(this.#root);
          },
        }),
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
          const remove = () => {
            const idx = this.#initGates.indexOf(gate);
            if (idx >= 0) this.#initGates.splice(idx, 1);
          };
          gate.then(remove, remove);
          return gate;
        },
        acceptWebSocket: (ws, tags) => this.ctx.acceptWebSocket(ws, tags),
        getWebSockets: (tag) => this.ctx.getWebSockets(tag),
        getTags: (ws) => this.ctx.getTags(ws),
        setWebSocketAutoResponse: (pair) => this.ctx.setWebSocketAutoResponse(pair),
        ...(fedByPushes && { fedByPushes }),
        ...(codeId !== undefined && { codeId }),
      };

      return (this.#made = instantiateTarget(exported, capabilities));
    }

    #runSocketHook(name: "webSocketMessage" | "webSocketClose" | "webSocketError", args: unknown[]): void {
      const invoke = () => {
        const target = this.#target(false);
        const fn = target[name];
        if (typeof fn === "function") return (fn as (...a: unknown[]) => unknown).apply(target, args);
      };
      const result = this.#itx ? callInProgress.run({ itx: this.#itx }, invoke) : invoke();
      if (result instanceof Promise) this.ctx.waitUntil(result);
    }

    override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
      this.#runSocketHook("webSocketMessage", [ws, message]);
    }

    override webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): void {
      this.#runSocketHook("webSocketClose", [ws, code, reason, wasClean]);
    }

    override webSocketError(ws: WebSocket, error: unknown): void {
      this.#runSocketHook("webSocketError", [ws, error]);
    }

    override async fetch(request: Request): Promise<Response> {
      const itx = this.#requireOpen();
      return await callInProgress.run({ itx }, async () => {
        const target = this.#target();
        if (
          request.headers.get(ITERATE_FACET_SOCKET_EDGE_HEADER) === "1" &&
          (target.constructor as { acceptsEdgeSockets?: boolean })?.acceptsEdgeSockets !== true &&
          (target as { acceptsEdgeSockets?: boolean }).acceptsEdgeSockets !== true
        ) {
          return new Response(
            `facet ${JSON.stringify(this.ctx.props.name)} does not opt in to edge WebSockets (set static acceptsEdgeSockets = true)\n`,
            { status: 403 },
          );
        }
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
      return callInProgress.run({ itx }, () => {
        const target = this.#target();
        return walkUnderCause(target, cause, steps, callerPath, onBehalfOf);
      });
    }

    async callAsPerson(
      cause: unknown,
      onBehalfOf: OnBehalfOf | PersonAsked,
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
          (forPerson as (asked: OnBehalfOf | PersonAsked) => unknown).call(target, onBehalfOf),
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
        const walkAsker = onBehalfOf.principal ? (onBehalfOf as OnBehalfOf) : undefined;
        const answer = await walkUnderCause(view, cause, steps, undefined, walkAsker);
        // Verified member callers (origin-bound via `persons.via` in PersonRoot) and ticketed
        // guests may receive narrowed RpcTarget capabilities (e.g. a live subscription handle),
        // but never the facet itself, `itx`, `getItx()`, or an RPC stub.
        const allowStubs =
          ("member" in onBehalfOf && onBehalfOf.member === true) ||
          ("ticket" in onBehalfOf && Boolean(onBehalfOf.ticket));
        if (allowStubs) {
          if (
            answer === target ||
            answer === itx ||
            (this.#root && answer === this.#root) ||
            isItxScope(answer) ||
            isHandleSentinel(answer) ||
            answer instanceof (RpcStub as unknown as new () => object) ||
            answer instanceof (CapnwebRpcStub as unknown as new () => object)
          ) {
            (answer as { [Symbol.dispose]?: () => void } | null)?.[Symbol.dispose]?.();
            throw codedError(
              "FORBIDDEN",
              `facet ${JSON.stringify(this.ctx.props.name)}: ${method} may not return the facet itself, itx, or an RPC stub`,
            );
          }
          return answer;
        }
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
