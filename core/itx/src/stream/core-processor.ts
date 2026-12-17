import { jsonValue } from "iterate/validation";
import * as v from "valibot";
import {
  itxExpressionStepName,
  normalizedItxExpression,
  type ItxExpressionInput,
  parseItxExpressionPrefix,
  type ItxExpression,
  print,
} from "iterate/expression";
import { jsonEqual, resolveContextPath } from "iterate/lib";
import type {
  EventCopiedFrom,
  StreamEvent,
  ReduceArgs,
  StreamEventInput,
} from "iterate/stream/processor";
import type {
  EventCopyTarget,
  FacetSpec,
  PersonAppendRule,
  RewriteRuleConfigured,
  SubscriptionListEntry,
} from "iterate/api";
import { RunEventCatalog, RunRequested } from "iterate/stream/run";
import type { Cause } from "../cause.ts";
import { firstPartyFacetClassOf } from "../first-party-facets.ts";
import {
  FetchRouteConfiguredPayload,
  reduceFetchRouteConfigured,
  type FetchRouteTable,
} from "../fetch-routes.ts";
import {
  builtInRootDescriptions,
  builtInsGetStep,
  implicitRootsAt,
  isBuiltInsRooted,
  normalizeRewriteRuleConfigured,
  refuseSelfLoopRow,
  fixedPointOf,
  type ItxExpressionRewriteRule,
} from "../context/itx-expression-rewriting.ts";
import { contentHashOfWorkerModules, isWorkerModules } from "../context/worker-loader.ts";
import { CoreEventCatalog } from "./core-events.ts";
import { compileEventExpression } from "./event-expressions.ts";
import {
  ScheduledAppendInput,
  ScheduledAppendCancelled,
  ScheduledAppendSettled,
  reduceScheduledAppends,
  type ScheduledAppend,
} from "./scheduled-appends.ts";

type HostingFacetSpec = {
  name: string;
  source?: unknown;
  className: string;
  cacheKey?: string;
  mainModule?: string;
  shared?: boolean;
};

export function facetSpecFromHostingTarget(
  resolvedTarget: ItxExpression,
): HostingFacetSpec | undefined {
  const getStep = builtInsGetStep(resolvedTarget, "facets");
  if (!getStep) return undefined;
  const firstPartyClassName = firstPartyFacetClassOf(getStep[1]);
  if (getStep.length === 2 && firstPartyClassName)
    return { name: getStep[1], className: firstPartyClassName };
  if (getStep.length >= 3 && typeof getStep[2] === "object" && getStep[2] !== null)
    return { name: getStep[1], ...facetSpecOf(getStep[2] as FacetSpec) };
  return undefined;
}

export const facetSpecOf = ({
  source,
  cacheKey,
  className,
  mainModule,
  shared,
}: FacetSpec): FacetSpec => ({
  source,
  // oxlint-disable-next-line iterate/simple-truthiness-check -- the kv memo, the hosting event and JSON.stringify compares all see this shape: an absent cacheKey must stay absent
  ...(cacheKey !== undefined && { cacheKey }),
  className,
  // oxlint-disable-next-line iterate/simple-truthiness-check -- as cacheKey: an absent mainModule stays absent in the canonical shape
  ...(mainModule !== undefined && { mainModule }),
  ...(shared === true && { shared: true }),
});

// A row is named by what it would run: its source, inline files by their content hash (a row keeps
// no copy of them), so a changed source under one cacheKey is a changed row.
export function hostedFacetMarkerOf(
  spec: HostingFacetSpec,
): NonNullable<Subscription["hostedFacet"]> {
  const { source, ...marker } = spec;
  if (source === undefined) return marker;
  return { ...marker, source: isWorkerModules(source) ? contentHashOfWorkerModules(source) : source };
}

function resolveThroughState(state: CoreState, target: ItxExpression): ItxExpression | undefined {
  return fixedPointOf(
    () => Object.values(state.itxExpressionRewriteRules),
    target,
    implicitRootsAt(state.path || "/"),
  );
}

