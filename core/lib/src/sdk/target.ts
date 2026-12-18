import { currentOnBehalfOf, type OnBehalfOf } from "./caller.ts";
import { DurableObject, RpcTarget } from "cloudflare:workers";
import type { IterateContextApi, StreamPage } from "../api.ts";
import type { FacetProps, ItxEntrypointService, ProcessorScope, StatefulCapabilities } from "./worker.ts";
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
import {
  walkUnderCause,
  type RpcSteps,
} from "./call-with-cause.ts";
import { itxScope } from "./itx-scope.ts";
import { DirectAppendHolder, type DirectAppend } from "./direct-append.ts";

export abstract class StreamProcessorTarget<
  State = unknown,
  Scope extends ProcessorScope = IterateContextApi,
> extends RpcTarget {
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
export abstract class FacetDurableObject<
  Env extends { ITX?: ItxEntrypointService } = { ITX: ItxEntrypointService },
  Scope = IterateContextApi,
> extends DurableObject<Env, FacetProps> {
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
      read: async (after, limit, options) => {
        using itx = host.getItx();
        return (await itx.readEvents(after, limit, options)) as StreamPage;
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
