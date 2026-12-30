import { codedError, errorCode, jsonEqual } from "iterate/lib";
import { ITERATE_VISITOR_HEADER } from "iterate/mind-ingress";
import { isMindControlPlaneHostname, isMindId } from "iterate/signed";
import * as v from "valibot";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import type { Principal } from "iterate/principal";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import {
  normalizedItxExpression,
  print,
  type ItxExpression,
  type ItxExpressionInput,
  type InvokeHandle,
} from "iterate/expression";
import type {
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
import { DurableObjectNameCodec } from "./paths.ts";
import { FacetHandle, LookupHandle, RpcStubHandle, materializeItxHandleReference } from "./dispatch.ts";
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
import { refuseMoreArguments } from "./itx-expression-rewriting.ts";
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

export interface BuiltInScope {
  builtins: Omit<BuiltInScope, "builtins">;
  whoami(): Promise<{
    path: string;
    mindId?: string;
    mindSlug?: string;
    principal?: { actor: string; email?: string; kind?: Principal["kind"] };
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
    get(rpcStubKey: string): RpcStubHandle;
    lend(rpcStubKey: string): RpcStubLendTicket;
  };
  rewriteRules: IterateContextApi["rewriteRules"];
  contexts: IterateContextApi["contexts"];
  facets: Omit<IterateContextApi["facets"], "get"> & {
    get(name: string, spec?: FacetSpec): FacetHandle;
  };
  subscriptions: IterateContextApi["subscriptions"];
  processors: IterateContextApi["processors"];
  workers: IterateContextApi["workers"];
  run: IterateContextApi["run"];
  pruneSettledRuns: BuildBuiltInsDeps["pruneSettledRuns"];
}

type RootsAreTheSameSet = [Exclude<keyof BuiltInScope, "builtins">] extends [BuiltInRoot]
  ? [BuiltInRoot] extends [Exclude<keyof BuiltInScope, "builtins">]
    ? true
    : never
  : never;
const _rootsAreTheSameSet: RootsAreTheSameSet = true;
void _rootsAreTheSameSet;

function reasonOf(reason: unknown, verb: string): string | undefined {
  const parsed = v.safeParse(v.optional(v.pipe(v.string(), v.maxLength(1000))), reason);
  if (!parsed.success)
    throw codedError("INVALID_INPUT", `${verb}(reason?): a reason is a string of at most 1000 chars`);
  return parsed.output;
}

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
  invoke: (call: ItxExpression) => Promise<unknown>;
  namedWorker: (source: ItxExpressionInput) => Promise<NamedWorker>;
  keyScopeOf: KeyScopeOf;
  context: (path: string) => ReachableContext;
  egress: (request: Request, options?: { signFor?: string }) => Promise<Response>;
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
    pin(name: string, pinned: boolean, keepWarm?: readonly string[]): void;
  };
  abortAfterTheAnswer: (message: string) => void;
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
    heldBy?: string;
    readersNotChecked?: string[];
    dbBytesBefore: number;
    dbBytesAfter: number;
  };
  claimFacetAlarm: (name: string, at: number | null) => void;
  itxEntrypoint: (
    config?: boolean,
    visitor?: VisitorOfRequest,
    loadedByConfig?: boolean,
  ) => Fetcher;
  itx: LibraryItx;
  run: BuiltInScope["run"];
  connections?: object;
}

