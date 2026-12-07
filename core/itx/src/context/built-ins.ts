import { codedError, errorCode, jsonEqual } from "iterate/lib";
import { ITERATE_VISITOR_HEADER } from "iterate/mind-ingress";
import { isMindControlPlaneHostname, isMindId } from "iterate/signed";
import { z } from "zod";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import {
  normalizedItxExpression,
  print,
  type ItxExpression,
  type ItxExpressionInput,
  InvokeHandle,
} from "iterate/expression";
import type {
  CatalogWatches,
  FacetSpec,
  IterateContextApi,
  PersonAppendRule,
  ReadEventsOptions,
} from "iterate/api";
import { failureKind, ONCE_NOW, retryPlatformFailures } from "iterate/platform-retry";
import type { Cause } from "../cause.ts";
import {
  byPublishedConfig,
  refusePlatformIdempotencyKeys,
  sha256Hex,
  stampCaller,
  type Caller,
  type MemberOfRequest,
  type PersonOfRequest,
} from "../caller.ts";
import { askerOfWorkerCall, verifyOnBehalfOf, type OnBehalfOf } from "../on-behalf-of.ts";
import { TARGET_FAILURE_CODES } from "../stream/subscription-delivery.ts";
import {
  assertFacetPlacement,
  firstPartyFacetClassOf,
  firstPartyFacetNames,
  firstPartyRowConsumesOf,
} from "../first-party-facets.ts";
import { contexts, itxHost, itxLoader, type LibraryItx } from "../host.ts";
import {
  ScheduleKey,
  ScheduledAppendInput,
  ScheduleReceipt,
  type ScheduledAppend,
} from "../stream/scheduled-appends.ts";
import type { ReachableContext } from "../stream/stream.ts";
import {
  FetchRouteConfiguredPayload,
  matchFetchRoute,
  type FetchRouteTable,
} from "../fetch-routes.ts";
import { pageNameOf } from "../page-name.ts";
import { unavailableError } from "../unavailable.ts";
import { requestWithOwnedBody } from "../request-body.ts";
import { facetSpecOf, hostedFacetMarkerOf } from "../stream/core-processor.ts";
import { AWAKE_CONTEXT_PATH } from "./awake.ts";
import { catalogWatchTicket, refuseLoadedCode, type CatalogWatchTicket } from "./catalog-watch.ts";
import { DurableObjectNameCodec } from "./paths.ts";
import { requestScriptRun } from "./run.ts";
import type { Connections } from "./connections.ts";
import { FacetHandle, RpcStubHandle, materializeItxHandleReference } from "./dispatch.ts";
import {
  ITX_EXPRESSION_FETCH_HEADER,
  encodeFetchExpression,
  requestForLoadedCode,
  type RpcStubLendTicket,
  stampCallerHeaders,
  terminalFetchOf,
  visitorOfToken,
  visitorToken,
} from "./rpc-stubs.ts";
import { refuseMoreArguments } from "./held-verbs.ts";
import { facetSpecFromRepo, isRepoFacetRef } from "./repo-facet.ts";
import { StaleTable } from "./rule-snapshots.ts";
import { admitRowsOfCall, namesAWorker } from "./itx-expression-rewriting.ts";
import {
  assertFacetSourceWithinCeiling,
  awaitLoadedCall,
  commitsOfSource,
  contentHashOfWorkerModules,
  isLoadedWorkerPlatformFailure,
  isWorkerModules,
  keyScopeFor,
  namedWorkerLoad,
  type KeyScopeOf,
  type NamedWorker,
} from "./worker-loader.ts";
import type { BuiltInRoot } from "./itx-expression-rewriting.ts";

// A plain object of own-enumerable closures, not an RpcTarget class: the resolver gates on
// `Object.hasOwn`, so prototype methods would leave every root unreachable.
export interface BuiltInScope {
  // not a key of the record (the resolver strips it): typed so a holder can spell `itx.builtins.…`
  builtins: Omit<BuiltInScope, "builtins">;
  whoami(): Promise<{
    path: string;
    mindId?: string;
    mindSlug?: string;
    principal?: { actor: string; email?: string };
    /** Under which the member's pages lend (`itx.page.<person>`, ../page-name.ts). */
    pageName?: string;
  }>;
  fetchRoutes: IterateContextApi["fetchRoutes"];
  append: IterateContextApi["append"];
  appendOffsets: IterateContextApi["appendOffsets"];
  abort: IterateContextApi["abort"];
  newVersion: IterateContextApi["newVersion"];
  schedules: IterateContextApi["schedules"];
  readEvents: IterateContextApi["readEvents"];
  waitForEvent: IterateContextApi["waitForEvent"];
  cd(path: string): InvokeHandle;
  fetch: IterateContextApi["fetch"];
  rpcStubs: Omit<IterateContextApi["rpcStubs"], "get" | "lend"> & {
    // branded: the delivery loop reads the brand to know the callee owns its progress
    get(rpcStubKey: string): RpcStubHandle;
    lend(rpcStubKey: string): RpcStubLendTicket;
  };
  rewriteRules: IterateContextApi["rewriteRules"];
  contexts: Omit<IterateContextApi["contexts"], "watch"> & {
    // The half of a watch that this table gates: the query, checked, as a ticket for the session's
    // end, which alone holds the callback and the socket (../iterate-context.ts `#watchContexts`).
    watch(query: unknown, options?: unknown): Promise<CatalogWatchTicket>;
  };
  facets: Omit<IterateContextApi["facets"], "get"> & {
    get(name: string, spec?: FacetSpec): FacetHandle;
  };
  subscriptions: IterateContextApi["subscriptions"];
  processors: IterateContextApi["processors"];
  workers: IterateContextApi["workers"];
  run: IterateContextApi["run"];
  pruneSettledRuns: BuildBuiltInsDeps["pruneSettledRuns"];
}

// `keyof BuiltInScope` and `BUILT_IN_ROOT_DESCRIPTIONS` must be the same set: this fails to typecheck
// when a root is added to one without the other.
type RootsAreTheSameSet = [Exclude<keyof BuiltInScope, "builtins">] extends [BuiltInRoot]
  ? [BuiltInRoot] extends [Exclude<keyof BuiltInScope, "builtins">]
    ? true
    : never
  : never;
