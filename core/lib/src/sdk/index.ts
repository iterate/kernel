// sdk/index.ts — THE SDK's HOSTS (this file imports cloudflare:workers; the Node unit tests never
// import it). A loaded class is a pure `RpcTarget` that is made with its capabilities and reads no
// env and no ctx (loaded-worker.ts):
//   StatelessCapabilities        — what a class with no state is given (a config's worker.ts, an app)
//   StatefulCapabilities         — what a facet is given: those, and its storage
//   StreamProcessorTarget        — the facet class that hosts ONE `StreamProcessor`
// The platform's own facets, which its Worker exports and no loader loads (loaded-worker.ts refuses
// a loaded `DurableObject` or `WorkerEntrypoint`: extend neither in a repo of a mind):
//   FacetDurableObject           — the `DurableObject` shell a context hosts as a facet: its class lists
//                                  the methods a caller reaches by itx expression (`publicMethods`)
//   StreamProcessorDurableObject — the facet shell that hosts ONE `StreamProcessor`
// and capnweb's constructors (below), which loaded code has no other platform path to.
//
// Everything else has one path of its own: a processor's surface (`StreamProcessor`,
// `defineProcessorContract`, `LiveState`, the event and contract types) is `iterate/stream/processor`,
// which runs in Node too; zod is `zod`. A loaded worker imports each by name and the loader links
// this deployment's own build of it (core/mind-worker/scripts/build.ts):
//
//   import { StreamProcessorTarget } from "iterate/sdk";
//   import { StreamProcessor, defineProcessorContract } from "iterate/stream/processor";
//   import { z } from "zod";

