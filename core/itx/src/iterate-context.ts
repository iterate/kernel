import { RpcPromise as CapnwebRpcPromise, RpcStub as CapnwebRpcStub, RpcTarget } from "capnweb";
import { z } from "zod";
import { codedError, ITERATE_CAUSE_HEADER, loopLimitOf, resolveContextPath } from "iterate/lib";
import * as cloudflareWorkers from "cloudflare:workers";
import {
  canonicalItxExpressionPrefix,
  itxExpressionStepName,
  normalizedItxExpression,
  type ItxExpression,
  type ItxExpressionInput,
  installPrototypeInvokeFallback,
} from "iterate/expression";
import type { EventCopyTarget, FetchRouteInput, IterateContextApi } from "iterate/api";
import type { MemberRunOptions } from "iterate/sdk";
import type { Principal } from "iterate/principal";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import { newChain, parseCause, type Cause } from "./cause.ts";
import {
  itxAnswerDetachedFromSession,
  materializeItxHandleReference,
  registerPipelinedRpcBrand,
  registerRpcSessionBrand,
} from "./context/dispatch.ts";
import {
  MEMBER_RUN_PATH_PREFIX,
  type Caller,
  type MemberOfRequest,
  type PersonOfRequest,
} from "./caller.ts";
import {
  activeTraceparent,
  requestWithTraceparent,
  stampActiveSpan,
} from "./handoff.ts";
import type { IterateContextDurableObject, Env } from "./iterate-context-durable-object.ts";
import { contextAt, contexts } from "./host.ts";
import {
  ITX_EXPRESSION_FETCH_HEADER,
  encodeFetchExpression,
  parseFetchExpression,
  itxExpressionEndingInFetch,
  deviceOfLend,
  isRpcStubLendTicket,
  stampCallerHeaders,
  terminalFetchOf,
  type LenderStamp,
} from "./context/rpc-stubs.ts";
import {
  lendRpcStubOverPager,
  type ClientRpcStub,
  type IterateContextDurableObjectStub,
} from "./context/rpc-stub-relay.ts";
import {
  entersOwnRoot,
  entersPortableRoot,
  implicitRootsAt,
  normalizeRewriteRuleConfigured,
  type ItxExpressionResolver,
} from "./context/itx-expression-rewriting.ts";
import { FETCH_UPGRADE_CONTEXT_HEADER, type LentFetchHolder } from "./context/fetch-upgrade.ts";
import { AWAKE_CONTEXT_PATH } from "./context/awake.ts";
import {
  CATALOG_WATCH_HEADER,
  CatalogWatchRelay,
  catalogWatchRelayOf,
  isCatalogWatchTicket,
  refuseLoadedCode,
  type CatalogWatchHandle,
} from "./context/catalog-watch.ts";
import { openSocketChannel, type SocketHandle } from "./context/socket-channel.ts";
import { lendRefusal } from "./context/lent-names.ts";
import { FetchRouteConfiguredPayload } from "./fetch-routes.ts";
import type { BuiltInScope } from "./context/built-ins.ts";
import { statelessResolverFor } from "./context/stateless-context.ts";
import { DurableObjectNameCodec, type DurableObjectAddress } from "./context/paths.ts";
import { SessionTeardown } from "./session.ts";
import { isLiveCallbackOf, personViewOfRequest, type PersonContextRpcTarget } from "./person-context.ts";
import { contextStub } from "./context-stub.ts";
import { expressionFetchErrorAnswer } from "./unavailable.ts";

export type IterateContextNamespace = DurableObjectNamespace<IterateContextDurableObject>;
type WaitUntil = (p: Promise<unknown>) => void;