const _rootsAreTheSameSet: RootsAreTheSameSet = true;
void _rootsAreTheSameSet;

function reasonOf(reason: unknown, verb: string): string | undefined {
  const parsed = z.string().max(1000).optional().safeParse(reason);
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      `${verb}(reason?): a reason is a string of at most 1000 chars`,
    );
  return parsed.data;
}

// Only the delivery loop knows the hash of the event it carries: anyone else could hand a
// subscriber an event no log holds.
async function assertDeliveryCaller(
  delivery: string | undefined,
  what: string,
  eventJson: string,
): Promise<void> {
  if (!delivery || delivery !== (await sha256Hex(eventJson)))
    throw codedError("FORBIDDEN", `${what} is the delivery loop's own call`);
}

export interface BuildBuiltInsDeps {
  path: string;
  iterateContextName: string;
  // called inside the loader's `getCode`, so only on a cold isolate
  invoke: (call: ItxExpression) => Promise<unknown>;
  namedWorker: (source: ItxExpressionInput) => Promise<NamedWorker>;
  keyScopeOf: KeyScopeOf;
  context: (path: string) => ReachableContext;
  /** `signFor`: the other mind the host signs the request for, from the built-in `fetch`'s own
   *  argument alone (`signedFetchOptionsOf`): nothing in a Request or a header makes it sign. */
  egress: (request: Request, options?: { signFor?: string }) => Promise<Response>;
  /** Work that goes on after the answer has gone (the context's `waitUntil`). */
  afterTheAnswer: (work: Promise<unknown>) => void;
  caller: () => Caller;
  invokeAs: (caller: Caller, call: ItxExpression) => Promise<unknown>;
  rpcStubs: BuiltInScope["rpcStubs"];
  subscriptions: BuiltInScope["subscriptions"];
  schedules: {
    get(key: string): ScheduledAppend | null;
    list(): ScheduledAppend[];
  };
  rewriteRules: BuiltInScope["rewriteRules"];
  fetchRoutes: () => FetchRouteTable;
  waitForEvent: BuiltInScope["waitForEvent"];
  facets: {
    get: BuiltInScope["facets"]["get"];
    abort(name: string, reason: string | undefined): Promise<void>;
    pin(name: string, pinned: boolean): void;
  };
  abortAfterTheAnswer: (message: string) => void;
  /** Ends this context's version and starts the next (the DO's `#startNewVersion`): answers the
   *  `itx/started-over` event once no other isolate holds the earlier version's rules, and
   *  restarts the object after the answer. `source` is the caller's stamp. */
  startNewVersion: (
    reason: string | undefined,
    source: NonNullable<StreamEventInput["source"]>,
  ) => Promise<StreamEvent>;
  pruneSettledRuns: (input?: {
    afterOffset?: number;
    beforeOffset?: number;
    limit?: number;
    budgetMs?: number;
  }) => {
    deleted: number;
    scanned: number;
    scannedThroughOffset: number;
    atEnd: boolean;
    stoppedBy?: "time" | "size";
    safeBeforeOffset: number;
    // the subscription whose unread events set `safeBeforeOffset`
    heldBy?: string;
    // facets that take pruned events and keep their own progress, which the prune cannot see
    readersNotChecked?: string[];
    dbBytesBefore: number;
    dbBytesAfter: number;
  };
  claimFacetAlarm: (name: string, at: number | null) => void;
  // `config`: the loopback of the mind's published config (`Caller.config`). `visitor`: a member's
  // own reach, or a person's view, for the request of theirs that loaded code serves
  itxEntrypoint: (
    config?: boolean,
    visitor?: VisitorOfRequest,
    loadedByConfig?: boolean,
  ) => Fetcher;
  itx: LibraryItx;
  // absent in the stateless resolver, which sends a call to a root that needs them to the context
  connections?: Connections;
}