import { DurableObject, RpcTarget } from "cloudflare:workers";
import type {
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
// The hosts' `callWithCause` and `fetch` run what they call under the cause the platform hands them
// (../cause.ts).
import { causeOfRequest, currentCause, runCausedBy } from "../cause.ts";
import type { Principal } from "../principal.ts";
import { auth } from "./auth.ts";
import {
  currentCallerPath,
  currentOnBehalfOf,
  walkUnderCause,
  type OnBehalfOf,
  type RpcSteps,
} from "./call-with-cause.ts";
// The hosts' `this.getItx()` is this (itx-scope.ts says why a scope is never kept).
import { itxScope } from "./itx-scope.ts";
import { DirectAppendHolder, type DirectAppend } from "./direct-append.ts";
// capnweb's CLIENT constructors, so userspace can dial a remote capnweb API from inside its isolate
// through the context's own egress, and `newWorkersRpcResponse`, the SERVER half, so a loaded worker
// can serve a capnweb API over its `fetch`. The HTTP batch is exported ON PURPOSE beside the
// WebSocket session: a stateless entrypoint answering one method with one remote call has no session
// to hold across calls, and a one-shot POST is the honest shape (the lint rule targets long-lived workers).
// oxlint-disable-next-line iterate/no-capnweb-http-batch -- userspace one-shot remote calls; see above
export { newHttpBatchRpcSession, newWebSocketRpcSession, newWorkersRpcResponse } from "capnweb";
export { serveFiles, type FileContent } from "./files.ts";
export type { McpClient, McpServerTarget, McpToolDescription } from "./mcp.ts";
export { auth };
export { itxScope };
export type { OnBehalfOf };

/** WHAT A SHARE'S THING IS OPENED WITH (core/itx/src/shares.ts `openShare`): the share's own
 *  `args`, the person who holds it, the share's path, and the session's own `itx`, whose every
 *  append is stamped with that person and the share and whose facet calls are that person's.
 *  The thing's `getItx()` is the mind's handle, for its own acts. */
export type ShareOpened = {
  args: unknown;
  person: Principal;
  share: string;
  itx: ItxEntrypointService;
};

/** THE CONTEXT A METHOD WAS CALLED FROM, inside a method other than `fetch`: the context whose
 *  code or session made the call, as the platform stamps it (core/itx/src/caller.ts `Caller.path`). */
export function callerPath(): string {
  const path = currentCallerPath();
  if (!path)
    throw new Error("callerPath() is known only inside a method the platform called, not fetch");
  return path;
}

/** WHO ASKED, never what they may do, inside a method of a loaded worker other than `fetch`
 *  (which reads its Request). The context says it beside the call, from its own record of who
 *  called (core/itx/src/on-behalf-of.ts `askerOfWorkerCall`): no argument, header or step of the
 *  caller sets it. It is this call's alone: one loaded worker answers many callers at once, and
 *  each call reads its own asker, after an await too.
 *
 *  `member: true` is the only mark of a member, and it is there only when a member's own session
 *  made this call. When code made the call, the person named is whoever the platform says that
 *  code runs for, and is never marked: code can repeat that word for as long as its run lasts.
 *  So `onBehalfOf()?.member !== true` refuses every caller but a member's own session: the
 *  member's script and the mind's agent too. `onBehalfOf()?.principal.kind === "guest"` refuses
 *  a call that names a guest and lets the mind's own code through. Either is the app's choice:
 *  the platform has no such gate of its own.
 *
 *  WHAT EACH CALLER IS TOLD (core/mind-worker/src/context/worker-asker.test.ts shows each):
 *
 *  | who calls `itx.<app>.<method>()`                        | `onBehalfOf()`                                                          |
 *  | ------------------------------------------------------- | ----------------------------------------------------------------------- |
 *  | a member's page or session                              | the member: `principal`, `grant`, `via`, `call`, and `member: true`       |
 *  | a key's session                                         | the service that the key speaks for; no `member`                        |
 *  | a guest's page, through a facet's person method         | the guest (`kind: "guest"`, `actor`, `name`; no address); no `member`    |
 *  | a member's script (the MCP `run` tool, the CLI's `run`) | the member, with `run: "<path>@<offset>"`; no `member`                  |
 *  | a facet's method that a member's session called         | the member, with the facet's `call`; no `member`                        |
 *  | an agent's script or tool, in a turn that an event began | undefined, whoever wrote the event (a member, a guest): a delivery names nobody. The event's `source.onBehalfOf` says who wrote it |
 *  | another loaded app                                      | whoever that app's own call names by the rows above when a script or a facet's method called it. Undefined when a session called that app directly, the member's too: a known gap, not a rule (a session's call puts no token on the cause), which never names anybody wrongly |
 *  | the platform: a subscription's target (`processEvent`), a schedule's, a fetch route's, `mcpCall` | undefined: a stored row chose the call, not a person |
 *
 *  `callerPath()` says from which context the call came for every one of them. */
export function onBehalfOf(): OnBehalfOf | undefined {
  return currentOnBehalfOf();
}

/** Capabilities handed to every loaded worker or facet target in its constructor or factory. */
export type Capabilities<Scope = IterateContextApi> = {
  /** `using itx = getItx()`: one scope of this code's context, released when the block ends. */
  getItx(): Scope & Disposable;
  /** The context's egress as a native fetch (streams and WebSockets pass; same table as `itx.fetch`). */
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
};

export type StatelessCapabilities<Scope = IterateContextApi> = Capabilities<Scope> & {
  /** THE MEMBER'S OWN REACH, in the `fetch` that serves their request or the method that serves
   *  their call: `using itx = getMemberItx()` is the `itx` that their page's socket is
   *  (`/.iterate/itx`), at the mind's root. What it appends names the member and this host
   *  (`source.principal`, `source.via.appPage`), and it reaches what the member reaches, never
   *  more: a read of a page's route runs as the member, where `getItx()` runs as this code. The
   *  platform says who the member is, from the request it handed over: to the config's `fetch`
   *  from its ingress, and to an app's from the config's
   *  `itx.workers.get(spec).fetchAsVisitor(request)`; and in a method (`itx.<app>.<method>()`),
   *  from the member's own session or page that made this very call, or from code that calls
   *  through such a handle of its own. null in any other call (a script's, a facet's, another
   *  app's own, a delivery's), and for a visitor who is no member (a person, a guest, another
   *  mind). It serves that one request or call: a call through it 5 minutes after it came is
   *  refused, and a handle handed on through it ends when it does. */
  getMemberItx(): (Scope & Disposable) | null;
  /** A SIGNED-IN PERSON'S VIEW OF ONE CONTEXT, in the `fetch` that serves their request: the
   *  view that their page's socket is (`auth.personItx`), for this request. It reads that
   *  context's log and live state, and calls what a facet of it offers a person; it subscribes to
   *  nothing and lends nothing, which only an open socket holds. Your code decides, before it asks,
   *  whether this person may have that context (`auth.requirePerson`, and your own check): the
   *  platform serves whatever context `path` names. `admits` names a facet of it whose person
   *  method `admits()` is asked once, before the view's first call, for a person who is no member;
   *  any answer but `true` refuses every call. `threads: true` reaches the context's threads too.
   *  A guest whom an owner blocked gets a refusal. The platform says who the person is, as for
   *  `getMemberItx`: null in any other call, and for another mind that asks or nobody signed in.
   *  A call through it 5 minutes after the request came is refused.
   *
   *  ```js
   *  const refused = auth.requirePerson(request, { guests: true });
   *  if (refused) return refused;
   *  using view = await getPersonItx(path, { admits: "call" });
   *  const page = await view.readEvents(0, 100);
   *  ``` */
  getPersonItx<View = unknown>(
    path: string,
    options?: { admits?: string; threads?: true },
  ): Promise<(View & Disposable) | null>;
  /** What the caller passed: `itx.workers.get({ props })`. */
  props?: unknown;
  /** THE COMMITS OF THIS WORKER'S OWN TREE, by repo path (`{ "/repos/config": "<id>", "/repos/stdlib":
   *  "<id>" }`): those its source names, `itx.config.modules({ commits })` for the published config,
   *  `appTree({ app, commits })` or `repos.get(repo).files({ commitOid })` for an app. `{}` for a
   *  source of files, or one that names no whole commit (`appTree` at the tips now). */
  commits: Readonly<Record<string, string>>;
  /** Keep background work alive past a `fetch` response; rejections record `mind/code-failed`. */
  waitUntil(promise: Promise<unknown>): void;
  /** `onBehalfOf()` of the call that runs, and outside one (a method of a target that this one
   *  returned, a callback, a timer) the person of the share's session that this target was made
   *  for. The module's `onBehalfOf()` answers nobody there: it has no instance to read. */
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
  fedByPushes?: true;
  codeId?: string;
  /** Only a vouched context facet of the published config: the mind root, as the config. */
  getRootItx?(): IterateContextApi & Disposable;
};

/** Pure `RpcTarget` host for a `StreamProcessor`: what loaded code extends, where the platform's
 *  own facets extend `StreamProcessorDurableObject`. Hosted inside the platform's `Stateful` DurableObject. */
export abstract class StreamProcessorTarget<
  State = unknown,
  Scope extends ProcessorScope = IterateContextApi,
> extends RpcTarget {
  /** A no-op, and it stays: code that a mind already runs (a processor row's pinned build, an old
   *  config) spreads `[...super.publicMethods, …]` in a class's static initializer, and without
   *  this the module throws `TypeError` at load, so the facet never starts. Nothing reads it. It may
   *  go when no mind runs code that spreads it (f2f1432 removed it too early: 4 Dec 2026). */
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
    return (this.#engineBuiltOnFirstUse ??= new ProcessorEngine(this.processor, {
      stream: {
        append: async (...events) => {
          const appended = await this.#directAppend.append(currentCause(), events);
          if (appended) return appended;
          using itx = this.getItx();
          return (await itx.append(...events)) as StreamEvent[];
        },
        read: async (after, limit) => {
          using itx = this.getItx();
          return (await itx.readEvents(after, limit)) as StreamPage;
        },
        claim: async (at) => {
          using itx = this.getItx();
          return await itx.processors.claim(this.caps.name, at);
        },
      },
      storage: new ReduceCheckpointTable(this.caps.sql),
      liveStateChain: new LiveStateTable(this.caps.sql),
      fedByPushes: this.caps.fedByPushes === true,
      kv: this.caps.kv,
      codeId: this.caps.codeId,
    }));
  }
}
// What an app says of itself to the mind's issuer: the typed object, and the answer that serves it.
export { serveAppDescription, type AppDescription } from "../app-description.ts";
// ── StreamProcessorDurableObject ── THE SDK HOST: the `DurableObject` shell that hosts ONE
// `StreamProcessor` as a facet of its context. An author writes the pure processor and its host,
// one line long:
//
//   export class PresenceDurableObject extends StreamProcessorDurableObject {
//     processor = new PresenceProcessor();
//   }
//
// hosted through the ordinary `itx.facets.get('presence', { source, className: 'PresenceDurableObject' })`
// — a processor is a named facet that additionally gets pushed every commit. `processor` is a FIELD
// so it can take what its effects need from this object — reach as an accessor, never a scope:
// `new Notifier(() => this.getItx())` — and so the same class is constructed bare in a test. A
// method of the host's own that callers reach by itx expression goes on its list:
// `static override publicMethods = [...super.publicMethods, "message"]`.
//
// IDENTITY is `ctx.props` — `{ iterateContextName, name }`, minted by the parent, the only party
// that knows it, plus `fedByPushes` when a row pushes it (FacetProps). THE STREAM is the itx scope
// `this.getItx()` hands out (core/itx/src/iterate-context.ts `ItxEntrypoint`); the engine's
// `append`/`read` ride it like any other dotted call.
//
// NEVER define alarm(): facets have none (workerd#6810 — the runtime answers "Facets currently
// cannot set alarms."); a timer, when one is needed, is a scheduled append on the context. The
// engine's own recovery is a CLAIM on the context's alarm (processor.ts, rule 3): while a
// `runInBackground` attempt is in flight the context owes this facet a `revive()`, so a host that
// dies mid-attempt is re-materialized and runs its at-head pass again
// (test/vitest/os-workers/agent-revive.test.ts: an LLM call survives its context's death).
//
// THE CLAIM IS ALSO WHAT KEEPS A FACET RUNNING: a loaded facet that holds none when its context
// starts a new incarnation is reset then (os FacetHost `resetUnclaimedLoadedFacets`). So work that
// must outlive the call that started it — a model request, a retry's backoff sleep, an open
// provider socket — runs through `runInBackground` (ProcessEventArgs), never as a bare floating
// promise, a `ctx.waitUntil` or a timer the facet keeps on its own.