class RewriteRuleHandleRpcTarget extends RpcTarget {
  readonly #undo: () => void;
  readonly #lendEnded: Promise<string> | null;
  constructor(undo: () => void, lendEnded: Promise<string> | null = null) {
    super();
    this.#undo = undo;
    this.#lendEnded = lendEnded;
  }
  lendEnded(): Promise<string> {
    if (!this.#lendEnded)
      throw codedError("INVALID_INPUT", "provide lent no stub here: a rule has no lend to end");
    return this.#lendEnded;
  }
  [Symbol.dispose](): void {
    this.#undo();
  }
}

// `name` and `headOffset` are getters: capnweb exposes prototype members only.
class SubscriptionHandleRpcTarget extends RpcTarget {
  readonly #name: string;
  readonly #headOffset: number | undefined;
  readonly #undo: () => void;
  readonly #lendEnded: Promise<string> | undefined;
  constructor(
    name: string,
    headOffset: number | undefined,
    undo: () => void,
    lendEnded?: Promise<string>,
  ) {
    super();
    this.#name = name;
    this.#headOffset = headOffset;
    this.#undo = undo;
    this.#lendEnded = lendEnded;
  }
  get name(): string {
    return this.#name;
  }
  get headOffset(): number | undefined {
    return this.#headOffset;
  }
  lendEnded(): Promise<string> {
    if (!this.#lendEnded)
      throw codedError(
        "INVALID_INPUT",
        "subscribe lent no callback here: a row with an expression target has no lend to end",
      );
    return this.#lendEnded;
  }
  [Symbol.dispose](): void {
    this.#undo();
  }
}

export interface IterateContextRpcTarget extends Omit<
  BuiltInScope,
  "cd" | "facets" | "contexts" | "rpcStubs"
> {
  facets: IterateContextApi["facets"];
  contexts: IterateContextApi["contexts"];
  rpcStubs: IterateContextApi["rpcStubs"];
}

export type StatelessReach = (
  address: DurableObjectAddress,
  caller: Caller,
  expression: ItxExpression,
) => ItxExpressionResolver | undefined;

export function statelessReach(
  namespace: IterateContextNamespace,
  ctx: DurableObjectState | ExecutionContext,
): StatelessReach {
  return (address, caller, expression) =>
    entersOwnRoot(expression) &&
    !entersPortableRoot(expression) &&
    itxExpressionStepName(expression.at(-1)) !== "fetch"
      ? undefined
      : statelessResolverFor({ namespace, address, caller, ctx });
}

export function sessionStatelessReach(
  namespace: IterateContextNamespace,
  ctx: ExecutionContext,
): StatelessReach {
  const reach = statelessReach(namespace, ctx);
  return (address, caller, expression) =>
    reach(address, caller.cause ? caller : { ...caller, cause: newChain("a call") }, expression);
}

export class IterateContextRpcTarget extends RpcTarget {
  readonly #contextNamespace: IterateContextNamespace;
  readonly #durableObjectAddress: DurableObjectAddress;
  readonly #sessionTeardown: SessionTeardown;
  readonly #waitUntil: WaitUntil;
  readonly #caller: Caller;
  readonly #statelessResolverOf: StatelessReach | undefined;
  readonly #detachAnswers: boolean;
  readonly #reachedThrough:
    | ((steps: ItxExpression, args: unknown[]) => Promise<unknown>)
    | undefined;

  constructor(
    contextNamespace: IterateContextNamespace,
    durableObjectAddress: DurableObjectAddress,
    sessionTeardown: SessionTeardown,
    waitUntil: WaitUntil,
    caller: Caller,
    statelessResolverOf?: StatelessReach,
    detachAnswers = false,
    reachedThrough?: (steps: ItxExpression, args: unknown[]) => Promise<unknown>,
  ) {
    super();
    this.#detachAnswers = detachAnswers;
    this.#reachedThrough = reachedThrough;
    this.#contextNamespace = contextNamespace;
    this.#durableObjectAddress = durableObjectAddress;
    this.#sessionTeardown = sessionTeardown;
    this.#waitUntil = waitUntil;
    this.#caller = caller;
    this.#statelessResolverOf = statelessResolverOf;
  }

  get #durableObject(): IterateContextDurableObjectStub {
    return this.#contextNamespace.getByName(this.#durableObjectAddress.name);
  }