export function buildBuiltIns(deps: BuildBuiltInsDeps): Record<string, unknown> {
  const { path, iterateContextName } = deps;

  const ownContext = () => deps.context(path);
  // nobody's when the cause's on-behalf-of token is forged or absent
  const withVerifiedOnBehalfOf = async (caller: Caller): Promise<Caller> => {
    // A share's session (`ItxEntrypoint` props): the kernel's own word, which a token that the
    // code hands in with its cause never replaces.
    if (caller.app && caller.onBehalfOf) return caller;
    const token = caller.cause?.onBehalfOf;
    const { signingSecret } = itxHost();
    const onBehalfOf =
      token && signingSecret
        ? await verifyOnBehalfOf(token, await signingSecret(), Date.now())
        : undefined;
    return { ...caller, onBehalfOf };
  };
  const append = async (...events: StreamEventInput[]) => {
    const caller = deps.caller();
    admitRowsOfCall(caller, events, path);
    refusePlatformIdempotencyKeys(events, caller);
    // stable retry effects: during a delivery, an unkeyed event is keyed the same on every attempt
    const writeKey = caller.cause?.writeKey;
    const keyed = writeKey
      ? await Promise.all(
          events.map(async (event) =>
            event.idempotencyKey
              ? event
              : {
                  ...event,
                  idempotencyKey: `${writeKey}:append:${path}:${(await sha256Hex(JSON.stringify(event))).slice(0, 16)}`,
                },
          ),
        )
      : events;
    const stamped = await withVerifiedOnBehalfOf(caller);
    return ownContext().append(...keyed.map((event) => stampCaller(event, stamped, path)));
  };
  const assertOnMindRoot = (verb: string) => {
    if (path !== "/")
      throw codedError(
        "INVALID_CONTEXT",
        `itx.fetchRoutes.${verb}: a mind's fetch routes live on its root "/" — reach them there, itx.cd("/").fetchRoutes`,
      );
  };

  return {
    ...buildPortableBuiltIns(deps),
    ...buildIdentityRoots(deps),
    fetchRoutes: {
      set: async (fetchRouteName, route) => {
        assertOnMindRoot("set");
        const refusal = (reason: string) =>
          codedError(
            "INVALID_INPUT",
            `itx.fetchRoutes.set(${JSON.stringify(fetchRouteName)}): ${reason}`,
          );
        let target: unknown;
        try {
          target =
            // oxlint-disable-next-line iterate/simple-truthiness-check -- a caller's RPC input, typed but unchecked until FetchRouteConfiguredPayload parses it below
            typeof route?.target === "string" || Array.isArray(route?.target)
              ? normalizedItxExpression(route.target)
              : route?.target;
        } catch (error) {
          throw refusal(`target: ${error instanceof Error ? error.message : String(error)}`);
        }
        const parsed = FetchRouteConfiguredPayload.safeParse(
          !route
            ? { fetchRouteName, requestMatcher: null }
            : {
                fetchRouteName,
                requestMatcher: route.requestMatcher,
                target,
                authRequirement: route.authRequirement || null,
                priority: route.priority || 0,
              },
        );
        if (!parsed.success) throw refusal(z.prettifyError(parsed.error));
        const payload = parsed.data;
        // An absent route stands as the deleting payload does. An own key only: a DNS label may be
        // `constructor`.
        const table = deps.fetchRoutes();
        const { configuredOffset: _configuredOffset, ...current } = Object.hasOwn(
          table,
          fetchRouteName,
        )
          ? table[fetchRouteName]!
          : { requestMatcher: null, configuredOffset: 0 };
        if (jsonEqual({ fetchRouteName, ...current }, payload)) return { fetchRouteName };
        await append({ type: "events.iterate.com/itx/fetch-route-configured", payload });
        return { fetchRouteName };
      },
      list: async () => {
        assertOnMindRoot("list");
        return Object.entries(deps.fetchRoutes())
          .map(([fetchRouteName, route]) => ({ fetchRouteName, ...route }))
          .sort(
            (a, b) => b.priority - a.priority || (a.fetchRouteName < b.fetchRouteName ? -1 : 1),
          );
      },
      match: async (request) => {
        assertOnMindRoot("match");
        return matchFetchRoute(deps.fetchRoutes(), {
          url: request.url,
          headers: new Headers(request.headers),
        });
      },
    },
    append,
    // through this context's table, so a wall or a mask on `append` is this verb's too
    appendOffsets: async (...events) => {
      const appended = await deps.invokeAs(deps.caller(), ["itx", ["append", ...events]]);
      return (appended as StreamEvent[]).map(({ offset }) => offset);
    },
    abort: async (reasonInput) => {
      const reason = reasonOf(reasonInput, "itx.abort");
      const { path: callerPath, app } = deps.caller();
      // The fact first, through `append` (attributed, pause-exempt); the reset is the DO's, after
      // the answer leaves.
      const [aborted] = await append({
        type: "events.iterate.com/itx/aborted",
        payload: { reason, callerPath, app },
      });
      deps.abortAfterTheAnswer(
        `itx.abort() reset the context ${path}${reason ? `: ${reason}` : ""}`,
      );
      return aborted;
    },
    // Attributed as `itx/aborted` is: the stamp `append` would give the caller's event.
    newVersion: async (reasonInput) => {
      const reason = reasonOf(reasonInput, "itx.newVersion");
      const { source } = stampCaller({}, await withVerifiedOnBehalfOf(deps.caller()), path);
      // the DO's: it schedules the restart once the version has ended, whatever throws after
      return deps.startNewVersion(reason, source);
    },
    pruneSettledRuns: (input) => {
      refusePruneBy(deps.caller(), path);
      return deps.pruneSettledRuns(input);
    },
    schedules: {
      ...deps.schedules,
      get: (key) => deps.schedules.get(ScheduleKey.parse(key)),
      set: async (input, options) => {
        // An interval set again as it stands keeps its clock: an init case sets it after every
        // commit. A failed one, or one set from shallower in a chain, is set again.
        const { key, when, events } = ScheduledAppendInput.parse(input);
        const live = deps.schedules.get(key);
        if (
          live &&
          !live.failure &&
          "everyMs" in when &&
          jsonEqual({ when: live.when, events: live.events }, { when, events }) &&
          (deps.caller().cause?.depth ?? 0) >= (live.source?.cause?.depth ?? 0)
        )
          return { key, scheduledAtOffset: live.scheduledAtOffset };
        const [definition] = await append({
          type: "events.iterate.com/itx/schedule-set",
          payload: input,
          idempotencyKey: options?.idempotencyKey,
        });
        return ScheduleReceipt.parse({
          key: definition.payload?.key,
          scheduledAtOffset: definition.offset,
        });
      },
      cancel: (schedule) => {
        const receipt = ScheduleReceipt.safeParse(schedule);
        return append({
          type: "events.iterate.com/itx/schedule-cancelled",
          payload: receipt.success
            ? { key: receipt.data.key, ifScheduledAtOffset: receipt.data.scheduledAtOffset }
            : { key: ScheduleKey.parse(schedule) },
        });
      },
    },
    readEvents: (
      afterOffset?: number,
      limit?: number,
      options?: ReadEventsOptions,
    ) => ownContext().read(afterOffset, limit, options),
    waitForEvent: deps.waitForEvent,
    rpcStubs: deps.rpcStubs,
    facets: {
      get: deps.facets.get,
      // The reset, then its fact: the host holds every other event off meanwhile, so the fact's
      // delivery to a processor facet meets the fresh instance.
      abort: async (name, reasonInput) => {
        const reason = reasonOf(reasonInput, "itx.facets.abort");
        const { path: callerPath, app } = deps.caller();
        await deps.facets.abort(name, reason);
        const [aborted] = await append({
          type: "events.iterate.com/itx/facet-aborted",
          payload: { name, reason, callerPath, app },
        });
        return aborted;
      },
      pin: async (name, pinned) => {
        deps.facets.pin(name, pinned);
      },
    },
    subscriptions: deps.subscriptions,
    processors: {
      enable: async (name, input) => {
        const spec = isRepoFacetRef(input)
          ? await facetSpecFromRepo(input, (call) => deps.invokeAs(deps.caller(), call))
          : input;
        // Refused here, before anything is appended, so a row that could never deliver is never
        // appended.
        const firstPartyClassName = firstPartyFacetClassOf(name);
        const { personAppends, ...given } = (spec ?? {}) as FacetSpec & {
          consumes?: string[];
          personAppends?: PersonAppendRule[];
        };
        // Keyed by content, the key the loader gives it anyway: the same code again appends nothing.
        const loaded =
          spec && !given.cacheKey && isWorkerModules(given.source)
            ? { ...given, cacheKey: contentHashOfWorkerModules(given.source) }
            : spec && given;
        if (firstPartyClassName) {
          if (loaded && ("source" in loaded || "className" in loaded))
            throw new Error(
              `processors.enable(${JSON.stringify(name)}): "${name}" is first-party — hosted from this worker's own ${firstPartyClassName}; pass { consumes? } at most, never a source`,
            );
        } else {
          // oxlint-disable-next-line iterate/simple-truthiness-check -- runtime validation of a caller-supplied spec (its static type is a claim, not a guarantee, across the capability boundary)
          if (typeof loaded !== "object" || loaded === null || typeof loaded.className !== "string")
            throw new Error(
              `processors.enable(${JSON.stringify(name)}, { source, className, consumes? }): name the host class the source exports — only a first-party name (${firstPartyFacetNames().join(", ")}) is enabled without one`,
            );
          assertFacetSourceWithinCeiling(loaded, `processors.enable("${name}")`);
        }
        assertFacetPlacement(name, path);
        const consumes = spec?.consumes || firstPartyRowConsumesOf(name);
        // Idempotent: every entity's `create()` enables its row on every call. A row stored without
        // the filter takes it here.
        const { restarts: _restarts, ...existing } = deps.subscriptions.get(name)?.hostedFacet ?? {
          restarts: 0,
        };
        const requested = firstPartyClassName
          ? { name, className: firstPartyClassName }
          : hostedFacetMarkerOf({ name, ...facetSpecOf(loaded!) });
        const row = deps.subscriptions.get(name);
        if (
          jsonEqual(existing, requested) &&
          jsonEqual(row?.consumes ?? null, consumes || null) &&
          jsonEqual(row?.personAppends ?? null, personAppends || null)
        )
          return { name };
        await append({
          type: "events.iterate.com/itx/subscription-configured",
          payload: {
            name,
            target: [
              "itx",
              ...(deps.caller().app ? [] : ["builtins"]),
              "facets",
              firstPartyClassName ? ["get", name] : ["get", name, facetSpecOf(loaded!)],
              "processEventBatch",
            ],
            consumes,
            // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent list stays absent on the row
            ...(personAppends && { personAppends }),
          },
        });
        return { name };
      },
      disable: async (name) => {
        await append({
          type: "events.iterate.com/itx/subscription-configured",
          payload: { name, target: null },
        });
      },
      list: () => deps.subscriptions.list().filter((row) => row.hostedFacet),
      claim: async (name, at) => deps.claimFacetAlarm(name, at),
    },
    rewriteRules: deps.rewriteRules,
    contexts: {
      // asked of the object that holds the sockets and the rows, by a method that records no wake
      // (awake.ts)
      list: async (options) =>
        contexts()
          .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
          .listContexts(options || {}),
      // A ticket opens nothing: the session's end dials the catalog with it (catalog-watch.ts).
      // It is answered here so that a watch passes this table as a list does. Both calls are
      // for a caller that is no code (`refuseLoadedCode`).
      watch: async (query, options) => {
        refuseLoadedCode(deps.caller(), "watch");
        return catalogWatchTicket(query, options);
      },
      watches: async (options) => {
        refuseLoadedCode(deps.caller(), "watches");
        // The cast: workerd's RPC types read a window's bound, a pair, as a list.
        return (await contexts()
          .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
          .catalogWatches(options || {})) as unknown as CatalogWatches;
      },
    },
    workers: workersRoot({
      path,
      iterateContextName,
      itxEntrypoint: deps.itxEntrypoint,
      invoke: deps.invoke,
      caller: deps.caller,
      delivery: () => deps.caller().delivery,
      cause: () => deps.caller().cause,
      namedWorker: deps.namedWorker,
      keyScopeOf: deps.keyScopeOf,
    }),
  } satisfies Omit<BuiltInScope, "builtins">;
}