// Committed state only: a committed table and a row's target are never mutated (a batch drafts a
// copy, `draftOf`), so identity is a safe cache key. Never call it inside a reduce.
function resolveThroughCommittedState(
  state: CoreState,
  target: ItxExpression,
): ItxExpression | undefined {
  const rules = state.itxExpressionRewriteRules;
  const roots = implicitRootsAt(state.path || "/");
  const known = committedFixedPoints.get(target);
  if (known?.rules === rules && known.roots === roots) return known.fixedPoint;
  const fixedPoint = resolveThroughState(state, target);
  committedFixedPoints.set(target, { rules, roots, fixedPoint });
  return fixedPoint;
}
const committedFixedPoints = new WeakMap<
  ItxExpression,
  { rules: object; roots: ReadonlySet<string>; fixedPoint: ItxExpression | undefined }
>();

function elideHostedFacetSource(
  target: ItxExpression,
  resolvedTarget: ItxExpression | undefined,
): {
  target: ItxExpression;
  hostedFacet?: Subscription["hostedFacet"];
} {
  const spec = resolvedTarget && facetSpecFromHostingTarget(resolvedTarget);
  if (!spec) return { target };
  const hostedFacet = hostedFacetMarkerOf(spec);
  const specStepIndex = target.findIndex(
    (step) =>
      Array.isArray(step) &&
      step[0] === "get" &&
      step.length >= 3 &&
      typeof step[1] === "string" &&
      typeof step[2] === "object" &&
      step[2] !== null &&
      "className" in (step[2] as object),
  );
  return {
    target:
      specStepIndex === -1
        ? target
        : [
            ...target.slice(0, specStepIndex),
            ["get", (target[specStepIndex] as [string, string])[1]],
            ...target.slice(specStepIndex + 1),
          ],
    hostedFacet,
  };
}

export function targetOwnsProgress(state: CoreState, row: Subscription): boolean {
  const resolved = resolveThroughCommittedState(state, row.target);
  if (!resolved) return false;
  return !!(builtInsGetStep(resolved, "facets") || builtInsGetStep(resolved, "rpcStubs"));
}

export function targetIsLentCallback(state: CoreState, row: Subscription): boolean {
  const resolved = resolveThroughCommittedState(state, row.target);
  return !!resolved && !!builtInsGetStep(resolved, "rpcStubs");
}

export function targetIsAnotherService(state: CoreState, row: Subscription): boolean {
  const resolved = resolveThroughCommittedState(state, row.target);
  return (
    resolved?.[1] === "builtins" &&
    (resolved[2] === "webhooks" || resolved[2] === "platformHook" || resolved[2] === "minds")
  );
}

// A committed processor can be addressed through a rewrite. Check its
// actual destination including the method, without resolving other rows.
export function directlyPushesFacet(state: CoreState, row: Subscription, name: string): boolean {
  const resolved = resolveThroughCommittedState(state, row.target);
  return jsonEqual(resolved, ["itx", "builtins", "facets", ["get", name], "processEventBatch"]);
}

export function rowsPushingFacet(state: CoreState, facetName: string) {
  return Object.entries(state.subscriptions)
    .filter(([, row]) => {
      if (row.halted || row.target.length <= 2 || row.target.at(-1) !== "processEventBatch")
        return false;
      const head = resolveThroughState(state, row.target.slice(0, -1));
      return head?.length === 4 && builtInsGetStep(head, "facets")?.[1] === facetName;
    })
    .map(([name]) => name);
}

type DraftTables = WeakSet<object> | undefined;
function draftOf<Table extends object>(table: Table, draftTables: DraftTables): Table {
  if (draftTables?.has(table)) return table;
  const draft = { ...table };
  draftTables?.add(draft);
  return draft;
}

