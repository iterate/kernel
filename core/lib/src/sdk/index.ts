import { DurableObject, RpcTarget } from "cloudflare:workers";
import type {
  GoldenTicket,
  InstalledAppRoots,
  IterateContextApi,
  IterateContextApiWith,
  StreamPage,
} from "../api.ts";
import {
  ProcessorEngine,
  type ScannedRange,
  type StreamProcessor,
  ReduceCheckpointTable,
  LiveStateTable,
  type LiveStateChanges,
  type StreamEvent,
  type StreamEventInput,
} from "../stream/processor.ts";
import { causeOfRequest, currentCause, runCausedBy } from "../cause.ts";
import type { Person, Principal } from "../principal.ts";
import { auth } from "./auth.ts";
import {
  currentCallerPath,
  currentOnBehalfOf,
  walkUnderCause,
  type OnBehalfOf,
  type PersonAsked,
  type RpcSteps,
} from "./call-with-cause.ts";
import { itxScope } from "./itx-scope.ts";
import { DirectAppendHolder, type DirectAppend } from "./direct-append.ts";
export { newWebSocketRpcSession, newWorkersRpcResponse } from "capnweb";
export { serveFiles, type FileContent } from "./files.ts";
export type McpClient = {
  name?: string;
  version?: string;
  person?: Person;
  member?: Principal;
};
export { auth };
export { itxScope };
export type { GoldenTicket, OnBehalfOf, PersonAsked };

export type PersonSubscribeGrant = {
  readonly __itxPersonSubscribe: {
    readonly path?: string;
    readonly consumes: readonly string[];
    readonly afterOffset?: number;
    readonly ordered?: false;
  };
};

/** Returned by a facet's `forPerson(asked)` method to grant a live kernel subscription on this context (or a context explicitly named by the facet's own code). */
export function personSubscribe(options: {
  path?: string;
  consumes: readonly string[];
  afterOffset?: number;
  ordered?: false;
}): PersonSubscribeGrant {
  return {
    __itxPersonSubscribe: {
      ...(typeof options.path === "string" && options.path ? { path: options.path } : {}),
      consumes: [...options.consumes],
      ...(typeof options.afterOffset === "number" && Number.isFinite(options.afterOffset)
        ? { afterOffset: options.afterOffset }
        : {}),
      ...(options.ordered === false ? { ordered: false as const } : {}),
    },
  };
}

export function callerPath(): string {
  const path = currentCallerPath();
  if (!path)
    throw new Error("callerPath() is known only inside a method the platform called, not fetch");
  return path;
}

export function onBehalfOf(): OnBehalfOf | undefined {
  return currentOnBehalfOf();
}

export type Capabilities<Scope = IterateContextApi> = {
  getItx(): Scope & Disposable;
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
};

export type MemberRunOptions = {
  script: string;
  path?: string;
  pathPrefix?: string;
  turn?: string;
  session?: string;
  inheritRoot?: boolean;
};

export type StatelessCapabilities<Scope = IterateContextApi> = Capabilities<Scope> & {
  getMemberItx(): (Scope & Disposable) | null;
  memberRun?(options: MemberRunOptions): Promise<unknown>;
  props?: unknown;
  commits: Readonly<Record<string, string>>;
  waitUntil(promise: Promise<unknown>): void;
  onBehalfOf(): OnBehalfOf | undefined;
};

export type StatefulCapabilities<Scope = IterateContextApi> = Capabilities<Scope> & {
  iterateContextName: string;
  name: string;
  path: string;
  storage: DurableObjectStorage;
  sql: SqlStorage;
  kv: SyncKvStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
  setWebSocketAutoResponse(pair?: WebSocketRequestResponsePair): void;
  fedByPushes?: true;
  codeId?: string;
  getRootItx?(): IterateContextApi & Disposable;
};

export abstract class StreamProcessorTarget<
  State = unknown,
  Scope extends ProcessorScope = IterateContextApi,