/** WHO MAY PRUNE A CONTEXT'S LOG (`pruneSettledRuns`): a member in their own session, the mind's
 *  published config, and the platform's own code. The verb deletes the record of what scripts
 *  ran, so no script may call it (`itx.run`, an MCP `run`, an agent's), nor a worker that a
 *  script loads, nor a stored row's target, which a script may have written. Such code holds the
 *  names of the mind's root, and this boundary is by the caller, not by a name: a call that
 *  crosses contexts keeps its caller. The config is the way for code: what it does with the verb
 *  is a commit that publishes the mind. */
export function refusePruneBy(
  caller: Pick<Caller, "app" | "config" | "runsRow">,
  path: string,
): void {
  if (caller.runsRow || (caller.app && !caller.config))
    throw codedError(
      "FORBIDDEN",
      `itx.pruneSettledRuns deletes run rows of the log of ${path}: it is a call of a member's own session, of the mind's published config, or of the platform. ${caller.runsRow ? "A stored row's target" : "A script or other loaded code"} is refused`,
    );
}

export function buildIdentityRoots(
  deps: Pick<BuildBuiltInsDeps, "path" | "caller">,
): Pick<BuiltInScope, "whoami"> {
  const { path } = deps;
  return {
    whoami: async () => {
      const { mindSlug, mindId } = itxHost();
      const principal = deps.caller().principal;
      return {
        path,
        // oxlint-disable-next-line iterate/simple-truthiness-check -- the wire view: an absent optional field must stay ABSENT, not `field: undefined` (capnweb / Workers RPC serialize an undefined-valued key as present, and readers test presence)
        ...(mindId && { mindId }),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- the wire view: an absent optional field must stay ABSENT, not `field: undefined` (capnweb / Workers RPC serialize an undefined-valued key as present, and readers test presence)
        ...(mindSlug && { mindSlug }),
        ...(principal && {
          principal: {
            actor: principal.actor,
            // oxlint-disable-next-line iterate/simple-truthiness-check -- the wire view: an absent optional field must stay ABSENT, not `field: undefined` (capnweb / Workers RPC serialize an undefined-valued key as present, and readers test presence)
            ...(principal.email && { email: principal.email }),
          },
          pageName: pageNameOf(principal),
        }),
      };
    },
  };
}