function withHostedFacetMarkersFollowingRules(
  state: CoreState,
  draftTables: DraftTables,
): CoreState {
  let subscriptions: CoreState["subscriptions"] | undefined;
  for (const [name, row] of Object.entries(state.subscriptions)) {
    if (isBuiltInsRooted(row.target)) continue;
    const resolved = resolveThroughState(state, row.target);
    if (!resolved) continue;
    const spec = facetSpecFromHostingTarget(resolved);
    let next: Subscription["hostedFacet"];
    if (spec) next = hostedFacetMarkerOf(spec);
    else if (builtInsGetStep(resolved, "facets")?.[1] === row.hostedFacet?.name) {
      next = row.hostedFacet; // an address of the facet it is marked with: its own spec was elided
    }
    if (jsonEqual(next || null, row.hostedFacet || null)) continue;
    subscriptions ||= draftOf(state.subscriptions, draftTables);
    const { hostedFacet: _previous, ...rest } = row;
    subscriptions[name] = next ? { ...rest, hostedFacet: next } : rest;
  }
  return subscriptions ? { ...state, subscriptions } : state;
}

export type Subscription = {
  target: ItxExpression;
  consumes?: string[];
  configuredAtOffset: number;
  afterOffset?: number;
  ordered?: false;
  copy?: EventCopyTarget;
  filter?: string;
  hostedFacet?: {
    name: string;
    className: string;
    cacheKey?: string;
    mainModule?: string;
    source?: unknown;
    shared?: boolean;
  };
  halted?: { afterOffset: number; attempts: number; error?: string };
  resumed?: { afterOffset?: number; offset?: number; atOffset: number };
  heldBy?: SubscriptionListEntry["heldBy"];
  personAppends?: PersonAppendRule[];
};

export type CoreState = {
  path?: string;
  createdAt?: string;
  version?: number;
  versionStartedAtOffset?: number;
  incarnation?: number;
  contextAbortedOffset?: number;
  wokenAfterContextAbortedOffset?: number;
  paused: { reason: string } | null;
  itxExpressionRewriteRules: Record<string, ItxExpressionRewriteRule>;
  snapshotVersion: number;
  subscriptions: Record<string, Subscription>;
  ingressTarget: ItxExpression | null;
  fetchRoutes: FetchRouteTable;
  schedules: Record<string, ScheduledAppend>;
  scriptRuns: Record<number, { requestedAt: string; cause?: Cause }>;
};

const SUBSCRIPTION_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
function parseSubscriptionName(name: string): string {
  // oxlint-disable-next-line iterate/simple-truthiness-check -- runtime validation of a name carried in an untrusted event payload (the `: string` type is a claim); the typeof guards the pattern test and prototype-pollution check below
  if (typeof name !== "string" || !SUBSCRIPTION_NAME_PATTERN.test(name) || name in Object.prototype)
    throw new Error(
      `a subscription name is one segment: [A-Za-z0-9_-]+, never a key of Object.prototype (got ${JSON.stringify(name)})`,
    );
  if (name === CoreContract.slug)
    throw new Error(
      `"${CoreContract.slug}" is reserved as a subscription name: it is the core reduce, never a configurable subscription`,
    );
  return name;
}

export const CoreContract = {
  slug: "core",
  version: "19.0.0",
  events: { ...CoreEventCatalog.events, ...RunEventCatalog.events },
  initialState: (): CoreState => ({
    paused: null,
    itxExpressionRewriteRules: {},
    snapshotVersion: 0,
    subscriptions: {},
    ingressTarget: null,
    fetchRoutes: {},
    schedules: {},
    scriptRuns: {},
  }),
};

export function reduceCoreEventBatch(
  events: StreamEvent[],
  state: CoreState,
  onError: (error: unknown, event: StreamEvent) => void,
): CoreState {
  const draftTables = new WeakSet<object>();
  for (const event of events) {
    try {
      state = reduceCoreEvent({ event, state }, draftTables) ?? state;
    } catch (error) {
      onError(error, event);
    }
  }
  return state;
}