  async #invokeOnDurableObject(
    itxExpression: ItxExpression,
    args: unknown[] = [],
  ): Promise<unknown> {
    const result = await contextStub(
      this.#contextNamespace,
      this.#durableObjectAddress,
      "itx",
    ).invoke(itxExpression, args, this.#caller);
    return materializeItxHandleReference(
      this.#detachAnswers ? itxAnswerDetachedFromSession(result, itxExpression, args) : result,
      (expression) => this.invoke(expression),
    );
  }

  cd(path: string): IterateContextRpcTarget {
    const durableObjectAddress = DurableObjectNameCodec.address(
      resolveContextPath(this.#durableObjectAddress.path, path),
    );
    return new IterateContextRpcTarget(
      this.#contextNamespace,
      durableObjectAddress,
      this.#sessionTeardown,
      this.#waitUntil,
      this.#caller,
      this.#statelessResolverOf,
      this.#detachAnswers,
      this.#caller.app
        ? (steps, args) => this.invoke(["itx", ["cd", path], ...steps], ...args)
        : undefined,
    );
  }

  async invoke(call: ItxExpressionInput, ...args: unknown[]): Promise<unknown> {
    const expression = normalizedItxExpression(call);
    const lend = rpcStubsLendOf(expression, args);
    if (lend) return this.#lendRpcStub(lend);
    if (this.#reachedThrough) return this.#reachedThrough(expression.slice(1), args);
    const watch = contextsWatchOf(expression, args);
    if (watch) return this.#watchContexts(watch);
    const answer = await this.#dispatch(expression, args);
    if (!(answer instanceof Response)) return answer;
    const refused = await loopLimitOf(answer);
    if (refused) throw refused;
    if (!answer.body) return answer;
    return rpcResponseOf(answer);
  }

  async #dispatch(call: ItxExpressionInput, args: unknown[]): Promise<unknown> {
    const itxExpression = normalizedItxExpression(call);
    const resolver = this.#statelessResolverOf?.(
      this.#durableObjectAddress,
      this.#caller,
      itxExpression,
    );
    const terminalFetch = terminalFetchOf(itxExpression, args);
    if (resolver && terminalFetch)
      return statelessExpressionFetch(
        resolver,
        () => terminalFetch.steps,
        terminalFetch.request,
        encodeFetchExpression(terminalFetch.steps),
      );
    if (resolver) {
      const result = await resolver.invoke(itxExpression, ...args);
      return materializeItxHandleReference(
        itxAnswerDetachedFromSession(result, itxExpression, args),
        (expression) => this.invoke(expression),
      );
    }
    if (terminalFetch)
      return this.#durableObject.fetch(
        this.#contextFetchRequest(terminalFetch.steps, terminalFetch.request),
      );
    return this.#invokeOnDurableObject(itxExpression, args);
  }