type PortableBuiltInsDeps = Pick<
  BuildBuiltInsDeps,
  "path" | "context" | "egress" | "afterTheAnswer" | "caller" | "invokeAs" | "itx" | "connections"
>;

// What answers the same from every context of a Worker, so a context's Durable Object and the
// stateless entrypoint both build them. A host root the scope cannot build answers undefined.
export function buildPortableBuiltIns(deps: PortableBuiltInsDeps) {
  const { path } = deps;
  const hostRoots = Object.entries(itxHost().roots || {}).flatMap(([name, root]) => {
    const value = root.build(deps);
    return value === undefined ? [] : [[name, value] as const];
  });
  return {
    ...Object.fromEntries(hostRoots),
    cd: (contextPath: string) => {
      // Who crosses is captured when the handle is made: a handle loaded code holds and calls later
      // runs as that code. Its delivery authority and cause are read per call.
      const made = deps.caller();
      return new InvokeHandle((steps) => {
        const now = deps.caller();
        return deps.invokeAs(
          {
            ...made,
            path: made.path || path,
            delivery: now.delivery,
            cause: now.cause || made.cause,
          },
          ["itx", "builtins", ["cd", contextPath], ...steps],
        );
      });
    },
    fetch: async (request: Request, ...more: unknown[]) => {
      if (!(request instanceof Request))
        throw codedError(
          "INVALID_INPUT",
          "fetch(request): the first argument is one Request (`new Request(url, { method, headers, body })`)",
        );
      const signFor = signedFetchOptionsOf(more);
      if (!signFor) return deps.egress(request);
      // The caller is read NOW: on a context's Durable Object it is the turn's own store, empty or
      // another request's once the answer has gone. The caller gets the same answer or throw;
      // the fact is written after egress settles.
      const caller = deps.caller();
      const sent = deps.egress(request, { signFor });
      const record = (outcome: SignedRequestOutcome) =>
        recordSignedRequest(deps, caller, request, signFor, outcome);
      deps.afterTheAnswer(
        sent.then(
          (answer) => record({ status: answer.status }),
          // a try the loop guard refused reached no egress: the guard records it (`itx/loop-limit`)
          (error: unknown) =>
            errorCode(error) === "LOOP_LIMIT" ? undefined : record({ threw: thrownOf(error) }),
        ),
      );
      return sent;
    },
    run: (script: string, options?: { turn?: string; session?: string }) => {
      itxLoader("itx.run");
      return requestScriptRun(deps.itx, path, script, options);
    },
  } satisfies Pick<BuiltInScope, "cd" | "fetch" | "run">;
}

/** THE BUILT-IN FETCH SIGNS WHEN ITS CALLER ASKS BY ARGUMENT: `fetch(request, { signFor })`, a
 *  mind's id or control-plane hostname, has the host sign the request as this mind for that one
 *  (core/mind-worker `mindsRoot`, the Door). Nothing else beside the request is taken: anything
 *  but exactly that object is INVALID_INPUT. */
function signedFetchOptionsOf(more: unknown[]): string | undefined {
  // an absent option, as `fetch(request, undefined)` spells it too
  if (more.length === 0 || (more.length === 1 && more[0] === undefined)) return undefined;
  const options = SignedFetchOptions.safeParse(more);
  if (!options.success)
    throw codedError(
      "INVALID_INPUT",
      "fetch(request, options?): the method, headers and body go INTO the Request (`new Request(url, { method, headers, body })`); the only option is exactly { signFor: <another mind's id or control-plane hostname> }",
    );
  return options.data[0].signFor;
}
const SignedFetchOptions = z.tuple([
  z.strictObject({
    signFor: z.string().refine((mind) => isMindId(mind) || isMindControlPlaneHostname(mind)),
  }),
]);

/** ONE FACT FOR EACH TRY TO SEND AS THE MIND, after the answer, on the calling context's log: who
 *  asked, for which mind, the method, the URL with no query, and the outcome: the answer's status,
 *  or that egress threw, with the error's code alone. The built-in cannot tell a refusal of the
 *  Door before it signs from a failure after: both reach it as a throw, so every try that reached
 *  egress is recorded. No statement, header or body. A failed append is reported and changes
 *  nothing. */
function recordSignedRequest(
  deps: Pick<PortableBuiltInsDeps, "path" | "context">,
  caller: Caller,
  request: Request,
  peer: string,
  outcome: SignedRequestOutcome,
): Promise<unknown> {
  const { path: callerPath, principal, app, cause, grant, via, onBehalfOf } = caller;
  const url = new URL(request.url);
  // As the platform: no one else may append this type (../caller.ts `PLATFORM_FACT_TYPES`). WHO
  // ASKED is in the event's `source`, by the same fields as any event of that caller
  // (`stampCaller`): the principal with its grant and page, and for loaded code the person it runs
  // for (`onBehalfOf`), and the cause. No token and no signed claim.
  const asPlatform: Caller = {
    principal,
    // Not keyed by a delivery: its write key makes a retried delivery's writes land once, and each
    // send is its own act. Two sends in one delivery are two records, a retry that sends again
    // another (`append` above keys an event only by `cause.writeKey`).
    cause: cause && { ...cause, writeKey: undefined },
    path: callerPath || deps.path,
    platform: true,
    grant,
    via,
    onBehalfOf,
  };
  const event = {
    type: SIGNED_REQUEST_SENT,
    payload: {
      peer,
      method: request.method,
      url: `${url.origin}${url.pathname}`,
      callerPath: callerPath || deps.path,
      ...(principal && { principal: principal.actor }),
      app: app === true,
      outcome,
    },
  };
  return deps
    .context(deps.path)
    .invoke(["itx", "builtins", ["append", event]], [], asPlatform)
    .catch((error: unknown) => {
      // the record of a send past the loop limit is refused as any act there is: no issue
      if (errorCode(error) === "LOOP_LIMIT") return;
      console.error({
        event: "itx.signed-request-unrecorded",
        context: deps.path,
        peer,
        message: String(error),
      });
    });
}
export const SIGNED_REQUEST_SENT = "events.iterate.com/itx/signed-request-sent";
/** What threw, as a string: its code when that is one (a code that crossed a hop is any value;
 *  an AbortError's is the number 20), else its name. */