> extends RpcTarget {
  // No-op kept so existing pinned builds spreading [...super.publicMethods] still load.
  static publicMethods: readonly string[] = [];
  protected readonly caps: StatefulCapabilities<Scope>;
  protected readonly getItx: () => Scope & Disposable;

  constructor(caps: StatefulCapabilities<Scope>) {
    super();
    this.caps = caps;
    this.getItx = caps.getItx;
  }

  abstract readonly processor: StreamProcessor<State>;

  protected publishLiveState(): void {
    this.#engine.publishLiveState();
  }

  processEventBatch(
    events: StreamEvent[],
    range: ScannedRange,
    directAppend?: DirectAppend,
  ): Promise<void> {
    if (directAppend) this.#directAppend.hold(directAppend);
    return this.#engine.processEventBatch(events, range);
  }

  readonly #directAppend = new DirectAppendHolder();

  catchUpFromLog(): Promise<void> {
    return this.#engine.catchUpFromLog();
  }

  revive(): Promise<void> {
    return this.#engine.revive();
  }

  snapshot(): Promise<{ offset: number; state: State }> {
    return this.#engine.snapshot();
  }

  liveSnapshot(): Promise<{ rev: number; state: unknown }> {
    return this.#engine.liveSnapshot();
  }

  liveChangesSince(rev: number): Promise<LiveStateChanges<unknown>> {
    return this.#engine.liveChangesSince(rev);
  }

  waitUntilProcessed(input: { offset: number; timeoutMs?: number }): Promise<void> {
    return this.#engine.waitUntilProcessed(input);
  }

  #engineBuiltOnFirstUse?: ProcessorEngine<State>;
  get #engine(): ProcessorEngine<State> {
    return (this.#engineBuiltOnFirstUse ??= createProcessorEngine(this.processor, {
      getItx: this.getItx,
      directAppend: this.#directAppend,
      name: this.caps.name,
      sql: this.caps.sql,
      kv: this.caps.kv,
      fedByPushes: this.caps.fedByPushes === true,
      codeId: this.caps.codeId,
    }));
  }
}
export { serveAppDescription, type AppDescription } from "../app-description.ts";

export type FacetProps = {
  iterateContextName: string;
  name: string;
  path?: string;
  shared?: true;
  fedByPushes?: true;
  codeId?: string;
};

export abstract class FacetDurableObject<
  Env extends { ITX?: ItxEntrypointService } = { ITX: ItxEntrypointService },
  Scope = IterateContextApi,
> extends DurableObject<Env, FacetProps> {
  // No-op kept so existing pinned builds spreading [...super.publicMethods] still load.
  static publicMethods: readonly string[] = [];
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const serve = (this as { fetch?: (request: Request) => unknown }).fetch;
    if (serve)
      this.fetch = (request: Request) =>
        runCausedBy(
          causeOfRequest(request),
          () => serve.call(this, request),
          "clear",
        ) as Promise<Response>;
  }

  callWithCause(cause: unknown, steps: RpcSteps, onBehalfOf?: OnBehalfOf): Promise<unknown> {
    return walkUnderCause(this, cause, steps, undefined, onBehalfOf);
  }

  protected readonly onBehalfOf = (): OnBehalfOf | undefined => currentOnBehalfOf();

  protected readonly getItx = (): Scope & Disposable => itxScope(this.#itxEntrypoint());

  #itxEntrypoint(): { get(): Scope; fetch(request: Request): Promise<Response> } {
    return (this.env.ITX ??
      (
        this.ctx.exports as unknown as {
          ItxEntrypoint: (options: { props: object }) => ItxEntrypointService;
        }
      ).ItxEntrypoint({
        props: {
          iterateContextName: this.ctx.props.iterateContextName,
          platform: true,
          ...(this.ctx.props.path && {
            processor: { name: this.ctx.props.name, path: this.ctx.props.path },
          }),
        },
      })) as unknown as {
      get(): Scope;
      fetch(request: Request): Promise<Response>;
    };
  }
}