  async #watchContexts(watch: {
    root: ItxExpression;
    query: unknown;
    onFrame: unknown;
    options: unknown;
  }): Promise<CatalogWatchHandle> {
    refuseLoadedCode(this.#caller, "watch");
    if (typeof watch.onFrame !== "function")
      throw codedError(
        "INVALID_INPUT",
        "contexts.watch(query, onFrame, options?): onFrame is the function that each frame goes to",
      );
    const ticket = await this.#dispatch(
      [
        ...watch.root,
        watch.options === undefined
          ? ["watch", watch.query]
          : ["watch", watch.query, watch.options],
      ],
      [],
    );
    if (!isCatalogWatchTicket(ticket))
      throw codedError(
        "NOT_A_METHOD",
        "contexts.watch: what answers `contexts` at this context is not the mind's catalog",
      );
    return catalogWatchRelayOf(
      this.#sessionTeardown,
      () =>
        new CatalogWatchRelay({
          dial: () =>
            this.#contextNamespace
              .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
              .fetch("https://catalog-watch/", {
                headers: { Upgrade: "websocket", [CATALOG_WATCH_HEADER]: "1" },
              }),
          waitUntil: this.#waitUntil,
        }),
      (relay) => this.#sessionTeardown.add("catalog-watch", relay),
    ).watch(ticket, watch.onFrame as Parameters<CatalogWatchRelay["watch"]>[1]);
  }

  async #lendRpcStub(lend: {
    root: ItxExpression;
    rpcStubKey: unknown;
    stub: unknown;
  }): Promise<RewriteRuleHandleRpcTarget> {
    // oxlint-disable-next-line iterate/simple-truthiness-check -- a caller's argument: any value arrives
    if (typeof (lend.stub as { dup?: unknown } | null)?.dup !== "function")
      throw codedError("INVALID_INPUT", "rpcStubs.lend(key, stub): stub is a live stub");
    const ask: ItxExpression = [...lend.root, ["lend", lend.rpcStubKey]];
    const ticket = this.#reachedThrough
      ? await this.#reachedThrough(ask.slice(1), [])
      : await this.#dispatch(ask, []);
    if (
      !isRpcStubLendTicket(ticket) ||
      ticket.$itxRpcStubLend.path !== this.#durableObjectAddress.path
    )
      throw codedError(
        "FORBIDDEN",
        `rpcStubs.lend: what answers \`rpcStubs\` for ${JSON.stringify(this.#durableObjectAddress.path)} is not that context: no live stub is lent there`,
      );
    const { rpcStubKey } = ticket.$itxRpcStubLend;
    const pager = await lendRpcStubOverPager(
      () => this.#durableObject,
      lend.stub as ClientRpcStub,
      rpcStubKey,
      [],
      this.#waitUntil,
      this.#lenderStamp,
      undefined,
      undefined,
      () => this.#sessionTeardown.peer,
    );
    const lease = this.#sessionTeardown.add(this.#sessionTeardownKey(rpcStubKey), pager);
    return new RewriteRuleHandleRpcTarget(() => lease.dispose(), pager.lendEnded);
  }

  #contextFetchRequest(steps: ItxExpression, request: Request): Request {
    const headers = new Headers(request.headers);
    stampCallerHeaders(headers, this.#caller);
    headers.set(ITX_EXPRESSION_FETCH_HEADER, encodeFetchExpression(steps));
    return new Request(request, { headers });
  }

  fetchUpgradeDial(request: Request): Request {
    if (this.#reachedThrough || this.#caller.app || this.#detachAnswers)
      throw codedError(
        "FORBIDDEN",
        "fetchUpgradeDial: loaded code opens a socket through env.ITX.fetch(request)",
      );
    if (!(request instanceof Request))
      throw codedError("INVALID_INPUT", "fetchUpgradeDial(request): one Request");
    const dial = this.#contextFetchRequest(["itx"], request);
    const headers = new Headers(dial.headers);
    headers.set(FETCH_UPGRADE_CONTEXT_HEADER, this.#durableObjectAddress.name);
    return new Request(dial, { headers });
  }

  async provide(
    match: ItxExpressionInput,
    target: ClientRpcStub | ItxExpressionInput | null,
    options: {
      description?: string;
      fetchRoute?: Omit<FetchRouteInput, "target"> & { fetchRouteName: string };
      onlyFromItself?: true;
      device?: true;
    } = {},
    lentFetch?: LentFetchHolder,
  ): Promise<RewriteRuleHandleRpcTarget> {
    if (this.#caller.app && (!target || typeof target === "string" || Array.isArray(target)))
      throw codedError(
        "FORBIDDEN",
        "loaded code writes a row with itx.append({ type: 'events.iterate.com/itx/rewrite-rule-configured', payload: { match, target, description } }); provide lends a live stub only",
      );
    const description = options.description ? { description: options.description } : {};
    const matchString = canonicalItxExpressionPrefix(match);
    const sessionTeardownKey = this.#sessionTeardownKey(matchString);
    const isRow = !target || typeof target === "string" || Array.isArray(target);
    if (
      options.fetchRoute &&
      (isRow || this.#caller.app || this.#durableObjectAddress.path !== "/")
    )
      throw codedError(
        "INVALID_INPUT",
        "provide's fetchRoute rides a lent stub on the mind's root \"/\"; set any other route with itx.fetchRoutes.set",
      );
    if (options.device && (isRow || !deviceOfLend(this.#durableObjectAddress.path, matchString)))
      throw codedError(
        "INVALID_INPUT",
        "provide's device is a live stub lent on the mind's root \"/\" as itx.<name>: its facts go to /devices/<name>",
      );
    if (options.onlyFromItself && (isRow || this.#caller.app || !this.#caller.grant))
      throw codedError(
        "INVALID_INPUT",
        "provide's onlyFromItself is for a live stub lent by a caller with a grant: this lend cannot say who lends it",
      );
    if (isRow) {
      const { target: expectedTarget } = normalizeRewriteRuleConfigured({
        match: matchString,
        target,
        ...description,
      });
      const event: StreamEventInput = {
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match: matchString, target: expectedTarget, ...description },
      };
      await this.#append(event);
      this.#sessionTeardown.dispose(sessionTeardownKey);
      return new RewriteRuleHandleRpcTarget(() =>
        this.#removeRuleInBackground(matchString, expectedTarget),
      );
    }
    const refused = lendRefusal(matchString, implicitRootsAt("/"));
    if (refused) throw codedError("FORBIDDEN", `itx.provide: ${refused}`);
    const ruleEvent: StreamEventInput = {
      type: "events.iterate.com/itx/rewrite-rule-configured",
      payload: {
        match: matchString,
        target: ["itx", "builtins", "rpcStubs", ["get", matchString]],
        ...description,
        ...(this.#caller.grant && { lentBy: this.#caller.grant }),
      },
    };
    const fetchRouteEvents = options.fetchRoute
      ? [fetchRouteEventTo(normalizedItxExpression(matchString), options.fetchRoute)]
      : [];
    if (this.#caller.app) await this.#appendBeforeLend(ruleEvent);
    const pager = await lendRpcStubOverPager(
      () => this.#durableObject,
      target,
      matchString,
      this.#caller.app ? [] : [ruleEvent, ...fetchRouteEvents],
      this.#waitUntil,
      this.#lenderStamp,
      options.onlyFromItself && this.#caller.grant,
      lentFetch && { holder: lentFetch, context: this.#durableObjectAddress.name },
      () => this.#sessionTeardown.peer,
      options.device === true || undefined,
    );
    const lease = this.#sessionTeardown.add(sessionTeardownKey, pager);
    return new RewriteRuleHandleRpcTarget(() => lease.dispose(), pager.lendEnded);
  }

  async subscribe(input: {
    name?: string;
    target:
      | ItxExpressionInput
      | ClientRpcStub
      | ((events: unknown[], range: unknown) => void)
      | EventCopyTarget
      | null;
    consumes?: string[];
    afterOffset?: number;
    ordered?: false;
    filter?: string;
  }): Promise<SubscriptionHandleRpcTarget> {
    const isLiveCallback = isLiveCallbackOf(input.target);
    if (this.#caller.app && !isLiveCallback)
      throw codedError(
        "FORBIDDEN",
        "loaded code writes a subscription row with itx.append({ type: 'events.iterate.com/itx/subscription-configured', payload: { name, target, consumes } }); subscribe lends a live callback only",
      );
    // oxlint-disable-next-line iterate/simple-truthiness-check -- an empty name must reach the reduce and be refused, not get a minted one
    const name = input.name ?? `sub-${crypto.randomUUID().slice(0, 8)}`;
    const rpcStubKey = `subscription:${name}`;
    const sessionTeardownKey = this.#sessionTeardownKey(rpcStubKey);
    const delivery = {
      consumes: input.consumes,
      afterOffset: input.afterOffset,
      ordered: input.ordered,
      filter: input.filter,
    };
    if (isLiveCallback) {
      const row: StreamEventInput = {
        type: "events.iterate.com/itx/subscription-configured",
        ephemeral: true,
        payload: {
          name,
          target: ["itx", "builtins", "rpcStubs", ["get", rpcStubKey]],
          ...delivery,
        },
      };
      const rowOffset = this.#caller.app ? await this.#appendBeforeLend(row) : Infinity;
      const pager = await lendRpcStubOverPager(
        () => this.#durableObject,
        input.target as ClientRpcStub,
        rpcStubKey,
        this.#caller.app ? [] : [row],
        this.#waitUntil,
        this.#lenderStamp,
        undefined,
        undefined,
        () => this.#sessionTeardown.peer,
      );
      const lease = this.#sessionTeardown.add(sessionTeardownKey, pager);
      return new SubscriptionHandleRpcTarget(
        name,
        pager.headOffset === undefined ? undefined : Math.min(rowOffset, pager.headOffset),
        () => lease.dispose(),
        pager.lendEnded,
      );
    }
    const target = input.target as ItxExpressionInput | EventCopyTarget | null;
    const [committed] = (await this.#append({
      type: "events.iterate.com/itx/subscription-configured",
      payload: { name, target, ...delivery },
    })) as StreamEvent[];
    this.#sessionTeardown.dispose(sessionTeardownKey);
    return new SubscriptionHandleRpcTarget(name, committed.offset, () => {
      if (target) this.#removeSubscriptionInBackground(name, committed.offset);
    });
  }

  get #lenderStamp(): LenderStamp {
    const { principal, grant, via, onBehalfOf } = this.#caller;
    return { principal: grant?.startsWith("key:") ? null : principal, grant, via, onBehalfOf };
  }

  #append(event: StreamEventInput): Promise<unknown> {
    if (this.#reachedThrough) return this.#reachedThrough([["append", event]], []);
    return this.#invokeOnDurableObject(
      this.#caller.app ? ["itx", ["append", event]] : ["itx", "builtins", ["append", event]],
    );
  }

  async #appendBeforeLend(row: StreamEventInput): Promise<number> {
    const [committed] = (await this.#append(row)) as StreamEvent[];
    if (this.#reachedThrough && committed?.path !== this.#durableObjectAddress.path)
      throw codedError(
        "FORBIDDEN",
        `a rule sent this row to ${JSON.stringify(committed?.path)}, not ${JSON.stringify(this.#durableObjectAddress.path)}: no live stub is lent there`,
      );
    return committed?.offset ?? Infinity;
  }

  #removeRuleInBackground(matchString: string, expectedTarget: ItxExpression | null): void {
    this.#waitUntil(
      this.#append({
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match: matchString, target: null, ifTarget: expectedTarget },
      }).catch(() => undefined),
    );
  }

  #removeSubscriptionInBackground(name: string, configuredAtOffset: number): void {
    this.#waitUntil(
      this.#append({
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name, target: null, ifConfiguredAtOffset: configuredAtOffset },
      }).catch(() => undefined),
    );
  }

  #socketSeq = 0;

  async openSocket(
    target: ItxExpressionInput,
    onMessage: (data: string) => unknown,
  ): Promise<SocketHandle> {
    if (this.#caller.app)
      throw codedError("FORBIDDEN", "openSocket is a session's call");
    if (typeof onMessage !== "function")
      throw codedError("INVALID_INPUT", "openSocket(target, onMessage): onMessage must be a function");
    const steps = itxExpressionEndingInFetch(normalizedItxExpression(target));
    return openSocketChannel({
      dial: () =>
        this.#dispatch(steps, [
          new Request("https://socket.internal/", { headers: { Upgrade: "websocket" } }),
        ]),
      onMessage: onMessage as Parameters<typeof openSocketChannel>[0]["onMessage"],
      register: (disposable) =>
        this.#sessionTeardown.add(this.#sessionTeardownKey(`socket:${++this.#socketSeq}`), disposable),
    });
  }

  #sessionTeardownKey(rpcStubKey: string): string {
    return JSON.stringify([this.#durableObjectAddress.name, rpcStubKey]);
  }
}