function thrownOf(error: unknown): string {
  const code: unknown = errorCode(error);
  if (typeof code === "string" && code) return code;
  const name: unknown = typeof error === "object" && error && Reflect.get(error, "name");
  return typeof name === "string" && name ? name : "unknown";
}
type SignedRequestOutcome = { status: number } | { threw: string };

const NEVER_REACHED_WORKER_METHODS: ReadonlySet<string> = new Set([
  "callWithCause",
  "getItx",
  "forPerson",
  "processMindEvent",
  "openShare",
  "email",
]);

const SINGLE_STEP_WORKER_METHODS: ReadonlySet<string> = new Set([
  "fetch",
  "fetchAsVisitor",
  "keepCode",
  "deliverEvent",
  "processEvent",
  "mcpCall",
]);

// A genuine InvokeHandle, so `workers.get(spec).run()` pipelines over every transport (workerd#6873).
// The code loads here, with the authority of the context `iterateContextName` names.
export function workersRoot(deps: {
  path: string;
  iterateContextName: string;
  itxEntrypoint: (
    config?: boolean,
    visitor?: VisitorOfRequest,
    loadedByConfig?: boolean,
  ) => Fetcher;
  invoke: (call: ItxExpression) => Promise<unknown>;
  caller: () => Caller;
  delivery: () => string | undefined;
  cause: () => Cause | undefined;
  namedWorker: (source: ItxExpressionInput) => Promise<NamedWorker>;
  keyScopeOf: KeyScopeOf;
  // the spec is the config pointer's, which only the platform writes
  vouched?: boolean;
  byConfigRow?: boolean;
}): BuiltInScope["workers"] {
  const { path, iterateContextName } = deps;
  return {
    get: (spec: Parameters<BuiltInScope["workers"]["get"]>[0], ...more: unknown[]) => {
      refuseMoreArguments("workers.get(spec)", more);
      return new InvokeHandle(
        async (methodSteps) => {
          const [first, ...rest] = methodSteps;
          if (!first || (Array.isArray(first) && first[0] === ""))
            throw new Error(
              `workers.get(spec).${print(methodSteps)}: name a method or property on the worker`,
            );
          for (const [index, step] of methodSteps.entries()) {
            const stepName = typeof step === "string" ? step : step[0];
            if (NEVER_REACHED_WORKER_METHODS.has(stepName))
              throw codedError(
                "NOT_A_METHOD",
                `workers.get(spec).${stepName}: no caller reaches it`,
              );
            if (
              SINGLE_STEP_WORKER_METHODS.has(stepName) &&
              (index > 0 || rest.length > 0 || !Array.isArray(step))
            )
              throw codedError(
                "NOT_A_METHOD",
                `workers.get(spec).${print(methodSteps)}: ${stepName} takes a single method call`,
              );
          }
          const calledAs = typeof first === "string" ? first : first[0];
          const callArgs = Array.isArray(first) ? first.slice(1) : [];
          const asVisitor = calledAs === "fetchAsVisitor";
          const method = asVisitor ? "fetch" : calledAs;
          if (method === "mcpCall" && !deps.caller().mcpServer)
            throw codedError(
              "NOT_A_METHOD",
              "workers.get(spec).mcpCall: only the platform's MCP server calls it",
            );
        // A loaded worker's `fetch` reads who is asking off its Request: the call's own caller,
        // stamped here, never what the Request says, which the calling code could write.
        const cause = deps.cause();
        const callerPath = deps.caller().path || path;
        // Who asked, for the method's `onBehalfOf()`: the kernel's word on this call's caller,
        // which goes beside the call and is no argument of it. A `fetch` reads its Request.
        const asker =
          method === "fetch"
            ? undefined
            : await askerOfWorkerCall(
                deps.caller(),
                `${path}#workers.${method}`.slice(0, 200),
                itxHost().signingSecret,
                Date.now(),
              );
        const visitor = asVisitor
          ? await visitorOfFetchAsVisitor(callArgs, deps.caller())
          : undefined;
        const args =
          method === "fetch"
            ? [
                visitor
                  ? requestForLoadedCode(callArgs, visitor, cause)
                  : requestForLoadedCode(
                      callArgs,
                      deps.caller(),
                      cause,
                      await visitorTokenOfHandoff(deps.caller()),
                    ),
              ]
            : callArgs;
        const handed =
          method === "fetch"
            ? visitorOfHandedFetch(
                visitor ?? (deps.caller().serveToken ? deps.caller() : undefined),
                args[0] as Request,
                Date.now(),
              )
            : memberOfWorkerCall(deps.caller(), Date.now());
        // one-event hooks are the delivery loop's to call, as a subscriber's `deliverEvent` is
        if (method === "deliverEvent" || method === "processEvent")
          await assertDeliveryCaller(
            deps.delivery(),
            `workers.get(spec).${method}`,
            JSON.stringify(args[0]),
          );
        const loader = itxLoader("workers.get");
        // A source expression with no cacheKey names a worker, resolved per call so the call after a
        // publication runs the new code.
        const named = namesAWorker(spec)
          ? await deps.namedWorker(spec.source)
          : deps.vouched
            ? { spec, vouched: true, invoke: deps.invoke }
            : undefined;
        const worker = named
          ? { ...namedWorkerLoad(named, spec.mainModule, "workers.get"), invoke: named.invoke }
          : { source: spec.source, cacheKey: spec.cacheKey, invoke: deps.invoke };
        const keyScope = named ? undefined : await keyScopeFor(spec, deps.keyScopeOf);
        const confined = {
          iterateContextName,
          vouched: named?.vouched,
          recoveryOwner: deps.itxEntrypoint(false),
          source: worker.source,
          cacheKey: worker.cacheKey,
          keyScope,
          mainModule: spec.mainModule,
          moduleIdentity: worker.moduleIdentity,
          invoke: worker.invoke,
          where: "workers.get",
        };
        if (calledAs === "keepCode") {
          if (callArgs.length > 0)
            throw new Error("workers.get(spec).keepCode(): it takes no argument");
          const { keep } = await loader.prepareConfinedWorker(confined);
          if (!keep)
            throw codedError("UNAVAILABLE", "workers.get(spec).keepCode: this host keeps no code");
          return await keep();
        }
        // Workaround for the Worker Loader defect `isLoadedWorkerPlatformFailure` names: the call
        // retires the identity, and is replayed once only when it cannot do anything twice (GET/HEAD).
        const unavailableNow = (failure: Error) =>
          unavailableError("disconnected", `workers.get(spec).${method}: ${failure.message}`);
        let loaderId: string | undefined;
        const attempt = async () => {
          const prepared = await loader.prepareConfinedWorker(confined);
          const { load, retire } = prepared;
          loaderId = prepared.loaderId;
          try {
            const entrypoint = load().getEntrypoint(undefined, {
              props: {
                itx: deps.itxEntrypoint(
                  named?.vouched,
                  undefined,
                  !named?.vouched &&
                    ((!named && Boolean(deps.byConfigRow)) || byPublishedConfig(deps.caller())),
                ),
                ...(handed.member && {
                  member: deps.itxEntrypoint(false, { member: handed.member }),
                }),
                ...(handed.person && {
                  person: deps.itxEntrypoint(false, { person: handed.person }),
                }),
                ...(spec.className && { export: spec.className }),
                ...(spec.props !== undefined && { props: spec.props }),
                commits: commitsOfSource(worker.source),
              },
            }) as Fetcher & {
              callWithCause(
                cause: unknown,
                steps: unknown[],
                callerPath?: string,
                onBehalfOf?: OnBehalfOf,
              ): Promise<unknown>;
            };
            const called = awaitLoadedCall(
              method === "fetch"
                ? Reflect.apply(entrypoint.fetch, entrypoint, args)
                : entrypoint.callWithCause(
                    cause,
                    methodSteps,
                    callerPath,
                    ...(asker ? [asker] : []),
                  ),
              { steps: methodSteps, callerPath, where: "workers.get", loaderId },
            );
            if (method !== "deliverEvent") return await called;
            // A handler's own refusal is its event's failure, retried on that event's ladder, never
            // the row's, which those codes dangle or halt.
            return await called.catch((error: unknown) => {
              const code = errorCode(error);
              if (code && TARGET_FAILURE_CODES.has(code))
                throw new Error(error instanceof Error ? error.message : String(error));
              throw error;
            });
          } catch (error) {
            if (isLoadedWorkerPlatformFailure(error)) retire();
            throw error;
          }
        };
        try {
          return await attempt();
        } catch (error) {
          if (!isLoadedWorkerPlatformFailure(error)) throw error;
          const request = method === "fetch" && args[0] instanceof Request ? args[0] : undefined;
          const replayable =
            request && !request.body && (request.method === "GET" || request.method === "HEAD");
          console.warn({
            event: replayable
              ? "workers.platform-failure-retry"
              : "workers.platform-failure-retire",
            namespace: "iterate-context",
            name: iterateContextName,
            method,
            requestMethod: request?.method,
            loaderId,
            message: error.message,
          });
          if (!replayable) throw unavailableNow(error);
          return await attempt().catch((failure: unknown) => {
            throw isLoadedWorkerPlatformFailure(failure) ? unavailableNow(failure) : failure;
          });
        }
        // the cast: an InvokeHandle answers every method name, `fetchAsVisitor` among them
        },
        { takesTheRest: true },
      ) as ReturnType<BuiltInScope["workers"]["get"]>;
    },
  };
}