export type ItxEntrypointService = {
  get(): IterateContextApi;
  fetch(request: Request): Promise<Response>;
};
export type ProcessorScope = {
  append(...events: StreamEventInput[]): Promise<unknown>;
  readEvents(afterOffset?: number, limit?: number): Promise<unknown>;
  processors: { claim(name: string, at: number | null): Promise<unknown> };
  cd(path: string): { append(...events: StreamEventInput[]): Promise<unknown> };
};

export abstract class StreamProcessorDurableObject<
  State = unknown,
  Env extends { ITX?: ItxEntrypointService } = { ITX: ItxEntrypointService },
  Scope extends ProcessorScope = IterateContextApi,
> extends FacetDurableObject<Env, Scope> {
  abstract readonly processor: StreamProcessor<State>;

  protected publishLiveState(): void {
    this.#engine.publishLiveState();
  }

  processEventBatch(
    events: StreamEvent[],
    range: ScannedRange,
    directAppend?: DirectAppend,
  ): Promise<void> {
    if (directAppend) this.#directAppend.hold(directAppend);
    return this.#engine.processEventBatch(events, range);
  }

  readonly #directAppend = new DirectAppendHolder();

  catchUpFromLog(): Promise<void> {
    return this.#engine.catchUpFromLog();
  }
  revive(): Promise<void> {
    return this.#engine.revive();
  }

  snapshot(): Promise<{ offset: number; state: State }> {
    return this.#engine.snapshot();
  }
  liveSnapshot(): Promise<{ rev: number; state: unknown }> {
    return this.#engine.liveSnapshot();
  }
  liveChangesSince(rev: number): Promise<LiveStateChanges<unknown>> {
    return this.#engine.liveChangesSince(rev);
  }
  waitUntilProcessed(input: { offset: number; timeoutMs?: number }): Promise<void> {
    return this.#engine.waitUntilProcessed(input);
  }

  #engineBuiltOnFirstUse?: ProcessorEngine<State>;
  get #engine(): ProcessorEngine<State> {
    return (this.#engineBuiltOnFirstUse ??= createProcessorEngine(this.processor, {
      getItx: this.getItx,
      directAppend: this.#directAppend,
      name: this.ctx.props.name,
      sql: this.ctx.storage.sql,
      kv: this.ctx.storage.kv,
      fedByPushes: this.ctx.props.fedByPushes === true,
      codeId: this.ctx.props.codeId,
    }));
  }
}

function createProcessorEngine<State, Scope extends ProcessorScope>(
  processor: StreamProcessor<State>,
  host: {
    getItx: () => Scope & Disposable;
    directAppend: DirectAppendHolder;
    name: string;
    sql: SqlStorage;
    kv: SyncKvStorage;
    fedByPushes: boolean;
    codeId?: string;
  },
): ProcessorEngine<State> {
  return new ProcessorEngine(processor, {
    stream: {
      append: async (...events) => {
        const appended = await host.directAppend.append(currentCause(), events);
        if (appended) return appended;
        using itx = host.getItx();
        return (await itx.append(...events)) as StreamEvent[];
      },
      read: async (after, limit) => {
        using itx = host.getItx();
        return (await itx.readEvents(after, limit)) as StreamPage;
      },
      claim: async (at) => {
        using itx = host.getItx();
        return await itx.processors.claim(host.name, at);
      },
    },
    storage: new ReduceCheckpointTable(host.sql),
    liveStateChain: new LiveStateTable(host.sql),
    fedByPushes: host.fedByPushes,
    kv: host.kv,
    codeId: host.codeId,
  });
}

export type IterateConfigProcessEventArgs<App extends keyof InstalledAppRoots = never> = {
  event: StreamEvent;
  itx: IterateContextApiWith<App>;
};

export type Integration = {
  fetch?(
    request: Request,
    host: Pick<StatelessCapabilities, "getItx"> & { auth: typeof auth },
  ): Promise<Response>;
  processEvent?(args: IterateConfigProcessEventArgs): Promise<void>;
};