installPrototypeInvokeFallback(IterateContextRpcTarget, ["itx"]);

function rpcStubsLendOf(
  expression: ItxExpression,
  args: unknown[],
): { root: ItxExpression; rpcStubKey: unknown; stub: unknown } | undefined {
  const last = expression.at(-1);
  const root = expression.slice(0, -1);
  if (!last || itxExpressionStepName(last) !== "lend" || root.at(-1) !== "rpcStubs")
    return undefined;
  if (root.length !== (root[1] === "builtins" ? 3 : 2)) return undefined;
  const given = typeof last === "string" ? args : [...last.slice(1), ...args];
  if (given.length !== 2)
    throw codedError("INVALID_INPUT", "rpcStubs.lend(key, stub) takes a key and a live stub");
  return { root, rpcStubKey: given[0], stub: given[1] };
}

function contextsWatchOf(
  expression: ItxExpression,
  args: unknown[],
): { root: ItxExpression; query: unknown; onFrame: unknown; options: unknown } | undefined {
  const last = expression.at(-1);
  const root = expression.slice(0, -1);
  if (!last || itxExpressionStepName(last) !== "watch" || root.at(-1) !== "contexts")
    return undefined;
  if (root.length !== (root[1] === "builtins" ? 3 : 2)) return undefined;
  const [query, onFrame, options] = typeof last === "string" ? args : [...last.slice(1), ...args];
  return { root, query, onFrame, options };
}