export function buildBuiltIns(deps: BuildBuiltInsDeps): Record<string, unknown> {
  const { path, iterateContextName } = deps;

  const ownContext = () => deps.context(path);
  const withVerifiedOnBehalfOf = async (caller: Caller): Promise<Caller> => {
    if (caller.app && caller.onBehalfOf) return caller;
    const token = caller.cause?.onBehalfOf;
    const { signingSecret } = itxHost();
    const onBehalfOf =
      token && signingSecret
        ? await verifyOnBehalfOf(token, await signingSecret(), Date.now())
        : undefined;
    return { ...caller, onBehalfOf };
  };
  const write = async (events: StreamEventInput[], unlessSubscribed?: string) => {
    const caller = deps.caller();
    admitRowsOfCall(caller, events, path);
    refusePlatformIdempotencyKeys(events, caller);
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
    const rows = keyed.map((event) => stampCaller(event, stamped, path));
    // All asynchronous work must precede this check. The owning DO's local
    // append commits and reduces synchronously before waiting for snapshots.
    if (unlessSubscribed !== undefined && deps.subscriptions.get(unlessSubscribed)) return [];
    return ownContext().append(...rows);
  };
  const append = (...events: StreamEventInput[]) => write(events);
  const enableProcessor = async (
    name: string,
    input: Parameters<BuiltInScope["processors"]["enable"]>[1],
    onlyIfAbsent: boolean,
  ) => {
    const spec = isRepoFacetRef(input)
      ? await facetSpecFromRepo(input, (call) => deps.invokeAs(deps.caller(), call))
      : input;
    const firstPartyClassName = firstPartyFacetClassOf(name);
    const { personAppends, ...given } = (spec ?? {}) as FacetSpec & {
      consumes?: string[];
      personAppends?: PersonAppendRule[];
    };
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
    const row = deps.subscriptions.get(name);
    const { restarts: _restarts, ...existing } = row?.hostedFacet ?? { restarts: 0 };
    const requested = firstPartyClassName
      ? { name, className: firstPartyClassName }
      : hostedFacetMarkerOf({ name, ...facetSpecOf(loaded!) });
    if (
      jsonEqual(existing, requested) &&
      jsonEqual(row?.consumes ?? null, consumes || null) &&
      jsonEqual(row?.personAppends ?? null, personAppends || null)
    )
      return false;
    const event: StreamEventInput = {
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
    };
    const committed = await write([event], onlyIfAbsent ? name : undefined);
    return committed.length > 0;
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
        const parsed = v.safeParse(
          FetchRouteConfiguredPayload,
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
        if (!parsed.success) throw refusal(v.summarize(parsed.issues));
        const payload = parsed.output;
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
    appendOffsets: async (...events) => {
      const appended = await deps.invokeAs(deps.caller(), ["itx", ["append", ...events]]);
      return (appended as StreamEvent[]).map(({ offset }) => offset);
    },
    abort: async (reasonInput) => {
      const reason = reasonOf(reasonInput, "itx.abort");
      const { path: callerPath, app } = deps.caller();
      const [aborted] = await append({
        type: "events.iterate.com/itx/aborted",
        payload: { reason, callerPath, app },
      });
      deps.abortAfterTheAnswer(
        `itx.abort() reset the context ${path}${reason ? `: ${reason}` : ""}`,
      );
      return aborted;
    },
    newVersion: async (reasonInput) => {
      const reason = reasonOf(reasonInput, "itx.newVersion");
      const { source } = stampCaller({}, await withVerifiedOnBehalfOf(deps.caller()), path);
      return deps.startNewVersion(reason, source);
    },
    pruneSettledRuns: (input) => {
      refusePruneBy(deps.caller(), path);
      return deps.pruneSettledRuns(input);
    },
    schedules: {
      ...deps.schedules,
      get: (key) => deps.schedules.get(v.parse(ScheduleKey, key)),
      set: async (input, options) => {
        const { key, when, events } = v.parse(ScheduledAppendInput, input);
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
        return v.parse(ScheduleReceipt, {
          key: definition.payload?.key,
          scheduledAtOffset: definition.offset,
        });
      },
      cancel: (schedule) => {
        const receipt = v.safeParse(ScheduleReceipt, schedule);
        return append({
          type: "events.iterate.com/itx/schedule-cancelled",
          payload: receipt.success
            ? { key: receipt.output.key, ifScheduledAtOffset: receipt.output.scheduledAtOffset }
            : { key: v.parse(ScheduleKey, schedule) },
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
      pin: async (name, pinned, keepWarm) => {
        deps.facets.pin(name, pinned, keepWarm);
      },
    },
    subscriptions: deps.subscriptions,
    processors: {
      enable: async (name, input) => {
        await enableProcessor(name, input, false);
        return { name };
      },
      enableIfAbsent: async (name, input) => {
        if (!isRepoFacetRef(input))
          throw codedError("INVALID_INPUT", "processors.enableIfAbsent requires a repo facet");
        // A private installation can outlive access to its source repo.
        if (deps.subscriptions.get(name)) return { name, enabled: false };
        return { name, enabled: await enableProcessor(name, input, true) };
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
      list: async (options) =>
        contexts()
          .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
          .listContexts(options || {}),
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
      // a person's session has no principal of its own: it is the person it acts for, as the
      // stamp of what it writes names them (caller.ts `stampCaller`, `source.onBehalfOf`)
      const caller = deps.caller();
      const principal = caller.principal ?? caller.onBehalfOf?.principal;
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
            // oxlint-disable-next-line iterate/simple-truthiness-check -- the wire view: an absent optional field must stay ABSENT
            ...(principal.kind && { kind: principal.kind }),
          },
          pageName: pageNameOf(principal),
        }),
      };
    },
  };
}

type PortableBuiltInsDeps = Pick<
  BuildBuiltInsDeps,
  "path" | "context" | "egress" | "afterTheAnswer" | "caller" | "invokeAs" | "itx" | "run" | "connections"
>;

export function buildPortableBuiltIns(deps: PortableBuiltInsDeps) {
  const { path } = deps;
  const hostRoots = Object.entries(itxHost().roots || {}).flatMap(([name, root]) => {
    const value = root.build(deps);
    return value === undefined ? [] : [[name, value] as const];
  });
  return {
    ...Object.fromEntries(hostRoots),
    cd: (contextPath: string) => {
      const made = deps.caller();
      return new LookupHandle((steps) => {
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
      const caller = deps.caller();
      const sent = deps.egress(request, { signFor });
      const record = (outcome: SignedRequestOutcome) =>
        recordSignedRequest(deps, caller, request, signFor, outcome);
      deps.afterTheAnswer(
        sent.then(
          (answer) => record({ status: answer.status }),
          (error: unknown) =>
            errorCode(error) === "LOOP_LIMIT" ? undefined : record({ threw: thrownOf(error) }),
        ),
      );
      return sent;
    },
    run: (script, options, ...more: unknown[]) => {
      refuseMoreArguments("itx.run(script, options?)", more);
      return deps.run(script, options);
    },
  } satisfies Pick<BuiltInScope, "cd" | "fetch" | "run">;
}

function signedFetchOptionsOf(more: unknown[]): string | undefined {
  if (more.length === 0 || (more.length === 1 && more[0] === undefined)) return undefined;
  const options = v.safeParse(SignedFetchOptions, more);
  if (!options.success)
    throw codedError(
      "INVALID_INPUT",
      "fetch(request, options?): the method, headers and body go INTO the Request (`new Request(url, { method, headers, body })`); the only option is exactly { signFor: <another mind's id or control-plane hostname> }",
    );
  return options.output[0].signFor;
}
const SignedFetchOptions = v.strictTuple([
  v.strictObject({
    signFor: v.pipe(
      v.string(),
      v.check((mind) => isMindId(mind) || isMindControlPlaneHostname(mind)),
    ),
  }),
]);

function recordSignedRequest(
  deps: Pick<PortableBuiltInsDeps, "path" | "context">,
  caller: Caller,
  request: Request,
  peer: string,
  outcome: SignedRequestOutcome,
): Promise<unknown> {
  const { path: callerPath, principal, app, cause, grant, via, onBehalfOf } = caller;
  const url = new URL(request.url);
  const asPlatform: Caller = {
    principal,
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
  "narrowMind",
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
  "openPerson",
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
  vouched?: boolean;
  byConfigRow?: boolean;
}): BuiltInScope["workers"] {
  const { path, iterateContextName } = deps;
  return {
    get: (spec: Parameters<BuiltInScope["workers"]["get"]>[0], ...more: unknown[]) => {
      refuseMoreArguments("workers.get(spec)", more);
      return new LookupHandle(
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
          if (method === "openPerson" && !deps.caller().platform)
            throw codedError(
              "FORBIDDEN",
              "workers.get(spec).openPerson: only the platform opens a person session",
            );
        const cause = deps.cause();
        const callerPath = deps.caller().path || path;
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
                visitor ?? (deps.caller().ingressHandoff ? deps.caller() : undefined),
                args[0] as Request,
                Date.now(),
              )
            : memberOfWorkerCall(deps.caller(), Date.now());
        if (method === "deliverEvent" || method === "processEvent")
          await assertDeliveryCaller(
            deps.delivery(),
            `workers.get(spec).${method}`,
            JSON.stringify(args[0]),
          );
        const loader = itxLoader("workers.get");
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
          publishedModule: worker.publishedModule,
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
                ...(spec.className && { export: spec.className }),
                ...(spec.props !== undefined && { props: spec.props }),
                commits: commitsOfSource(worker.source),
              },
            }) as Fetcher & {
              openPerson(person: unknown, personItx: unknown): Promise<unknown>;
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
                : method === "openPerson"
                  ? Reflect.apply(entrypoint.openPerson, entrypoint, args)
                  : entrypoint.callWithCause(
                      cause,
                      methodSteps,
                      callerPath,
                      ...(asker ? [asker] : []),
                    ),
              { steps: methodSteps, callerPath, where: "workers.get", loaderId },
            );
            if (method !== "deliverEvent") return await called;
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
        },
        { takesTheRest: true },
      ) as ReturnType<BuiltInScope["workers"]["get"]>;
    },
  };
}