/** What the parent mints a facet's class with — the whole identity, and one fact about its feed. */
export type FacetProps = {
  iterateContextName: string;
  name: string;
  /** The context's path (`/` or `/foo/bar`), passed for shared facets whose `env.ITX` is `/` so
   *  the facet knows which context it runs in. */
  path?: string;
  /** Set when this facet shares one Dynamic Worker `loaderId` across every context of the mind
   *  (vouched config facets): `this.env.ITX` is `/` and `StreamProcessorDurableObject` scopes its
   *  own log reads, alarm claims and fallback appends to `itx.cd(this.ctx.props.path)`. */
  shared?: true;
  /** Set when, as this facet started, a subscription row of its context pushed it every commit it
   *  consumes (`processEventBatch`, the delivery loop's push): a processor's engine then trusts the
   *  head a catch-up read until the next push (stream/processor.ts, the read verbs). Absent, only a
   *  push is proof, so a processor no row pushes reads its log on every read. */
  fedByPushes?: true;
  /** The code it was started on, as the parent names it (the deploy, and a loaded facet's identity):
   *  work in flight that died with a restart onto other code is no death of that work
   *  (stream/processor.ts). */
  codeId?: string;
};

/** THE FACET SHELL: a `DurableObject` a context hosts as a facet — `itx.facets.get(name, { source,
 *  className })`, a rule naming it, or a processor's row. Callers reach the class's prototype
 *  methods via Workers RPC reachability; a person who is no member (a guest among them) reaches
 *  only the scoped capability object returned by `forPerson(asked)`. */