export function sessionContext(
  ctx: ExecutionContext,
  caller: Caller,
): IterateContextRpcTarget & Disposable & { sessionLives(): true } {
  const namespace = contexts();
  return new SessionRootContext(
    namespace,
    DurableObjectNameCodec.address("/"),
    new SessionTeardown(),
    (promise) => ctx.waitUntil(promise),
    caller,
    sessionStatelessReach(namespace, ctx),
  );
}

class SessionRootContext extends IterateContextRpcTarget {
  readonly #teardown: SessionTeardown;
  constructor(...args: ConstructorParameters<typeof IterateContextRpcTarget>) {
    super(...args);
    this.#teardown = args[2];
  }
  sessionLives(): true {
    return true;
  }
  [Symbol.dispose](): void {
    this.#teardown.disposeAll();
  }
}

const {
  RpcStub: NativeRpcStub,
  RpcPromise: NativeRpcPromise,
  RpcProperty: NativeRpcProperty,
} = cloudflareWorkers as unknown as Record<
  "RpcStub" | "RpcPromise" | "RpcProperty",
  abstract new () => unknown
>;
registerPipelinedRpcBrand(NativeRpcPromise);
registerPipelinedRpcBrand(NativeRpcProperty);
registerRpcSessionBrand(NativeRpcStub);
registerRpcSessionBrand(NativeRpcPromise);
registerRpcSessionBrand(NativeRpcProperty);
registerPipelinedRpcBrand(CapnwebRpcPromise as unknown as abstract new () => unknown);
registerPipelinedRpcBrand(CapnwebRpcStub as unknown as abstract new () => unknown);

export function nameActiveSpan({ path }: { path: string }, caller?: Caller): void {
  stampActiveSpan(path, caller);
}

export function nameActiveSpanCall(attributes: Record<string, string>): void {
  cloudflareWorkers.tracing.getActiveSpan()?.setAttributes(attributes);
}

export type ItxEntrypointScope = ReturnType<Service<ItxEntrypoint>["get"]>;
export class ItxEntrypoint extends cloudflareWorkers.WorkerEntrypoint<
  Env,
  {
    iterateContextName: string;
    platform?: true;
    config?: true;
    loadedByConfig?: true;
    onBehalfOf?: { principal: Principal; share: string };
    member?: MemberOfRequest;
    person?: PersonOfRequest;
    processor?: { name: string; path: string };
  }