export function visitorOfHandedFetch(
  visitor: Pick<Caller, "principal" | "grant" | "person" | "memberRequest"> | undefined,
  request: Request,
  now: number,
): { member?: MemberOfRequest } {
  if (!visitor) return {};
  const { principal, grant, person, memberRequest } = visitor;
  const appPage = new URL(request.url).hostname;
  const endsAt = now + VISITOR_OF_REQUEST_MS;
  return {
    ...(principal && {
      member: {
        principal,
        ...(grant && { grant }),
        ...(person && { person }),
        ...(!memberRequest && { appPage }),
        endsAt: memberRequest ? now + RUN_DEADLINE_MS + 60_000 : endsAt,
      },
    }),
  };
}
export function memberOfWorkerCall(
  caller: Caller,
  now: number,
): { member?: MemberOfRequest } {
  const { principal, grant, person, via, runsRow, memberEndsAt } = caller;
  if (!principal || runsRow) return {};
  const appPage = via?.appPage;
  const endsAt = Math.min(now + VISITOR_OF_REQUEST_MS, memberEndsAt ?? Infinity);
  const member = { principal, ...(grant && { grant }), ...(person && { person }), endsAt };
  return {
    member: { ...member, ...(appPage && { appPage }) },
  };
}
type VisitorOfRequest = { member: MemberOfRequest };
export const VISITOR_OF_REQUEST_MS = 5 * 60_000;

async function visitorTokenOfHandoff(caller: Caller): Promise<string | undefined> {
  const { signingSecret } = itxHost();
  if (!caller.ingressHandoff || !signingSecret) return undefined;
  return visitorToken(caller, await signingSecret(), Date.now());
}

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
  if (terminalFetch && caller.ifTable) return Promise.reject(new StaleTable());
  if (terminalFetch) {
    const headers = new Headers(terminalFetch.request.headers);
    stampCallerHeaders(headers, made);
    headers.set(ITX_EXPRESSION_FETCH_HEADER, encodeFetchExpression(terminalFetch.steps));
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
  const {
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