export abstract class FacetDurableObject<
  Env extends { ITX?: ItxEntrypointService } = { ITX: ItxEntrypointService },
  Scope = IterateContextApi,
> extends DurableObject<Env, FacetProps> {
  /** A no-op, and it stays: code that a mind already runs (a processor row's pinned build, an old
   *  config) spreads `[...super.publicMethods, …]` in a class's static initializer, and without
   *  this the module throws `TypeError` at load, so the facet never starts. Nothing reads it. It may
   *  go when no mind runs code that spreads it (f2f1432 removed it too early: 4 Dec 2026). */
  static publicMethods: readonly string[] = [];
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A Request the facet serves runs under the cause it carries (../cause.ts).
    const serve = (this as { fetch?: (request: Request) => unknown }).fetch;
    if (serve)
      // the cast: `serve` is typed to answer `unknown` only so it can be read off `this`; it is the
      // subclass's own `fetch`, which answers a Response as every Durable Object's fetch must
      this.fetch = (request: Request) =>
        runCausedBy(
          causeOfRequest(request),
          () => serve.call(this, request),
          "clear",
        ) as Promise<Response>;
  }

  /** THE CALL UNDER A CAUSE (`walkUnderCause`): a caller's `itx.facets.get(name).<steps>`, the
   *  alarm's revive. On no list: only the platform calls it (core/itx/src/context/facet-host.ts). */
  callWithCause(cause: unknown, steps: RpcSteps, onBehalfOf?: OnBehalfOf): Promise<unknown> {
    return walkUnderCause(this, cause, steps, undefined, onBehalfOf);
  }

  /** WHO ASKED, never what they may do: the person whose own call is running this method. A
   *  member who called through their session (`principal`, with `grant` and `via`), or a person
   *  who called a person method through their one-context view. Of a person who is no member it
   *  holds what another person's view reads of them: `principal.actor` (a stable id),
   *  `principal.name`, and `principal.kind: "guest"` for a guest; no address and no grant.
   *  `call` is `<path>#<facet>.<method>`.
   *
   *  `member: true` says that a member of the mind asked, in their session or through a view.
   *  It is the only mark of a member: a person who proved an address and is no member has no
   *  `kind` either, and their `name` can be the start of that address. A key's session names the
   *  service that the key speaks for, with no mark.
   *
   *  Read it at the start of the method. It belongs to the call's async context: work that the
   *  call started and nobody awaited (a timer, a floating promise, `runInBackground`) still reads
   *  that call's asker after the call ended.
   *
   *  The context answers it from its own record of the call, never from anything the calling
   *  code wrote (core/itx/src/on-behalf-of.ts `askerOf`). So it is undefined for every call that
   *  code made: a member's script, an agent's tool, another worker or facet, a delivery. It is
   *  undefined in `fetch` and outside a call too. It grants nothing: decide from this facet's own
   *  records. A field, as `getItx` is: Workers RPC reaches a class's methods. */
  protected readonly onBehalfOf = (): OnBehalfOf | undefined => currentOnBehalfOf();

  /** `using itx = this.getItx()`: this facet's context's scope, released with every call made
   *  through it when the block ends (itx-scope.ts). Keep no RPC values past the block; see
   *  test/vitest/os/context-residency.e2e.test.ts, "A FACET DOES NOT OUTLIVE ITS CONTEXT", for why.
   *  A field, not a method: Workers RPC reaches a class's methods, and no caller may get the scope. */
  protected readonly getItx = (): Scope & Disposable => itxScope(this.#itxEntrypoint());

  /** The loopback to this facet's context: a class of THIS worker hosted through `ctx.exports` has
   *  the worker's real env and mints the stub itself from its props (an `env.ITX`, which a test
   *  gives, comes first). No loaded class is one of these. `ctx.exports` is populated
   *  inside a facet (test/vitest/os-workers/facets.test.ts). The casts name what workers-types cannot:
   *  this worker's own `ItxEntrypoint` export, and the scope its `get` answers, which `Scope` is. */
  #itxEntrypoint(): { get(): Scope; fetch(request: Request): Promise<Response> } {
    return (this.env.ITX ??
      (
        this.ctx.exports as unknown as {
          ItxEntrypoint: (options: { props: object }) => ItxEntrypointService;
        }
      ).ItxEntrypoint({
        // PLATFORM: this worker's own class, minted from its own exports — the full handle, the fixed
        // point spellable, `cd` free to go up. No loaded class reaches this: the loader's host
        // refuses a DurableObject (loaded-worker.ts).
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

/** What hands the itx scope over — a loaded worker's `env.ITX`, or the loopback a class of the
 *  platform's own worker mints from `ctx.exports`: `get()` its scope (a context's declared API,
 *  api.ts, which a capnweb stub of core/itx's `IterateContextRpcTarget` satisfies), or `fetch` a
 *  request through the context's dispatch (a fetch route's target, the `x-itx-expression` header). */
export type ItxEntrypointService = {
  get(): IterateContextApi;
  fetch(request: Request): Promise<Response>;
};
/** The least a host needs of its scope: the fixed-point log calls the engine makes. The platform's own
 *  facets pass the Workers-RPC STUB of a context (every dotted step pipelined; a property there is a
 *  promise), which no plain-promise interface can name — so the constraint is this, not
 *  `IterateContextApi`. */
export type ProcessorScope = {
  append(...events: StreamEventInput[]): Promise<unknown>;
  readEvents(afterOffset?: number, limit?: number): Promise<unknown>;
  /** The engine's claim on the context's alarm (processor.ts rule 3): "come back by `at`", or null. */
  processors: { claim(name: string, at: number | null): Promise<unknown> };
  /** Another context of the mind by its dotted surface (`.append`), which the platform's handle
   *  and a loaded worker's alike answer — how an entity's processor cross-posts its certificate to
   *  `/` (`itx.cd("/").append(certificate)`). Through the table like every other
   *  word here: anyone's `cd(path).append` reaches any context of the mind, stamped with where
   *  it came from; a jail's bare null refuses it. */
  cd(path: string): { append(...events: StreamEventInput[]): Promise<unknown> };
};

export abstract class StreamProcessorDurableObject<
  State = unknown,
  Env extends { ITX?: ItxEntrypointService } = { ITX: ItxEntrypointService },
  Scope extends ProcessorScope = IterateContextApi,
> extends FacetDurableObject<Env, Scope> {
  /** The processor this object hosts — `processor = new PresenceProcessor()` at the top of the subclass. */
  abstract readonly processor: StreamProcessor<State>;

  // ── what an author reaches (the itx scope: `this.getItx()`; identity: `this.ctx.props`) ──

  /** After a runtime field on the processor moved OUTSIDE a batch (an RPC method on this object);
   *  inside `processEvent` the engine re-projects on its own. */
  protected publishLiveState(): void {
    this.#engine.publishLiveState();
  }

  // ── what the platform calls: the delivery loop's push and catch-up, the alarm's revive ──

  /** THE push: the context hands over each committed batch with its scanned-range proof, and its
   *  own `append` for this facet's engine (direct-append.ts). */
  processEventBatch(
    events: StreamEvent[],
    range: ScannedRange,
    directAppend?: DirectAppend,
  ): Promise<void> {
    if (directAppend) this.#directAppend.hold(directAppend);
    return this.#engine.processEventBatch(events, range);
  }

  readonly #directAppend = new DirectAppendHolder();

  /** Catch up from the log (the delivery loop's, when a row is configured or resumed). */
  catchUpFromLog(): Promise<void> {
    return this.#engine.catchUpFromLog();
  }
  /** THE REVIVE: the context's alarm pass calls it for a due claim — catch up, then run the
   *  at-head pass, so an attempt the last incarnation was running is started again from state. */
  revive(): Promise<void> {
    return this.#engine.revive();
  }

  // ── what a caller reaches by itx expression (`publicMethods`) ──

  /** Caught up through the log, then `{ offset, state }`. */
  snapshot(): Promise<{ offset: number; state: State }> {
    return this.#engine.snapshot();
  }
  /** The live-state seed read: `{ rev, state: projectLiveState(reduced) }`. */
  liveSnapshot(): Promise<{ rev: number; state: unknown }> {
    return this.#engine.liveSnapshot();
  }
  /** What a watcher that holds the live state of revision `rev` missed: `{ rev, from, patch }`,
   *  the patch from `from` (its `rev`) to revision `rev`, or the seed `{ rev, state }` when the
   *  kept chain does not reach back to it. A watcher calls it after a gap in its deltas and after
   *  a socket that was away, in place of `liveSnapshot()`. */
  liveChangesSince(rev: number): Promise<LiveStateChanges<unknown>> {
    return this.#engine.liveChangesSince(rev);
  }
  /** The barrier: resolves once processed at least through `offset` (default timeout 10s). */
  waitUntilProcessed(input: { offset: number; timeoutMs?: number }): Promise<void> {
    return this.#engine.waitUntilProcessed(input);
  }

  // ── the engine: one ProcessorEngine over `processor` and this object's storage, built on first use —
  // `processor` is a subclass field, which does not exist yet while this base class constructs. ──
  #engineBuiltOnFirstUse?: ProcessorEngine<State>;
  get #engine(): ProcessorEngine<State> {
    return (this.#engineBuiltOnFirstUse ??= new ProcessorEngine(this.processor, {
      // The engine's own emits, catch-up and gap repair are the CONTEXT ROOTS `append`, `readEvents`,
      // `processors.claim` — implicit in every context (itx-expression-rewriting.ts rule 3), so they
      // resolve to this log with no row and no hop; a row at `itx.append` is the OWNER's deliberate
      // wall (a jailed processor halts visibly), never a loaded worker's — the fixed point is not a
      // loaded worker's word.
      stream: {
        // A stub scope's answers are pipelined shapes by type and plain data on the wire (the
        // engine awaits them): the engine's own types, asserted.
        append: async (...events) => {
          const appended = await this.#directAppend.append(currentCause(), events);
          if (appended) return appended;
          using itx = this.getItx();
          return (await itx.append(...events)) as StreamEvent[];
        },
        read: async (after, limit) => {
          using itx = this.getItx();
          return (await itx.readEvents(after, limit)) as StreamPage;
        },
        claim: async (at) => {
          using itx = this.getItx();
          return await itx.processors.claim(this.ctx.props.name, at);
        },
      },
      storage: new ReduceCheckpointTable(this.ctx.storage.sql),
      liveStateChain: new LiveStateTable(this.ctx.storage.sql),
      fedByPushes: this.ctx.props.fedByPushes === true,
      kv: this.ctx.storage.kv,
      codeId: this.ctx.props.codeId,
    }));
  }
}

/** What `processEvent` is handed: one event, and the mind's root, typed with the installed apps
 *  the config repo's init case gives it (`IterateConfigProcessEventArgs<"agents">`). */
export type IterateConfigProcessEventArgs<App extends keyof InstalledAppRoots = never> = {
  event: StreamEvent;
  itx: IterateContextApiWith<App>;
};

/** WHAT A MIND HOSTS BESIDE ITS OWN CODE — an integration package (iterate-telegram,
 *  iterate-github, …: github.com/jonastemplestein/iterategrations), two hooks the config repo
 *  lists in `const integrations: Integration[]` and its worker dispatches to
 *  (core/configs/default/integrations.ts, every-event.ts). A package's install hook is its `mind/worker-updated` case:
 *  there it registers its card on the mind's `/integrations` context (iterate/integrations),
 *  keyed by that event's path and offset, so the Dash lists it after every publish and a retry
 *  appends nothing new. A package keeps nothing across calls: not the host, not a scope, not a
 *  handle. */
export type Integration = {
  /** A request on the package's own hostname, handed over by the worker in a case of its `fetch`
   *  (`case "telegram": return telegram.fetch(request, this)`), so a package never sees another's
   *  requests, and an error in one page breaks no other host. `host` is the worker:
   *  `using itx = host.getItx()` for the mind's scope, and for a members-only page the gate every
   *  private page needs:
   *  `const denied = host.auth.require(request); if (denied) return denied;`. A webhook needs no
   *  gate: it proves itself with a signature (`itx.secrets.verifyHmac`). A sender that can only
   *  present a secret as it is (`itx.secrets.verifyEquals`) can be shut out by anyone for a minute
   *  with twenty wrong guesses: use it only where the sender cannot sign. */
  fetch?(
    request: Request,
    host: Pick<StatelessCapabilities, "getItx"> & { auth: typeof auth },
  ): Promise<Response>;
  /** Every durable event of the mind, as `processEvent` is handed it: unordered, at least once,
   *  so each reaction is an append keyed by the event's path and offset. Return for an event the
   *  package does not handle: a hook that throws fails the whole worker's handling of that event,
   *  which the platform retries, and one that throws on every event slows the mind's own cases
   *  to a trickle. */
  processEvent?(args: IterateConfigProcessEventArgs): Promise<void>;
};