> {
  get(cause?: unknown): IterateContextRpcTarget {
    // A loaded isolate's `ctx.exports` are its own module's, so `platform` cannot be forged from one.
    const address = DurableObjectNameCodec.parse(this.ctx.props.iterateContextName);
    const caller = this.#caller(address, parseCause(cause));
    nameActiveSpan(address, caller);
    const namespace = contexts();
    return new IterateContextRpcTarget(
      namespace,
      address,
      new SessionTeardown(),
      (p) => this.ctx.waitUntil(p),
      caller,
      statelessReach(namespace, this.ctx),
      true,
    );
  }

  override async fetch(request: Request): Promise<Response> {
    const address = DurableObjectNameCodec.parse(this.ctx.props.iterateContextName);
    const caller = this.#caller(address, parseCause(request.headers.get(ITERATE_CAUSE_HEADER)));
    nameActiveSpan(address, caller);
    const expression =
      request.headers.get(ITX_EXPRESSION_FETCH_HEADER) ??
      (this.ctx.props.platform ? "itx.builtins.fetch" : "itx.fetch");
    const forwardedRequest = requestWithTraceparent(request, activeTraceparent());
    return statelessExpressionFetch(
      statelessResolverFor({
        namespace: contexts(),
        address,
        caller,
        ctx: this.ctx,
      }),
      () => parseFetchExpression(expression),
      forwardedRequest,
      expression,
      address.path,
    );
  }

  personView(path: unknown, options?: unknown): Promise<PersonContextRpcTarget> {
    const { person } = this.ctx.props;
    if (!person)
      return Promise.reject(
        codedError("FORBIDDEN", "personView: this handle serves no person's request"),
      );
    return personViewOfRequest({ ctx: this.ctx, visitor: person, path, options });
  }

  memberRun(options: MemberRunOptions, cause?: unknown): Promise<unknown> {
    return executeMemberRun(this.ctx.props.member, options, parseCause(cause));
  }

  #caller(address: DurableObjectAddress, cause: Cause | undefined): Caller {
    const { onBehalfOf, member, person } = this.ctx.props;
    if (member) return memberCallerOf(member, cause, Date.now());
    if (person)
      throw codedError("FORBIDDEN", "a person's handle answers personView(path) alone");
    return {
      principal: null,
      cause: cause || newChain("loaded code"),
      ...(onBehalfOf && {
        onBehalfOf: { principal: onBehalfOf.principal, grant: `share:${onBehalfOf.share}` },
      }),
      ...(this.ctx.props.processor && { processor: this.ctx.props.processor }),
      ...(this.ctx.props.platform
        ? { path: address.path }
        : {
            app: true as const,
            ...(this.ctx.props.config && { config: true as const }),
            ...(this.ctx.props.loadedByConfig && { loadedByConfig: true as const }),
          }),
    };
  }
}

export function memberCallerOf(
  member: MemberOfRequest,
  cause: Cause | undefined,
  now: number,
): Caller {
  if (now >= member.endsAt)
    throw codedError(
      "FORBIDDEN",
      "this member's reach was for one request of theirs, and has ended: call getMemberItx() in the request that you serve",
    );
  const { principal, grant, person, appPage, endsAt } = member;
  return {
    principal,
    memberEndsAt: endsAt,
    ...(grant && { grant }),
    ...(person && { person }),
    ...(appPage && { via: { appPage } }),
    cause: cause || newChain("a member's request"),
  };
}

const ensuredRunRoots = new Set<string>();

function sanitizeRunSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "default"
  );
}

async function ensureRunParentRoot(path: string): Promise<void> {
  if (ensuredRunRoots.has(path)) return;
  await contextAt(path).invoke(
    [
      "itx",
      "builtins",
      [
        "append",
        {
          type: "events.iterate.com/itx/rewrite-rule-configured",
          idempotencyKey: "run-parent-root",
          payload: {
            match: "itx",
            target: ["itx", ["cd", "/"]],
            description: "Run context inherits the mind root's capabilities",
          },
        },
      ],
    ],
    [],
    { principal: null, platform: true },
  );
  ensuredRunRoots.add(path);
}