/** WHO THE PLATFORM HANDS A REQUEST OF TO LOADED CODE, or nobody: the visitor of the Request
 *  of the ingress row's target (the call has `Caller.serveToken`), or the one that
 *  `fetchAsVisitor` read off the platform's signed word. Never the caller of any other `fetch`:
 *  a member's script that fetches a worker gives that worker none of the member's reach. The
 *  worker gets, as props beside its own reach, for `VISITOR_OF_REQUEST_MS`: a member's own reach
 *  (iterate/sdk `getMemberItx`), and anyone signed in their view of one context, which the app
 *  names (`getPersonItx`). Another mind that asks, and nobody signed in, get neither. */
function visitorOfHandedFetch(
  visitor: Pick<Caller, "principal" | "grant" | "person"> | undefined,
  request: Request,
  now: number,
): { member?: MemberOfRequest; person?: PersonOfRequest } {
  if (!visitor) return {};
  const { principal, grant, person } = visitor;
  const appPage = new URL(request.url).hostname;
  const endsAt = now + VISITOR_OF_REQUEST_MS;
  return {
    ...(principal && {
      member: { principal, ...(grant && { grant }), ...(person && { person }), appPage, endsAt },
    }),
    ...(person && {
      person: { principal, ...(grant && { grant }), person, appPage, endsAt },
    }),
  };
}
/** WHO THE PLATFORM HANDS A METHOD CALL OF TO LOADED CODE (`workers.get(spec).<method>()`, so
 *  `itx.<app>.<method>()`), or nobody: the member whose own session or page made this very call,
 *  as the kernel's own record of the caller says (on-behalf-of.ts `askerOf`), with their reach and
 *  no more, for `VISITOR_OF_REQUEST_MS`. Never a person whom only the call's cause names: loaded
 *  code hands its cause on, so a script's, a facet's or another app's own call hands nobody. A
 *  call through a member's handle that loaded code was handed hands that member on, to an end no
 *  later than the handle's. A person's view reaches no worker but through a facet's code, so a
 *  guest hands nobody either. A stored row's target (a delivery, the ingress row) hands nobody:
 *  the row chose the call. */