export function subscriptionRowFromEvent(state: CoreState, event: StreamEvent): Subscription | undefined {
  const payload = (event.payload || {}) as Record<string, unknown>;
  if (payload.target === null) return undefined;
  const name = payload.name as string;
  const consumes = payload.consumes as string[] | undefined;
  const afterOffset = payload.afterOffset as number | undefined;
  const ordered = payload.ordered as false | undefined;
  const copyTarget = v.safeParse(CopyTarget, payload.target);
  const copy = copyTarget.success ? copyTarget.output : undefined;
  const filter = payload.filter as string | undefined;
  const personAppends = payload.personAppends as PersonAppendRule[] | undefined;
  const configuredTarget: ItxExpression = copy
    ? ["itx", ["cd", copy.path]]
    : normalizedItxExpression(payload.target as ItxExpressionInput);
  const { target, hostedFacet } = elideHostedFacetSource(
    configuredTarget,
    resolveThroughState(state, configuredTarget),
  );
  const { principal, onBehalfOf } = event.source;
  const personsView = onBehalfOf && !onBehalfOf.run && !onBehalfOf.call ? onBehalfOf : undefined;
  const lender = principal ? event.source : personsView;
  const heldBy =
    lender?.principal &&
    jsonEqual(configuredTarget, ["itx", "builtins", "rpcStubs", ["get", `subscription:${name}`]])
      ? {
          principal: lender.principal,
          // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
          ...(lender.via && { via: lender.via }),
        }
      : undefined;
  return {
    target,
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(consumes && { consumes }),
    configuredAtOffset: event.offset,
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(afterOffset !== undefined && { afterOffset }),
    ...(ordered === false && { ordered }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(copy && { copy }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(filter && { filter }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(hostedFacet && { hostedFacet }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(heldBy && { heldBy }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- canonical subscription row (serialized to the JSON checkpoint, compared with jsonEqual which counts keys): an absent optional field must stay absent, not `field: undefined`
    ...(personAppends && { personAppends }),
  };
}

function reduceCoreEvent(
  { event, state }: ReduceArgs<CoreState>,
  draftTables?: DraftTables,
): CoreState | undefined {
  if (event.ephemeral) return undefined;
  const payload = (event.payload || {}) as Record<string, unknown>;
  const withSubscription = (name: string, row: Subscription | undefined): CoreState => {
    const subscriptions = draftOf(state.subscriptions, draftTables);
    if (row) subscriptions[name] = row;
    else delete subscriptions[name];
    return { ...state, subscriptions };
  };
  switch (event.type) {
    case "events.iterate.com/itx/ingress-configured": {
      const target = payload.target as ItxExpression | null;
      return jsonEqual(state.ingressTarget, target)
        ? undefined
        : { ...state, ingressTarget: target, snapshotVersion: event.offset };
    }
    case "events.iterate.com/itx/fetch-route-configured": {
      const fetchRoutes = reduceFetchRouteConfigured(state.fetchRoutes, event, (table) =>
        draftOf(table, draftTables),
      );
      return fetchRoutes && { ...state, fetchRoutes, snapshotVersion: event.offset };
    }
    case "events.iterate.com/itx/schedule-set":
    case "events.iterate.com/itx/schedule-cancelled":
    case "events.iterate.com/itx/schedule-fired":
    case "events.iterate.com/itx/schedule-failed": {
      const schedules = reduceScheduledAppends(state.schedules, event);
      return schedules === state.schedules ? undefined : { ...state, schedules };
    }
    case "events.iterate.com/itx/run-requested": {
      if (state.scriptRuns[event.offset]) return undefined;
      const scriptRuns = draftOf(state.scriptRuns, draftTables);
      scriptRuns[event.offset] = { requestedAt: event.createdAt, cause: event.source?.cause };
      return { ...state, scriptRuns };
    }
    case "events.iterate.com/itx/run-settled": {
      const requestOffset = payload.requestOffset as number;
      if (!state.scriptRuns[requestOffset]) return undefined; // settled twice, or never requested
      const scriptRuns = draftOf(state.scriptRuns, draftTables);
      delete scriptRuns[requestOffset];
      return { ...state, scriptRuns };
    }
    case "events.iterate.com/itx/created": {
      const version = payload.version;
      if (typeof version === "number" && version > 1) {
        const rules = state.itxExpressionRewriteRules;
        const jailed = !!rules.itx && !rules.itx.target;
        const ownVerbs = implicitRootsAt(payload.path as string);
        const holds = Object.fromEntries(
          Object.entries(rules).filter(([, rule]) => {
            const verb = rule.match.length > 1 ? itxExpressionStepName(rule.match[1]!) : undefined;
            return !rule.target || (!jailed && !!verb && ownVerbs.has(verb));
          }),
        );
        return {
          ...CoreContract.initialState(),
          path: payload.path as string,
          createdAt: event.createdAt,
          incarnation: state.incarnation,
          version,
          versionStartedAtOffset: event.offset,
          snapshotVersion: event.offset,
          itxExpressionRewriteRules: holds,
          contextAbortedOffset: event.offset,
        };
      }
      return {
        ...state,
        path: payload.path as string,
        createdAt: event.createdAt,
      };
    }
    case "events.iterate.com/itx/woken":
      return {
        ...state,
        incarnation: payload.incarnation as number,
        wokenAfterContextAbortedOffset: state.contextAbortedOffset,
        contextAbortedOffset: undefined,
      };
    case "events.iterate.com/itx/aborted":
      return { ...state, contextAbortedOffset: event.offset };
    case "events.iterate.com/itx/paused":
      return { ...state, paused: { reason: (payload.reason as string | undefined) ?? "paused" } };
    case "events.iterate.com/itx/resumed":
      return { ...state, paused: null };

    case "events.iterate.com/itx/rewrite-rule-configured": {
      const matchPrefix = parseItxExpressionPrefix(payload.match as ItxExpressionInput);
      const matchString = print(matchPrefix);
      const existing = state.itxExpressionRewriteRules[matchString];
      const implicitRoots = implicitRootsAt(event.path);
      const withRule = (rule: ItxExpressionRewriteRule | undefined): CoreState => {
        const rules = draftOf(state.itxExpressionRewriteRules, draftTables);
        if (rule) rules[matchString] = rule; // a match string is `itx…`, never a prototype key
        else delete rules[matchString];
        return withHostedFacetMarkersFollowingRules(
          { ...state, itxExpressionRewriteRules: rules, snapshotVersion: event.offset },
          draftTables,
        );
      };
      if ("ifTarget" in payload)
        return existing && jsonEqual(existing.target, payload.ifTarget)
          ? withRule(undefined)
          : undefined;
      const description =
        typeof payload.description === "string" ? { description: payload.description } : {};
      if (payload.target === null) {
        const root = matchPrefix.length === 1 ? undefined : itxExpressionStepName(matchPrefix[1]);
        const answeredBeneath =
          matchPrefix.length === 1 ||
          (!!root && implicitRoots.has(root)) ||
          Object.values(state.itxExpressionRewriteRules).some(
            (row) =>
              !!row.target &&
              row.match.length < matchPrefix.length &&
              row.match.every((step, i) => jsonEqual(step, matchPrefix[i])),
          );
        if (!answeredBeneath) return existing ? withRule(undefined) : undefined;
        if (existing && !existing.target && jsonEqual(existing.description, payload.description))
          return undefined;
        return withRule({ match: matchPrefix, target: null, ...description });
      }
      const target = normalizedItxExpression(payload.target as ItxExpressionInput, { holes: true });
      const wall =
        matchPrefix.length > 1 && state.itxExpressionRewriteRules["itx"]?.target === null;
      const isImplicitRow =
        matchPrefix.length === 1
          ? implicitRoots.size === Object.keys(builtInRootDescriptions()).length
          : matchPrefix.length === 2 &&
            typeof matchPrefix[1] === "string" &&
            implicitRoots.has(matchPrefix[1]);
      if (!wall && isImplicitRow && jsonEqual(target, ["itx", "builtins", ...matchPrefix.slice(1)]))
        return existing ? withRule(undefined) : undefined;
      const typescript = typeof payload.typescript === "string" ? payload.typescript : undefined;
      const lentBy = typeof payload.lentBy === "string" ? { lentBy: payload.lentBy } : {};
      const byConfig = event.source.config === true ? { byConfig: true as const } : {};
      if (
        existing &&
        jsonEqual(existing.target, target) &&
        existing.description === description.description &&
        existing.typescript === typescript &&
        existing.lentBy === lentBy.lentBy &&
        existing.byConfig === byConfig.byConfig
      )
        return undefined;
      return withRule({ match: matchPrefix, target, ...description, ...(typescript && { typescript }), ...lentBy, ...byConfig });
    }

    case "events.iterate.com/itx/subscription-configured": {
      const name = payload.name as string;
      const previous = state.subscriptions[name];
      if (payload.target === null) {
        if (
          "ifConfiguredAtOffset" in payload &&
          previous?.configuredAtOffset !== payload.ifConfiguredAtOffset
        )
          return undefined;
        if (!previous) return undefined;
        return withSubscription(name, undefined);
      }
      const row = subscriptionRowFromEvent(state, event);
      return withSubscription(name, row);
    }
    case "events.iterate.com/itx/subscription-delivery-halted": {
      const row = state.subscriptions[payload.name as string];
      if (!row) return undefined;
      return withSubscription(payload.name as string, {
        ...row,
        halted: {
          afterOffset: payload.afterOffset as number,
          attempts: payload.attempts as number,
          ...(payload.error !== undefined && { error: payload.error as string }),
        },
      });
    }
    case "events.iterate.com/itx/subscription-delivery-resumed": {
      const row = state.subscriptions[payload.name as string];
      if (!row) return undefined;
      const { halted: _cleared, ...kept } = row;
      return withSubscription(payload.name as string, {
        ...kept,
        resumed: {
          ...(payload.afterOffset !== undefined && {
            afterOffset: payload.afterOffset as number,
          }),
          ...(payload.offset !== undefined && { offset: payload.offset as number }),
          atOffset: event.offset,
        },
      });
    }
    default:
      return undefined;
  }
}

export type EventCopy = Pick<StreamEvent, "type" | "payload" | "metadata"> & {
  copiedFrom: EventCopiedFrom;
};

const CopyTarget = v.strictObject({
  type: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.check((type) => !type.startsWith("events.iterate.com/itx/"), "a copy is never an `itx/*` event"),
    ),
  ),
  payload: v.optional(v.pipe(v.string("a copy's `payload` is a JSONata expression"), v.minLength(1))),
  path: v.pipe(v.string(), v.startsWith("/", "a copy's path is absolute")),
}) satisfies v.GenericSchema<unknown, EventCopyTarget>;
const FilterExpression = v.optional(
  v.pipe(v.string("a subscription's `filter` is a JSONata expression"), v.minLength(1)),
);

const PersonAppendType = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(200),
  v.check((type) => !type.startsWith("events.iterate.com/itx/"), "a person appends no `itx/*` event"),
);

export const PersonAppendRuleSchema = v.union([
  PersonAppendType,
  v.strictObject({
    type: PersonAppendType,
    payload: v.pipe(
      v.record(v.string(), jsonValue),
      v.check(
        (value) => JSON.stringify(value).length <= 2_000,
        "a personAppends payload match is at most 2000 characters of JSON",
      ),
    ),
  }),
]);

export const PersonAppends = v.optional(
  v.pipe(
    v.array(
      PersonAppendRuleSchema,
      "a row's `personAppends` is a list of event types or `{ type, payload }` rules",
    ),
    v.maxLength(50),
  ),
);

function normalizeSubscriptionConfigured(input: {
  name: string;
  target: ItxExpressionInput | EventCopyTarget | null;
  consumes?: string[];
  afterOffset?: number;
  ordered?: boolean;
  filter?: string;
  personAppends?: PersonAppendRule[];
  ifConfiguredAtOffset?: number;
}): Record<string, unknown> {
  const name = parseSubscriptionName(input.name);
  const { afterOffset } = input;
  if (afterOffset !== undefined && !(Number.isInteger(afterOffset) && afterOffset >= 0))
    throw new Error(
      `a subscription's afterOffset is a non-negative integer offset (got ${JSON.stringify(afterOffset)})`,
    );
  const ordered = v.parse(
    v.optional(v.boolean("a subscription's `ordered` is a boolean: false for fan-out delivery")),
    input.ordered,
  );
  // oxlint-disable-next-line iterate/simple-truthiness-check -- a missing key (undefined) is a caller's mistake; null removes the row
  if (input.target === undefined)
    throw new Error(
      "a subscription needs a `target`: an itx expression, { path } for a copy, or null to remove the row",
    );
  const copy =
    input.target && typeof input.target === "object" && !Array.isArray(input.target)
      ? v.parse(CopyTarget, input.target)
      : undefined;
  const target: ItxExpression | EventCopyTarget | null = copy
    ? { ...copy, path: resolveContextPath("/", copy.path) }
    : // oxlint-disable-next-line iterate/simple-truthiness-check -- null removes the row; an empty string must reach the codec, which refuses it
      input.target === null
      ? null
      : normalizedItxExpression(input.target as ItxExpressionInput);
  if (Array.isArray(target) && target[0] !== "itx")
    throw new Error(`a subscription target must be rooted at "itx" (got ${JSON.stringify(print(target))})`);
  const filter = v.parse(FilterExpression, input.filter);
  const personAppends = v.parse(PersonAppends, input.personAppends);
  if (!copy && filter) throw new Error("a subscription's `filter` is for a row with a copy target");
  if (copy && ordered === true) throw new Error("a copy row is `ordered: false`");
  for (const text of [filter, copy?.payload]) if (text) compileEventExpression(text);
  return {
    name,
    target,
    ...(target && input.consumes && { consumes: input.consumes }),
    ...(target && afterOffset !== undefined && { afterOffset }),
    ...(target && (copy || ordered === false) && { ordered: false }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- the stored payload is compared with jsonEqual on an idempotent retry, which counts keys: an absent filter must stay absent
    ...(filter && { filter }),
    ...(target && personAppends && { personAppends }),
    ...(!target &&
      input.ifConfiguredAtOffset !== undefined && {
        ifConfiguredAtOffset: input.ifConfiguredAtOffset,
      }),
  };
}

const IngressConfigured = v.object({
  target: v.nullable(
    v.custom<ItxExpressionInput>((value) => typeof value === "string" || Array.isArray(value)),
  ),
});

function normalizeIngressConfigured(input: unknown): { target: ItxExpression | null } {
  const { target } = v.parse(IngressConfigured, input);
  // oxlint-disable-next-line iterate/simple-truthiness-check -- null disables ingress; an empty expression must be rejected by the codec
  if (target === null) return { target: null };
  const expression = normalizedItxExpression(target);
  if (expression[0] !== "itx") throw new Error("ingress target must be rooted at itx");
  return { target: expression };
}

export const STREAM_RECORD_TYPES = new Set<string>([
  "events.iterate.com/itx/created",
  "events.iterate.com/itx/started-over",
  "events.iterate.com/itx/version-ended",
  "events.iterate.com/itx/woken",
  "events.iterate.com/itx/subscription-delivery-halted",
  "events.iterate.com/itx/subscription-delivery-failed",
  "events.iterate.com/itx/alarm-trace",
  "events.iterate.com/itx/run-settled",
  "events.iterate.com/itx/loop-limit",
  "events.iterate.com/itx/work-failed",
]);

export function normalizeControlEvent(event: StreamEventInput, ownPath: string): StreamEventInput {
  if (STREAM_RECORD_TYPES.has(event.type))
    throw new Error(`${event.type} is the platform's own record: it cannot be appended`);
  if (event.type === "events.iterate.com/itx/paused") {
    v.parse(v.optional(v.strictObject({ reason: v.optional(v.string()) })), event.payload);
    return event;
  }
  if (event.type === "events.iterate.com/itx/resumed") {
    v.parse(v.optional(v.strictObject({})), event.payload);
    return event;
  }
  if (event.type === "events.iterate.com/itx/subscription-delivery-resumed") {
    v.parse(
      v.pipe(
        v.strictObject({
          name: v.pipe(v.string(), v.transform(parseSubscriptionName)),
          afterOffset: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
          offset: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
        }),
        v.check(
          (payload) => payload.afterOffset === undefined || payload.offset === undefined,
          "a resume seeks (afterOffset) or delivers one event again (offset), not both",
        ),
      ),
      event.payload,
    );
    return event;
  }
  if (event.type === "events.iterate.com/itx/ingress-configured") {
    if (event.ephemeral) throw new Error("ingress configuration must be durable");
    return { ...event, payload: normalizeIngressConfigured(event.payload) };
  }
  if (event.type === "events.iterate.com/itx/fetch-route-configured") {
    if (event.ephemeral) throw new Error("a fetch route must be durable");
    return { ...event, payload: v.parse(FetchRouteConfiguredPayload, event.payload) };
  }
  if (String(event.type).startsWith("events.iterate.com/itx/schedule-")) {
    if (event.ephemeral) throw new Error("scheduled append control events must be durable");
    if (event.type === "events.iterate.com/itx/schedule-set") {
      const payload = v.parse(ScheduledAppendInput, event.payload);
      return {
        ...event,
        payload: {
          ...payload,
          events: payload.events.map((scheduled) => normalizeControlEvent(scheduled, ownPath)),
        },
      };
    }
    if (event.type === "events.iterate.com/itx/schedule-cancelled")
      return { ...event, payload: v.parse(ScheduledAppendCancelled, event.payload) };
    if (
      event.type === "events.iterate.com/itx/schedule-fired" ||
      event.type === "events.iterate.com/itx/schedule-failed"
    )
      return { ...event, payload: v.parse(ScheduledAppendSettled, event.payload) };
    throw new Error(`unknown scheduled append control event: ${event.type}`);
  }
  if (event.type === "events.iterate.com/itx/run-requested") {
    if (event.ephemeral)
      throw new Error("a run's request is durable: the scriptRuns table is rebuilt from the log");
    return { ...event, payload: v.parse(RunRequested, event.payload) };
  }
  if (event.type === "events.iterate.com/itx/subscription-configured") {
    const payload = normalizeSubscriptionConfigured(
      event.payload as Parameters<typeof normalizeSubscriptionConfigured>[0],
    );
    if (
      event.ephemeral &&
      payload.target !== null &&
      !jsonEqual(payload.target, ["itx", "builtins", "rpcStubs", ["get", `subscription:${payload.name}`]])
    )
      throw new Error("only live-callback subscriptions may be ephemeral");
    return { ...event, payload };
  }
  if (event.type === "events.iterate.com/itx/rewrite-rule-configured") {
    const payload = event.payload as RewriteRuleConfigured & {
      ifTarget?: ItxExpressionInput | null;
    };
    const normalized = normalizeRewriteRuleConfigured(payload);
    refuseSelfLoopRow(normalized, ownPath);
    return { ...event, payload: normalized };
  }
  return event;
}