export async function executeMemberRun(
  member: MemberOfRequest | undefined,
  options: MemberRunOptions,
  cause?: Cause,
): Promise<unknown> {
  if (!member)
    throw codedError("FORBIDDEN", "memberRun: this handle serves no member's request");
  const caller = memberCallerOf(member, cause, Date.now());
  const rawPath =
    options.path ??
    (options.pathPrefix
      ? `${options.pathPrefix.replace(/\/+$/, "")}/${sanitizeRunSlug(member.principal.actor)}`
      : undefined);
  if (!rawPath) throw codedError("INVALID_INPUT", "memberRun: pass `path` or `pathPrefix`");
  const { path } = DurableObjectNameCodec.address(rawPath);
  if (!path.startsWith(MEMBER_RUN_PATH_PREFIX))
    throw codedError(
      "FORBIDDEN",
      `memberRun: path ${JSON.stringify(path)} must be under ${MEMBER_RUN_PATH_PREFIX}`,
    );
  if (options.inheritRoot) await ensureRunParentRoot(path);
  const session =
    typeof options.session === "string" && /^\/[^@]+$/.test(options.session.trim())
      ? options.session.trim()
      : undefined;
  const hasTurn = options.turn !== undefined;
  const runOptions = {
    ...(hasTurn && { turn: options.turn }),
    ...(session && { session }),
  };
  return contextAt(path).invoke(
    ["itx", ["run", options.script, ...(hasTurn || session ? [runOptions] : [])]],
    [],
    caller,
  );
}

export async function statelessExpressionFetch(
  resolver: Pick<ItxExpressionResolver, "invoke">,
  steps: () => ItxExpression,
  request: Request,
  label: string,
  path?: string,
): Promise<Response> {
  const headers = new Headers(request.headers);
  stampCallerHeaders(headers, null);
  try {
    const result = await resolver.invoke(
      itxExpressionEndingInFetch(steps()),
      new Request(request, { headers }),
    );
    return result instanceof Response
      ? result
      : new Response(`expression fetch: ${JSON.stringify(result)}\n`);
  } catch (error) {
    return expressionFetchErrorAnswer(error, label, path);
  }
}

function fetchRouteEventTo(
  target: ItxExpression,
  route: Omit<FetchRouteInput, "target"> & { fetchRouteName: string },
): StreamEventInput {
  const parsed = FetchRouteConfiguredPayload.safeParse({
    fetchRouteName: route.fetchRouteName,
    requestMatcher: route.requestMatcher,
    target,
    authRequirement: route.authRequirement || null,
    priority: route.priority || 0,
  });
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      `provide's fetchRoute ${JSON.stringify(route.fetchRouteName)}: ${z.prettifyError(parsed.error)}`,
    );
  return { type: "events.iterate.com/itx/fetch-route-configured", payload: parsed.data };
}

const RPC_RESPONSE_BUFFER_MAX = 64 * 1024;

export const STREAMED_ANSWER_HEADER = "x-iterate-stream";

function isBufferableRpcResponse(answer: Response): boolean {
  if (answer.headers.get(STREAMED_ANSWER_HEADER) === "1") return false;
  const type = (answer.headers.get("content-type") ?? "").toLowerCase();
  if (type.includes("text/event-stream") || type.includes("ndjson")) return false;
  const length = answer.headers.get("content-length");
  if (length !== null) {
    const n = Number(length);
    return Number.isFinite(n) && n >= 0 && n <= RPC_RESPONSE_BUFFER_MAX;
  }
  return (
    type.startsWith("application/json") ||
    type.includes("+json") ||
    type.startsWith("text/plain") ||
    type.startsWith("text/html") ||
    type === ""
  );
}

// Workaround: buffer <=64 KiB or use a pull stream so workerd preserves chunk order without hang-detector trips.
export async function rpcResponseOf(answer: Response): Promise<Response> {
  if (!answer.body) return answer;
  const reader = answer.body.getReader();
  const buffered: Uint8Array[] = [];
  let size = 0;
  if (isBufferableRpcResponse(answer)) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          if (size === 0) return new Response(null, answer);
          if (buffered.length === 1) return new Response(buffered[0], answer);
          const merged = new Uint8Array(size);
          let at = 0;
          for (const chunk of buffered) {
            merged.set(chunk, at);
            at += chunk.byteLength;
          }
          return new Response(merged, answer);
        }
        if (value && value.byteLength > 0) {
          buffered.push(value);
          size += value.byteLength;
          if (size > RPC_RESPONSE_BUFFER_MAX) break;
        }
      }
    } catch (error) {
      reader.releaseLock();
      throw error;
    }
  }
  let index = 0;
  const ordered = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index < buffered.length) {
        controller.enqueue(buffered[index++]!);
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          reader.releaseLock();
        } else if (value) {
          controller.enqueue(value);
        }
      } catch (error) {
        reader.releaseLock();
        throw error;
      }
    },
    cancel(reason) {
      return reader.cancel(reason).finally(() => {
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      });
    },
  });
  return new Response(ordered, answer);
}