export function memberOfWorkerCall(
  caller: Caller,
  now: number,
): { member?: MemberOfRequest; person?: PersonOfRequest } {
  const { principal, grant, person, via, runsRow, memberEndsAt } = caller;
  if (!principal || runsRow) return {};
  const appPage = via?.appPage;
  const endsAt = Math.min(now + VISITOR_OF_REQUEST_MS, memberEndsAt ?? Infinity);
  const member = { principal, ...(grant && { grant }), ...(person && { person }), endsAt };
  return {
    member: { ...member, ...(appPage && { appPage }) },
    ...(person && appPage && { person: { ...member, person, appPage } }),
  };
}
type VisitorOfRequest = { member: MemberOfRequest } | { person: PersonOfRequest };
// A request's answer, a stream's too, is made in this time: the reach must not outlast it by much,
// as code may keep the prop past its request.
const VISITOR_OF_REQUEST_MS = 5 * 60_000;

/** The signed visitor for the Request of the ingress row's target (`Caller.serveToken` is set
 *  there alone), or none: a host with no signing key hands over no visitor. */
async function visitorTokenOfHandoff(caller: Caller): Promise<string | undefined> {
  const { signingSecret } = itxHost();
  if (!caller.serveToken || !signingSecret) return undefined;
  return visitorToken(caller, await signingSecret(), Date.now());
}

/** WHO A WORKER IS TOLD VISITS, in `workers.get(spec).fetchAsVisitor(request)`: the visitor of the
 *  request that the platform handed to the config, read from the platform's own signed word on
 *  `request` (./rpc-stubs.ts `visitorToken`), never from a header that code wrote. The loaded
 *  worker's guards (iterate/sdk `auth`) then answer as the config's do. THE MIND'S PUBLISHED
 *  CONFIG ALONE CALLS IT (`Caller.config`): the Worker that the config pointer names, and a worker
 *  loaded from the config's own source by its name, whatever its `mainModule` (`vouched` above:
 *  the same code that members published). A script, and a worker of any other source, is refused,
 *  so a token that such code came by names nobody to anyone. It gives the worker no reach: its
 *  `env.ITX` is what the loader gave it, and the Request carries no handoff token, so its answer
 *  asks the platform for nothing. */
async function visitorOfFetchAsVisitor(callArgs: unknown[], caller: Caller): Promise<Caller> {
  const verb = "workers.get(spec).fetchAsVisitor(request)";
  if (!caller.config)
    throw codedError("FORBIDDEN", `${verb}: only the mind's published config calls it`);
  const [request, ...more] = callArgs;
  if (!(request instanceof Request) || more.length > 0)
    throw codedError(
      "INVALID_INPUT",
      `${verb}: one Request, made from the one that the platform handed to the config's fetch`,
    );
  const { signingSecret } = itxHost();
  if (!signingSecret) throw codedError("UNAVAILABLE", `${verb}: this host signs no visitor`);
  const token = request.headers.get(ITERATE_VISITOR_HEADER);
  // the platform signs the visitor for the ingress row's target alone (`visitorTokenOfHandoff`)
  if (token === null)
    throw codedError(
      "FORBIDDEN",
      `${verb}: the Request holds no ${ITERATE_VISITOR_HEADER}. The platform signs one on the Request that its ingress hands to the config, and on no other: a request that reached the config by a fetch route or from other loaded code has none, and neither has a Request made without the headers of the one that the config's fetch got`,
    );
  const visitor = await visitorOfToken(token, await signingSecret(), Date.now());
  if (!visitor)
    throw codedError(
      "FORBIDDEN",
      `${verb}: the ${ITERATE_VISITOR_HEADER} of the Request is not the platform's, or has ended: keep the headers of the Request that the config's fetch got, and call at once`,
    );
  return visitor;
}

// Delivery authority is read per call, never the one `caller` carried: the delivery loop evaluates
// a target without it and reuses the handle. The context is acquired per call: a stub replays a reset.
export function callContext(
  contextOf: () => Pick<ReachableContext, "fetch" | "invoke">,
  expression: ItxExpression,
  args: unknown[],
  caller: Caller,
  path: string,
  delivery?: () => string | undefined,
): Promise<unknown> {
  const { delivery: _made, ...made } = caller;
  const callerNow = (): Caller => {
    const now = delivery?.();
    return now ? { ...made, delivery: now } : made;
  };
  const terminalFetch = terminalFetchOf(expression, args);
  // a request carries no table version: its caller reads the table, and routes by that
  if (terminalFetch && caller.ifTable) return Promise.reject(new StaleTable());
  if (terminalFetch) {
    const headers = new Headers(terminalFetch.request.headers);
    stampCallerHeaders(headers, made);
    headers.set(ITX_EXPRESSION_FETCH_HEADER, encodeFetchExpression(terminalFetch.steps));
    // The body is read here, not by workerd's pump into the context. A Request that came over
    // Workers RPC brings its body as a stream that the caller's side writes and then ends; a body
    // of known length reads as whole before that end arrives. With the pump, the caller's write
    // is done only when the context has taken the bytes, so its end can arrive after the context
    // answered and the caller released its stubs: workerd then ends this invocation as "code had
    // hung", though the caller has its answer.
    const request = new Request(requestWithOwnedBody(terminalFetch.request, `fetch of ${path}`), {
      headers,
    });
    return retryPlatformFailures(() => contextOf().fetch(request), {
      area: "cd",
      schedule: ONCE_NOW,
      idempotent:
        !request.body &&
        (request.method === "GET" || request.method === "HEAD") &&
        !request.headers.has("upgrade"),
      kind: failureKind,
      describe: () => ({ name: "fetch", path }),
    });
  }
  // A call of the handle that the call answered is a new call: an approved act's text is for the
  // one call that it arrives with (`Caller.approvedAct`), and does not go with the next. Nor do
  // the gate's rules that the call brought (`Caller.verbRules`), nor the table version by which
  // the call was routed (`Caller.ifTable`).
  const {
    approvedAct: _spent,
    verbRules: _read,
    ifTable: _routedBy,
    ...afterTheCall
  } = made;
  return Promise.resolve(contextOf().invoke(expression, args, callerNow())).then((result) =>
    materializeItxHandleReference(result, (handleExpression) => {
      const now = delivery?.();
      return contextOf().invoke(
        handleExpression,
        [],
        now ? { ...afterTheCall, delivery: now } : afterTheCall,
      );
    }),
  );
}
