// Pure Workers-RPC: capnweb never terminates here. Dispatch is one method, `invoke`; every other
// change to this context is an appended event.

import { AsyncLocalStorage } from "node:async_hooks";
import {
  codedError,
  errorCode,
  ITERATE_CAUSE_HEADER,
  releaseRpcSessions,
  reportIssue,
  withTimeout,
} from "iterate/lib";
import { DurableObject } from "cloudflare:workers";
import type { StreamEvent, StreamEventInput } from "iterate/stream/processor";
import {
  canonicalItxExpressionPrefix,
  itxExpressionStepName,
  print,
  type ItxExpression,
  type ItxExpressionInput,
  type ItxExpressionPrefix,
  InvokeHandle,
  normalizedItxExpression,
} from "iterate/expression";
import type { ActRule } from "iterate/acts";
import type {
  CatalogWatches,
  ContextListing,
  ContextListOptions,
  ReadEventsOptions,
  RewriteRuleListEntry,
  StreamPage,
  SubscriptionListEntry,
} from "iterate/api";
import { RunRequested, type RunSettlement } from "iterate/stream/run";
import { failureKind, isPlatformFailureKind, logPlatformFailure } from "iterate/platform-retry";
import { causeOfDelivery, causeOfFiring, deepestCause, newChain, parseCause, type Cause } from "./cause.ts";
import {
  ITX_APP_HEADER,
  callSpanAttributes,
  isConfigPointerMatch,
  refuseNonPlatformWrites,
  sha256Hex,
  stampCaller,
  type Caller,
} from "./caller.ts";
import {
  RpcStubHandle,
  itxAnswerDetachedFromSession,
  type FacetHandle,
} from "./context/dispatch.ts";
import {
  isSessionOf,
  mintOnBehalfOf,
  SESSION_HEAD_EVENTS,
  turnProblem,
  type OnBehalfOf,
} from "./on-behalf-of.ts";
import { ShareLiveState } from "./context/share-live-state.ts";
import { normalizeControlEvent, type CoreState } from "./stream/core-processor.ts";
import {
  callerOfStampedRequest,
  ITX_EXPRESSION_FETCH_HEADER,
  parseFetchExpression,
  itxExpressionEndingInFetch,
  appendAtAttach,
  type UnsetByClose,
  RpcStubDirectory,
  rpcStubLendTicket,
  RPC_STUB_PAGER_KEEPALIVE_REQUEST,
  RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
  RPC_STUB_PAGER_WEBSOCKET_HEADER,
  type BorrowedRpcStub,
  deviceOfLend,
  LEND_CONNECTED,
  LEND_ENDED,
  type LendEndReason,
  type LenderStamp,
} from "./context/rpc-stubs.ts";
import { RpcStubFetchServer } from "./context/fetch-upgrade.ts";
import { waitForEventOnContext } from "./context-stub.ts";
import { PRUNED_TYPES, Stream, type ReachableContext } from "./stream/stream.ts";
import { ALARM_MAX_REARMS, AlarmCoordinator } from "./alarm-coordinator.ts";
import { ancestorPathsOf, DurableObjectNameCodec } from "./context/paths.ts";
import { expressionFetchErrorAnswer } from "./unavailable.ts";
import { contexts, deployId, itxEntrypointFor, itxHost, type LibraryItx } from "./host.ts";
import { untilBodyEnds } from "./context/answer-body.ts";
import { Connections } from "./context/connections.ts";
import { executeScript, runSettlementOf, settlementOfRun } from "./context/run.ts";
import { metrics } from "./metrics.ts";
import {
  ItxExpressionResolver,
  REWRITE_BUDGET,
  describeRewriteRules,
  rowsNamingRpcStub,
  refuseLiftingAJail,
  rpcStubKeysNamed,
  implicitRootsAt,
  namesTakenAway,
  rulesChangeNeedsCommitWait,
  type ItxExpressionRewriteRule,
} from "./context/itx-expression-rewriting.ts";
import { buildBuiltIns } from "./context/built-ins.ts";
import { refuseMoreArguments } from "./context/held-verbs.ts";
import { nameActiveSpan, nameActiveSpanCall } from "./iterate-context.ts";
import { contextReach } from "./context/stateless-context.ts";
import { FacetHost } from "./context/facet-host.ts";
import type { NamedWorker } from "./context/worker-loader.ts";
import { firstPartyFacetClassOf } from "./first-party-facets.ts";
import { Residency } from "./context/residency.ts";
import {
  AWAKE_CONTEXT_PATH,
  AWAKE_SUMMARY_FAILED,
  AWAKE_SUMMARY_KEPT,
  AWAKE_SUMMARY_REFUSED,
  AWAKE_WEBSOCKET_HEADER,
  AwakeSocket,
  acceptAwakeWebSocket,
  awakeContextOf,
  awakeContexts,
  isAwakeWebSocket,
  setAwakeActivities,
  unansweredSummaryTries,
} from "./context/awake.ts";
import { CATALOG_WATCH_HEADER } from "./context/catalog-watch.ts";
import {
  ContextActivityReport,
  ContextActivityTracker,
  describeFetchActivity,
  describeItxCallActivity,
  describeScriptRunActivity,
  withTrackedActivity,
} from "./context/context-activity-stack.ts";
import {
  ContextCatalog,
  NotASummary,
  type ContextSummaryMessage,
} from "./context/context-catalog.ts";
import { CONTEXT_DESCRIBED_TYPE, ContextSummaryTracker } from "./context/context-summary.ts";
import { ReactiveCatalog } from "./context/reactive-catalog.ts";
import { CarriedVerbRules } from "./context/carried-verb-rules.ts";
import { ReadAhead } from "./context/read-ahead.ts";
import { egress } from "./context/egress.ts";
import {
  SNAPSHOT_TTL_MS,
  UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS,
  type RulesSnapshotAnswer,
} from "./context/rule-snapshots.ts";
import { SubscriptionDelivery, type DeliveryDeadline } from "./stream/subscription-delivery.ts";
import { requestWithOwnedBody } from "./request-body.ts";

// The entries that read, wait or follow: on a context that was never born they leave it so.
const BEARS_NO_BIRTH: ReadonlySet<string> = new Set([
  "read",
  "append of ephemerals",
  "webSocketMessage",
  "webSocketClose",
  ...["itx", "itx.builtins"].flatMap((at) => [`${at}.readEvents`, `${at}.waitForEvent`]),
]);

// Loaded code's follow writes its live callback's row by `itx.append` (iterate-context.ts
// `#appendBeforeLend`): an append of ephemerals alone is no birth, whoever sends it.
function bearsNoBirth(expression: ItxExpression, name: string, args: unknown[]): boolean {
  if (BEARS_NO_BIRTH.has(name)) return true;
  if (name !== "itx.append" && name !== "itx.builtins.append") return false;
  const last = expression.at(-1);
  const events = [...(Array.isArray(last) ? last.slice(1) : []), ...args];
  return (
    events.length > 0 &&
    events.every((event) => (event as { ephemeral?: unknown } | null)?.ephemeral === true)
  );
}

function isRpcStubPagerAttach(request: Request, fromLoadedCode: boolean): boolean {
  return !fromLoadedCode && request.headers.has(RPC_STUB_PAGER_WEBSOCKET_HEADER);
}

// Reached by id alone (the context sweep), a context is its birth record; one with neither a birth
// record nor a name is refused, so no id alone ever mints one.
function iterateContextAddressOf(ctx: DurableObjectState) {
  if (ctx.id.name) return DurableObjectNameCodec.parse(ctx.id.name);
  let body: string | undefined;
  try {
    body = ctx.storage.sql
      .exec<{ body: string }>("SELECT body FROM events WHERE offset = 1")
      .toArray()[0]?.body;
  } catch {}
  const born = body
    ? (JSON.parse(body) as { type?: string; payload?: { path?: string } })
    : undefined;
  if (born?.type !== "events.iterate.com/itx/created" || !born.payload?.path) {
    const message =
      "IterateContextDurableObject must be addressed by name (reach it via getByName); by id, only a context that was born answers.";
    console.info({ event: "context.unborn-by-id", message });
    throw new Error(message);
  }
  return DurableObjectNameCodec.address(born.payload.path);
}

// Ephemeral and never an input: subscription delivery gets no trace and a trace moves no clock,
// or the tracing would trace itself.
export type AlarmTrace = {
  at: number;
  reason: "alarm-fired" | "alarm-pass" | "alarm-abandoned";
  error?: string;
  // `before` is null when the alarm itself woke this incarnation: workerd hides a firing alarm.
  alarm: { before: number | null; after: number | null };
  deadlines: {
    schedule: number | null;
    delivery: DeliveryDeadline[];
    deliveryOmitted: number;
    claims: { name: string; at: number }[];
    unclaimedFacetSweep: number | null;
  };
  durableHead: number;
  dueSchedules?: number;
  runs?: number;
  facetWorkInFlight: number;
  liveFacets: string[];
  borrowedRpcStubs: boolean;
  libraryHoldsSocket: boolean;
  libraryKeepsSocket: boolean;
};

export type Env = object;

type RevocationFence = { until: number; takenAway: ItxExpressionPrefix[] };

// How long a call's entry may owe its wake record and its awake socket (`#wakeForACall`).
const ENTRY_SETTLES_AFTER_MS = 200;

const SNAPSHOT_ROW_TYPES: ReadonlySet<string> = new Set([
  "events.iterate.com/itx/rewrite-rule-configured",
  "events.iterate.com/itx/fetch-route-configured",
  "events.iterate.com/itx/ingress-configured",
]);

const sharedNamedWorkersByEnv = new WeakMap<
  object,
  Map<string, { at: string; spec: unknown; vouched: boolean; validUntil: number }>
>();

export class IterateContextDurableObject extends DurableObject<Env> {
  readonly #durableObjectAddress = iterateContextAddressOf(this.ctx);
  readonly #implicitRoots = implicitRootsAt(this.#durableObjectAddress.path);
  get #itxEntrypoint(): Fetcher {
    return itxEntrypointFor(this.ctx, this.#durableObjectAddress.name);
  }
  readonly #reach = contextReach({
    namespace: contexts(),
    ctx: this.ctx,
    ambient: () => this.#caller,
    readsRunSettlements: false,
  });
  readonly #rpcStubFetch = new RpcStubFetchServer(this.ctx, {
    deployId: deployId(),
    path: this.#durableObjectAddress.path,
    contextAbortedOffset: () =>
      this.#stream.coreReducedState.wokenAfterContextAbortedOffset ?? null,
  });
  readonly #rpcStubs = new RpcStubDirectory({
    rpcStubFetch: this.#rpcStubFetch,
    ctx: this.ctx,
    // The DO owns both ends of a lent stub's rule: this sets it, `#unsetWhatNamesRpcStub` un-sets it.
    appendEvents: (events, { rpcStubKey, redial, onlyFrom, lenderStamp, device }) => {
      this.#attachWritesSnapshotRows = events.some((event) => SNAPSHOT_ROW_TYPES.has(event.type));
      const record = `rpc-stub-unset:${rpcStubKey}`;
      // An ephemeral-only attach (a live-callback subscription) leaves no KV unset record and
      // touches no SQLite KV on attach or redial.
      const ephemeralOnly = events.length > 0 && events.every((event) => event.ephemeral);
      appendAtAttach({
        events,
        redial,
        onlyFrom,
        rows: this.#rowsForRpcStubCensus(),
        record: ephemeralOnly
          ? { read: () => undefined, end: () => {} }
          : {
              read: () => this.ctx.storage.kv.get<UnsetByClose | string[]>(record),
              end: () => void this.ctx.storage.kv.delete(record),
            },
        append: (kept) =>
          void this.#appendAndRunCommittedEffects(
            kept.map((event) =>
              // as the lender's own append would be: a subscription row then names who holds
              // its callback (core-processor.ts `heldBy`)
              stampCaller(
                event,
                lenderStamp || { principal: null },
                this.#durableObjectAddress.path,
              ),
            ),
          ),
      });
      if (device) this.#sayLendConnected(rpcStubKey, redial, lenderStamp);
    },
    liveSubscriptionFor: (rpcStubKey) => {
      if (!rpcStubKey.startsWith("subscription:")) return undefined;
      const name = rpcStubKey.slice("subscription:".length);
      const row = this.#subscriptionDelivery.liveSubscriptions().get(name);
      return row ? { name, row } : undefined;
    },
    headOffset: () => this.#stream.highestDurableOffset(),
    onPresence: (kind, rpcStubKey) => this.#sayRpcStubPresence(kind, rpcStubKey),
    unsetWhatNamesRpcStub: (rpcStubKey, reason) =>
      this.#unsetWhatNamesRpcStub(rpcStubKey, reason),
  });

  // Ephemeral: the log must never claim a socket is open.
  #sayRpcStubPresence(kind: "attached" | "detached", rpcStubKey: string): void {
    void this.#callerStorage
      .run({ principal: null, platform: true }, () =>
        this.append({
          type: `events.iterate.com/itx/rpc-stub-${kind}`,
          ephemeral: true,
          payload: { rpcStubKey },
        }),
      )
      .catch(() => undefined);
  }

  // A DEVICE'S LEND SAYS ITS START AND ITS END on its device's context, once each, so a page
  // reduces its state from them: a drop that its lender dials back within the grace says neither.
  // A first dial says its start even when no end was said, so an end that went unseen is healed by
  // the next lend, with no sweep.
  #sayLendConnected(rpcStubKey: string, redial: boolean, lenderStamp: LenderStamp | undefined) {
    const device = deviceOfLend(this.#durableObjectAddress.path, rpcStubKey);
    const record = `lend-device:${rpcStubKey}`;
    if (!device || (redial && this.ctx.storage.kv.get(record))) return;
    this.ctx.storage.kv.put(record, true);
    const { principal, grant } = lenderStamp || {};
    this.#sayLendFact(device, LEND_CONNECTED, {
      rpcStubKey,
      ...(principal && { actor: principal.actor }),
      ...(grant && { lentBy: grant }),
    });
  }

  #sayLendEnded(rpcStubKey: string, reason: LendEndReason): void {
    const device = deviceOfLend(this.#durableObjectAddress.path, rpcStubKey);
    const record = `lend-device:${rpcStubKey}`;
    if (!device || !this.ctx.storage.kv.get(record)) return;
    this.ctx.storage.kv.delete(record);
    this.#sayLendFact(device, LEND_ENDED, { rpcStubKey, reason });
  }

  // One after the other, so a short lend's end never lands before its start.
  #lendFacts: Promise<unknown> = Promise.resolve();
  #sayLendFact(device: string, type: string, payload: Record<string, unknown>): void {
    const origin = this.#durableObjectAddress.path;
    const said = (this.#lendFacts = this.#lendFacts
      .then(() =>
        this.#reach
          .contextOf(device)
          .invoke(
            ["itx", "builtins", ["append", { type, payload, source: { origin } }]],
            [],
            { principal: null, platform: true },
          ),
      )
      .catch((error: unknown) =>
        console.error({ event: "context.lend-fact-failed", device, type, error: String(error) }),
      ));
    this.ctx.waitUntil(said);
  }

  #unsetWhatNamesRpcStub(rpcStubKey: string, reason: LendEndReason): void {
    this.#sayLendEnded(rpcStubKey, reason);
    // One census before any append, so the answer never depends on the order of the removals. A rule
    // is removed, never masked: a mask is a caller's deliberate deny.
    const { ruleUnsets, subscriptionNames, fetchRouteNames } = rowsNamingRpcStub({
      rpcStubKey,
      ...this.#rowsForRpcStubCensus(),
    });
    const durableSubscriptions = this.#stream.coreReducedState.subscriptions;
    const durableSubscriptionNames = subscriptionNames.filter((name) =>
      Object.hasOwn(durableSubscriptions, name),
    );
    const liveSubscriptionNames = subscriptionNames.filter(
      (name) => !Object.hasOwn(durableSubscriptions, name),
    );
    // Kept until the key's next attach: a redial sets a durable row again only where this close
    // un-set it, so a row that somebody removed while the lend was live stays removed (rpc-stubs.ts
    // `eventsOfARedial`). Ephemeral live-callback subscriptions leave no KV record.
    if (ruleUnsets.length + durableSubscriptionNames.length + fetchRouteNames.length > 0)
      this.ctx.storage.kv.put<UnsetByClose>(`rpc-stub-unset:${rpcStubKey}`, {
        rules: ruleUnsets.map(({ match }) => print(match)),
        subscriptions: durableSubscriptionNames,
        fetchRoutes: fetchRouteNames,
      });
    const unset = (event: StreamEventInput) => {
      try {
        this.#appendAndRunCommittedEffects([event]);
      } catch {
        // A paused stream refuses it: the next wake's census un-sets it.
      }
    };
    // `ifTarget`: a `provide` that re-claims the match meanwhile is not clobbered.
    for (const { match, ifTarget } of ruleUnsets)
      unset({
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match, target: null, ifTarget },
      });
    for (const name of durableSubscriptionNames)
      unset({
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name, target: null },
      });
    for (const name of liveSubscriptionNames)
      unset({
        type: "events.iterate.com/itx/subscription-configured",
        ephemeral: true,
        payload: { name, target: null },
      });
    for (const fetchRouteName of fetchRouteNames)
      unset({
        type: "events.iterate.com/itx/fetch-route-configured",
        payload: { fetchRouteName, requestMatcher: null },
      });
  }

  #allSubscriptions() {
    return {
      ...Object.fromEntries(this.#subscriptionDelivery.liveSubscriptions()),
      ...this.#stream.coreReducedState.subscriptions,
    };
  }

  #rowsForRpcStubCensus(): {
    rules: ItxExpressionRewriteRule[];
    subscriptionTargets: Record<string, ItxExpression>;
    fetchRouteTargets: Record<string, ItxExpression>;
    implicitRoots: ReadonlySet<string>;
  } {
    const { itxExpressionRewriteRules, fetchRoutes } = this.#stream.coreReducedState;
    const subscriptions = this.#allSubscriptions();
    return {
      implicitRoots: this.#implicitRoots,
      rules: Object.values(itxExpressionRewriteRules),
      subscriptionTargets: Object.fromEntries(
        Object.entries(subscriptions).map(([name, row]) => [name, row.target]),
      ),
      fetchRouteTargets: Object.fromEntries(
        Object.entries(fetchRoutes).map(([fetchRouteName, route]) => [
          fetchRouteName,
          route.target,
        ]),
      ),
    };
  }

  // A deploy kills every hibernatable socket silently, and a pause refuses an un-set, so the wake and
  // the resume un-set every key with no transport; a live lender re-dials and re-appends its row.
  #unsetWhatNamesDeadRpcStubs(committedEvents: StreamEvent[], wake: boolean): void {
    const sweep =
      wake || committedEvents.some((event) => event.type === "events.iterate.com/itx/resumed");
    if (!sweep) return;
    const named = rpcStubKeysNamed(this.#rowsForRpcStubCensus());
    queueMicrotask(() => {
      const present = new Set(this.#rpcStubs.listRpcStubKeys());
      for (const rpcStubKey of named) {
        if (present.has(rpcStubKey)) continue;
        // its pager went with the incarnation before, whose close nobody heard
        this.#sayRpcStubPresence("detached", rpcStubKey);
        this.#unsetWhatNamesRpcStub(rpcStubKey, "lost");
      }
    });
  }

  // A live callback's subscription whose row went while its pager stayed would deliver nothing and
  // tell its lender nothing: the row was un-set by name, or it did not fit the pager's attachment
  // and went with the incarnation before. Its pager is closed as a lend that is over, which the
  // lender's handle answers as `ended()`.
  #endLiveSubscriptionsWithNoRow(committedEvents: StreamEvent[], wake: boolean): void {
    const mayHaveLostARow =
      wake ||
      committedEvents.some(
        (event) =>
          event.type === "events.iterate.com/itx/resumed" ||
          (event.type === "events.iterate.com/itx/subscription-configured" &&
            (event.payload as { target?: unknown } | undefined)?.target === null),
      );
    if (!mayHaveLostARow) return;
    queueMicrotask(() => {
      const ended = this.#rpcStubs.endSubscriptionPagersNotNamed(
        new Set(rpcStubKeysNamed(this.#rowsForRpcStubCensus())),
      );
      if (ended.length > 0)
        console.info({ event: "context.live-subscriptions-ended-with-no-row", ended });
    });
  }

  #wakeSwept = false;

  // The record that follows a wake already said starts the sweeps no second time.
  #firstWakeOfIncarnation(): boolean {
    if (this.#wakeSwept) return false;
    this.#wakeSwept = true;
    return true;
  }

  #wakeSaid(): void {
    this.#callerStorage.run({ principal: null }, () => this.#subscriptionDelivery.pushWakeAtHead());
    const wake = this.#firstWakeOfIncarnation();
    this.#unsetWhatNamesDeadRpcStubs([], wake);
    this.#endLiveSubscriptionsWithNoRow([], wake);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Answered by the runtime without waking this DO. DO-wide, so it covers eyeball sockets too: the
    // literal is distinctive so it never hijacks a client frame.
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        RPC_STUB_PAGER_KEEPALIVE_REQUEST,
        RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
      ),
    );
    // No wake record here: the first entry point names the wake and its cause, and a call past the
    // loop limit wakes nothing. Not awaited: the runtime holds every event until this settles.
    const startedAt = Date.now();
    void this.ctx.blockConcurrencyWhile(async () => {
      // The alarm first, so the emptying's reconcile meets the earlier version's alarm and clears it.
      this.#alarmCoordinator.restore(await this.ctx.storage.getAlarm());
      if (this.#stream.owesEmptying()) this.#emptyWhatTheEarlierVersionLeft();
      // Restore in-memory live-callback subscriptions from hibernatable pager sockets (zero SQLite I/O).
      this.#subscriptionDelivery.restoreLiveSubscriptions(this.#rpcStubs.liveSubscriptions());
      // Before this incarnation writes anything, so a facet evicted mid-write meets no commit stopped.
      const facetsStartedAt = Date.now();
      await this.#residency.resetUnclaimedFacetsAtBirth();
      const facetsMs = Date.now() - facetsStartedAt;
      this.#stream.storage.countIncarnation();
      if (this.#stream.highestDurableOffset() > 0)
        // 250 ms: how far apart the clocks of two machines a context runs on may be.
        this.#snapshotLeaseUntil = Date.now() + SNAPSHOT_TTL_MS + 250;
      this.#alarmCoordinator.rearmIfOverdue(Date.now());
      this.#wakeTook = { wakeMs: Date.now() - startedAt, facetsMs };
    });
  }

  #wakeTook: { wakeMs: number; facetsMs: number } | undefined;

  // `ctx.abort` logs its message as an uncatchable error line, so the expected outcome is logged
  // first, at info.
  #abort(message: string): void {
    console.info({ event: "context.aborted", message });
    this.ctx.abort(message);
  }

  // Delivery runs as the kernel, never under the committing call's caller, which the async store
  // would otherwise carry into every continuation.
  readonly #stream = new Stream({
    storage: this.ctx.storage,
    deployId: deployId(),
    path: this.#durableObjectAddress.path,
    birthEvents: itxHost().birthEvents?.(this.#durableObjectAddress.path),
    wakeEvents: () => itxHost().wakeEvents?.(this.#durableObjectAddress.path) || [],
    wakeRecordDetail: () => this.#residency.wakeRecordDetail(),
    wakeLogDetail: () => ({ ...this.#wakeTook, ...this.#residency.wakeLogDetail() }),
    wakeSaid: () => this.#wakeSaid(),
    cause: () => this.#callerStorage.getStore()?.cause,
    onCommit: (freshEvents, afterOffset, throughOffset) => {
      const events = freshEvents.filter(
        (event) => event.type !== "events.iterate.com/itx/alarm-trace",
      );
      if (events.length === 0) return;
      const deliveryMayHaveClaimed = this.#callerStorage.run({ principal: null }, () => {
        const claimed = this.#subscriptionDelivery.onCommit(events, afterOffset, throughOffset);
        this.#startRequestedRuns(events);
        return claimed;
      });
      this.#contextSummary.committed(events);
      this.#activityStack.committed(events, this.#durableObjectAddress.path);
      this.#shareLiveState?.committed(events);
      // What a context says of itself for good goes to the catalog within the debounce, not at the
      // next summary that is due: a watcher of the catalog sees a new title at once (awake.ts).
      if (events.some((event) => !event.ephemeral && event.type === CONTEXT_DESCRIBED_TYPE))
        this.#awakeSocket.activityChanged();
      const woken = events.find((event) => event.type === "events.iterate.com/itx/woken");
      if (woken) this.#announceToAncestors(woken.source?.cause);
      this.#measureSize();
      const wake = !!woken && this.#firstWakeOfIncarnation();
      this.#unsetWhatNamesDeadRpcStubs(events, wake);
      this.#endLiveSubscriptionsWithNoRow(events, wake);
      // A batch of ephemerals that no cursor row delivers and that requests no run moves no deadline.
      if (
        deliveryMayHaveClaimed ||
        events.some(
          (event) => !event.ephemeral || event.type === "events.iterate.com/itx/run-requested",
        )
      )
        this.#alarmCoordinator.reconcile();
    },
  });

  // Fire-and-forget: a parent may be mid-call into this child, so waiting here could deadlock.
  #announceToAncestors(cause: Cause | undefined): void {
    const { path } = this.#durableObjectAddress;
    const ancestorPaths = ancestorPathsOf(path);
    if (ancestorPaths.length === 0 || this.ctx.storage.kv.get("ancestors-announced")) return;
    const announced = Promise.all(
      ancestorPaths.map((ancestorPath) =>
        this.#reach.contextOf(ancestorPath).append({
          type: "events.iterate.com/itx/child-created",
          idempotencyKey: `itx/child-created:${path}`,
          payload: { childPath: path },
          source: { origin: path, cause },
        }),
      ),
    ).then(
      () => {
        this.ctx.storage.kv.put("ancestors-announced", true);
      },
      (error: unknown) => {
        console.error({
          event: "context.announce-to-ancestors-failed",
          path,
          error: String(error),
        });
      },
    );
    this.ctx.waitUntil(announced);
  }

  async append(...events: StreamEventInput[]): Promise<StreamEvent[]> {
    this.#inboundRequestInOneTurn(
      events.every((event) => event.ephemeral) ? "append of ephemerals" : "append",
      deepestCause(events.map((event) => event.source?.cause)),
    );
    return this.#appendWaitingOutOlderSnapshots(events);
  }

  async #appendWaitingOutOlderSnapshots(events: StreamEventInput[]): Promise<StreamEvent[]> {
    const before = this.#stream.coreReducedState;
    const committed = this.#appendAndRunCommittedEffects(events);
    await this.#waitOutOlderSnapshots(
      before,
      events.some((event) => SNAPSHOT_ROW_TYPES.has(event.type)),
    );
    return committed;
  }

  // A write that changes nothing (a repeat, a replay) waits out the pending fence.
  async #waitOutOlderSnapshots(before: CoreState, writesSnapshotRows: boolean): Promise<void> {
    const after = this.#stream.coreReducedState;
    const fence = this.#pendingFence();
    if (!fence) return;
    const waits =
      before.snapshotVersion === after.snapshotVersion
        ? writesSnapshotRows
        : this.#snapshotChangeNeedsCommitWait(before, after, fence.takenAway);
    for (let wait; waits && (wait = fence.until - Date.now()) > 0;)
      await new Promise((resolve) => setTimeout(resolve, wait));
  }

  // Taken in the commit's own turn by every commit, a schedule's too.
  #takeRevocationFence(before: CoreState): void {
    const after = this.#stream.coreReducedState;
    const pending = this.#pendingFence();
    if (!this.#snapshotChangeNeedsCommitWait(before, after, pending?.takenAway)) return;
    const until = Math.max(pending?.until ?? 0, this.#snapshotLeaseUntil);
    if (until <= Date.now()) return;
    this.#fence = {
      until,
      takenAway: [
        ...(pending?.takenAway || []),
        ...namesTakenAway(before.itxExpressionRewriteRules, after.itxExpressionRewriteRules),
      ],
    };
    this.ctx.storage.kv.put<RevocationFence>("rule-revocation-fence", this.#fence);
  }

  #snapshotChangeNeedsCommitWait(
    before: CoreState,
    after: CoreState,
    takenAway: readonly ItxExpressionPrefix[] | undefined,
  ): boolean {
    return (
      before.fetchRoutes !== after.fetchRoutes ||
      before.ingressTarget !== after.ingressTarget ||
      (!!this.#caller.platform &&
        before.itxExpressionRewriteRules !== after.itxExpressionRewriteRules) ||
      rulesChangeNeedsCommitWait(
        before.itxExpressionRewriteRules,
        after.itxExpressionRewriteRules,
        this.#implicitRoots,
        takenAway,
      )
    );
  }

  #pendingFence(): RevocationFence | undefined {
    if (this.#fence === undefined)
      this.#fence = this.ctx.storage.kv.get<RevocationFence>("rule-revocation-fence") ?? null;
    return this.#fence && this.#fence.until > Date.now() ? this.#fence : undefined;
  }

  // Cached: `#takeRevocationFence` is its only writer, and reading storage per append cost CPU.
  #fence: RevocationFence | null | undefined;

  #snapshotLeaseUntil = 0;

  // Set by an attach in the synchronous turn of `acceptRpcStubPagerWebSocket`, read right after it.
  #attachWritesSnapshotRows = false;

  // A version is this life's: a context born again over empty storage counts offsets from 1. A read
  // records nothing, so it wakes no context and births none.
  rulesSnapshot(ifVersion?: string): RulesSnapshotAnswer {
    this.#readAhead();
    return this.#tableUnless(ifVersion);
  }

  #tableUnless(ifVersion?: string): RulesSnapshotAnswer {
    this.#nameActiveSpan();
    this.#residency.inboundCallInOneTurn();
    const { snapshotVersion, itxExpressionRewriteRules, fetchRoutes, ingressTarget } =
      this.#stream.coreReducedState;
    const rules = Object.values(itxExpressionRewriteRules);
    const { path } = this.#durableObjectAddress;
    const unpublishedRoot = path === "/" && !rules.some(({ match }) => isConfigPointerMatch(match));
    const ttlMs = unpublishedRoot ? UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS : SNAPSHOT_TTL_MS;
    this.#snapshotLeaseUntil = Math.max(this.#snapshotLeaseUntil, Date.now() + ttlMs);
    let life = this.ctx.storage.kv.get<string>("life");
    if (!life && this.#stream.highestDurableOffset() > 0)
      this.ctx.storage.kv.put("life", (life = crypto.randomUUID()));
    const version = `${life || "unborn"}:${snapshotVersion}`;
    if (ifVersion === version) return { version, ttlMs };
    return { version, rules, routing: { fetchRoutes, ingressTarget }, ttlMs };
  }

  #inboundRequestInOneTurn(call: string, cause?: Cause): void {
    this.#nameActiveSpan();
    this.#residency.inboundCallInOneTurn();
    const wake = { cause: "call", caller: "other", call } as const;
    if (BEARS_NO_BIRTH.has(call) && this.#unbornEntry(wake, cause)) return;
    this.#awakeSocket.entered();
    if (!BEARS_NO_BIRTH.has(call)) this.#stream.appendWakeRecord(wake, cause);
    else if (!this.#stream.woken()) this.#wakeForACall(wake, cause);
  }

  /** True: the context was never born, and this entry leaves it so (`Stream.oweBirthRecord`).
   *  Nor does it say to the catalog that the context is awake: a context there is one that is. */
  #unbornEntry(wake: Parameters<Stream["appendWakeRecord"]>[0], cause?: Cause): boolean {
    return !this.#stream.wakeRecorded() && this.#stream.oweBirthRecord(wake, cause);
  }

  #nameActiveSpan(): void {
    nameActiveSpan(this.#durableObjectAddress);
  }

  // Synchronous: the pager attach needs the refusal in the turn it accepted the socket.
  #appendAndRunCommittedEffects(events: StreamEventInput[]): StreamEvent[] {
    const stateBeforeCommit = this.#stream.coreReducedState;
    const { subscriptions: subscriptionsBeforeCommit } = stateBeforeCommit;
    const headBeforeCommit = this.#stream.highestAssignedOffset();
    const normalized = events.map((event) =>
      normalizeControlEvent(event, this.#durableObjectAddress.path),
    );
    refuseLiftingAJail(
      normalized,
      this.#stream.coreReducedState.itxExpressionRewriteRules,
      this.#caller,
    );
    refuseNonPlatformWrites(normalized, this.#caller);
    const committedEvents = this.#stream.append(...normalized);
    this.#takeRevocationFence(stateBeforeCommit);
    // Fresh commits only: re-running an effect on an idempotency echo could revert later state.
    const freshEvents = committedEvents.filter((event) => event.offset > headBeforeCommit);
    this.#facetHost.deleteFacetsWhoseHostingSubscriptionWasRemoved(
      freshEvents,
      subscriptionsBeforeCommit,
    );
    this.#facetHost.refreshFacetStartupMemosFromHostingConfigurations(freshEvents);
    return committedEvents;
  }

  async read(
    afterOffset = 0,
    limit = 500,
    options: ReadEventsOptions = {},
  ): Promise<StreamPage> {
    this.#inboundRequestInOneTurn("read");
    return this.#stream.read(afterOffset, limit, options);
  }

  async #rewriteRuleListAt(
    depth: number,
    path = this.#durableObjectAddress.path,
  ): Promise<RewriteRuleListEntry[]> {
    return describeRewriteRules({
      rules: await this.#rulesAt(path),
      implicitRoots: implicitRootsAt(path),
      path,
      depth,
      inherit: (there, hopsLeft) => this.#rewriteRuleListAt(hopsLeft, there),
    });
  }

  async #rulesAt(path: string): Promise<readonly ItxExpressionRewriteRule[]> {
    if (path === this.#durableObjectAddress.path)
      return Object.values(this.#stream.coreReducedState.itxExpressionRewriteRules);
    return (await this.#reach.snapshotOf(path)).rules;
  }

  // The caller crosses without its `app` bit: the library's own hops are the platform's act, and the
  // context's table already says what it may reach of the library.
  readonly #libraryItx = new InvokeHandle((steps) => {
    this.#residency.pinCallStarted();
    const { app: _loadedCode, ...caller } = this.#caller;
    return this.#invokeInProcess(["itx", ...steps], [], { ...caller, libraryHop: true }).finally(
      () => this.#residency.pinCallEnded(),
    );
  }) as unknown as LibraryItx;
  readonly #connections = new Connections();

  // A run a dead incarnation left open is not here: the wake record settles it `interrupted`, and a
  // run is never re-run.
  readonly #scriptRunsInFlight = new Set<number>();
  readonly #runsOwedToTheAlarm = new Map<
    number,
    { run: RunRequested; requestedAt: number; requester: Requester | undefined }
  >();

  // A processor's run starts in the next alarm pass, a fresh invocation: Cloudflare's subrequest
  // depth limit (not configurable) ran out for runs started at the commit of a loop of turns.
  #startRequestedRuns(committedEvents: StreamEvent[]): void {
    for (const event of committedEvents) {
      if (event.type !== "events.iterate.com/itx/run-requested") continue;
      const run = event.payload as RunRequested;
      const requester = requesterOf(event);
      if (event.source?.processor)
        this.#runsOwedToTheAlarm.set(event.offset, { run, requestedAt: Date.now(), requester });
      else this.#startRun(event.offset, run, requester);
    }
  }

  #startRunsOwedToTheAlarm(): number {
    const owed = [...this.#runsOwedToTheAlarm];
    this.#runsOwedToTheAlarm.clear();
    return owed.filter(([offset, { run, requester }]) => this.#startRun(offset, run, requester))
      .length;
  }

  #startRun(requestOffset: number, run: RunRequested, requester: Requester | undefined): boolean {
    if (
      this.#scriptRunsInFlight.has(requestOffset) ||
      !this.#stream.coreReducedState.scriptRuns[requestOffset]
    )
      return false;
    this.#scriptRunsInFlight.add(requestOffset);
    void this.#executeRun(requestOffset, run, requester);
    return true;
  }

  // The turn a run names, when it is the requester's own event (on-behalf-of.ts `turnProblem`).
  // A run that names none keeps the turn of the run that asked for it.
  async #turnOfRun(
    claimed: string | undefined,
    requester: Requester | undefined,
  ): Promise<string | undefined> {
    if (!claimed) return requester?.turn;
    const refusal = (why: string) =>
      new Error(`itx.run: the turn ${claimed} is not the caller's own event: ${why}`);
    if (!requester) throw refusal("no person asked for this run");
    const at = claimed.lastIndexOf("@");
    const offset = Number(claimed.slice(at + 1));
    const { path } = DurableObjectNameCodec.address(claimed.slice(0, at));
    const log =
      path === this.#durableObjectAddress.path ? this.#localContext : this.#reach.contextOf(path);
    const { events } = await log.read(offset - 1, 1, { allVersions: true });
    const why = turnProblem(
      events.find((event) => event.offset === offset),
      requester.principal,
    );
    if (why) throw refusal(why);
    return `${path}@${offset}`;
  }

  // A claim that fails is dropped, not refused: a new session's first run can come before its
  // bridge reports it.
  async #sessionOfRun(
    claimed: string | undefined,
    requester: Requester | undefined,
  ): Promise<string | undefined> {
    if (!claimed || !requester) return requester?.session;
    const { path } = DurableObjectNameCodec.address(claimed);
    const log =
      path === this.#durableObjectAddress.path ? this.#localContext : this.#reach.contextOf(path);
    const { events } = await log.read(0, SESSION_HEAD_EVENTS);
    return isSessionOf(events, requester.principal) ? path : undefined;
  }

  async #executeRun(
    requestOffset: number,
    { code, turn: claimedTurn, session: claimedSession }: RunRequested,
    requester: Requester | undefined,
  ): Promise<void> {
    const runActivity = describeScriptRunActivity(requestOffset);
    this.#activityStack.push(runActivity.entry, { runOffset: runActivity.runOffset });
    const cause = this.#stream.coreReducedState.scriptRuns[requestOffset]?.cause;
    // Straight onto the stream: no writer can append the platform's own record. A run that is no
    // longer open was settled already: by a new version, whose log its key no longer dedupes.
    const settle = (settlement: RunSettlement) => {
      if (!this.#stream.coreReducedState.scriptRuns[requestOffset]) return;
      this.#stream.append({
        type: "events.iterate.com/itx/run-settled",
        idempotencyKey: `itx/run-settled:${requestOffset}`,
        payload: { requestOffset, settlement },
        source: cause && { cause },
      });
    };
    try {
      const { signingSecret, loader } = itxHost();
      const scriptCause = async () => {
        const [turn, session] = await Promise.all([
          this.#turnOfRun(claimedTurn, requester),
          this.#sessionOfRun(claimedSession, requester),
        ]);
        const run = `${this.#durableObjectAddress.path}@${requestOffset}`;
        // A request that no event caused (a call from outside, the mind's own code) names no
        // parent, so what its script wrote in another context named no context at all: the run's
        // request is its parent then. A request with a parent keeps it: an agent's turn, a delivery.
        const from = cause && { ...cause, parent: cause.parent ?? run };
        if (!from || !requester || !signingSecret) return from;
        return {
          ...from,
          onBehalfOf: await mintOnBehalfOf(
            { ...requester, run, turn, session },
            await signingSecret(),
            Date.now(),
          ),
        };
      };
      const settlement: RunSettlement = loader
        ? await runSettlementOf(
            scriptCause().then((cause) =>
              this.#callerStorage.run({ principal: null, cause }, () =>
                this.#scriptExecution(code),
              ),
            ),
          )
        : {
            status: "failed",
            error: "itx.run: this Worker loads no code (its host has no loader)",
            failureKind: "runtime",
          };
      try {
        settle(settlement);
      } catch (error) {
        if (errorCode(error) !== "EVENT_TOO_LARGE") throw error;
        settle({
          status: "failed",
          error: `${error instanceof Error ? error.message : String(error)} — write a large result to itx.files and return its path`,
          failureKind: "runtime",
        });
      }
    } catch (error) {
      // An instance Cloudflare replaced mid-run can no longer write; its successor settles the run.
      const kind = failureKind(error);
      if (isPlatformFailureKind(kind))
        logPlatformFailure("iterate-context", "run-settle", kind, {
          name: "run-settled",
          message: String(error),
          requestOffset,
        });
      else
        reportIssue("iterate-context.run-settle", error, {
          requestOffset,
          path: this.#durableObjectAddress.path,
        });
    } finally {
      this.#activityStack.pop({ key: runActivity.entry.key });
      this.#scriptRunsInFlight.delete(requestOffset);
    }
  }

  // A mask on `run` says what code here may spell, never where a request already on this log runs.
  async #scriptExecution(code: string): Promise<unknown> {
    let redirect: ItxExpression | undefined;
    try {
      const resolvedRun = this.#itxExpressionResolver.resolve(["itx", ["run", code]]).at(-1)!;
      const runsHere =
        resolvedRun.length === 3 &&
        resolvedRun[1] === "builtins" &&
        itxExpressionStepName(resolvedRun[2]) === "run";
      if (!runsHere) redirect = resolvedRun;
    } catch (error) {
      if (errorCode(error) !== "NO_ITX_EXPRESSION_MATCH") throw error;
    }
    if (!redirect) {
      const cause = {
        ...causeOfDelivery([{ source: { cause: this.#caller.cause } }]),
        onBehalfOf: this.#caller.cause?.onBehalfOf,
      };
      return this.#callerStorage.run({ ...this.#caller, cause }, () =>
        executeScript(this.#libraryItx, code),
      );
    }
    const answer = await this.#itxExpressionResolver.invoke(redirect);
    return settlementOfRun(answer, waitForEventOnContext(contexts())) ?? answer;
  }

  // A loopback records no wake and is no inbound call: an entry point already woke this incarnation.
  readonly #localContext: ReachableContext = {
    fetch: (request) => this.#serveFetch(request),
    append: (...events) => this.#appendWaitingOutOlderSnapshots(events),
    read: async (afterOffset, limit, options) => this.#stream.read(afterOffset, limit, options),
    reserveSend: async (key) => this.reserveSend(key),
    releaseSend: async (key) => this.releaseSend(key),
    sentBefore: async (key) => this.sentBefore(key),
    invoke: (call, args = [], caller = this.#caller) =>
      this.#callerStorage.run(caller, () => this.#itxExpressionResolver.invoke(call, ...args)),
  };

  readonly #builtIns = buildBuiltIns({
    path: this.#durableObjectAddress.path,
    iterateContextName: this.#durableObjectAddress.name,
    invoke: (call) => this.#invokeAsLoadedCode(call),
    namedWorker: (source) => this.#namedWorker(source),
    keyScopeOf: (source) => this.#keyScopeOf(source),
    context: (p) =>
      p === this.#durableObjectAddress.path ? this.#localContext : this.#reach.contextOf(p),
    egress: (request, options) => this.#egress(request, options),
    afterTheAnswer: (work) => this.ctx.waitUntil(work),
    caller: () => this.#caller,
    invokeAs: (caller, call) => this.#invokeInProcess(call, [], caller),
    // A genuine RpcTarget, so a mid-chain call pipelines: workerd rejects a Proxy (workerd#6873).
    rpcStubs: {
      get: (rpcStubKey, ...more: unknown[]) => {
        refuseMoreArguments("rpcStubs.get(key)", more);
        // A key that is no string could still find a stub by how it prints: one stub, one spelling.
        // oxlint-disable-next-line iterate/simple-truthiness-check -- the key is a step's argument, which a caller writes: its declared type is not what arrives
        if (typeof rpcStubKey !== "string")
          throw codedError("INVALID_INPUT", "rpcStubs.get(key) takes a stub's key, a string");
        return new RpcStubHandle((itxExpressionSteps) => {
          this.#residency.pinCallStarted();
          return this.#rpcStubs
            .invokeRpcStub(rpcStubKey, itxExpressionSteps, this.#caller)
            .finally(() => this.#residency.pinCallEnded());
        });
      },
      list: () => this.#rpcStubs.listRpcStubKeys(),
      lend: (rpcStubKey, ...more: unknown[]) => {
        refuseMoreArguments("rpcStubs.lend(key)", more);
        return rpcStubLendTicket(rpcStubKey, this.#durableObjectAddress.path);
      },
    },
    claimFacetAlarm: (name, at) => {
      this.#residency.outsideActivityEnded();
      this.#facetHost.claim(name, at, this.#caller.cause);
      // The sweep may have disarmed while the claim held the facet. It never resets a first-party one.
      if (at === null && !firstPartyFacetClassOf(name)) this.#residency.armUnclaimedFacetSweep();
    },
    facets: {
      get: (name, spec, ...more: unknown[]) => {
        refuseMoreArguments("facets.get(name, spec)", more);
        return this.#facetHost.handle(name, spec);
      },
      abort: (name, reason) => this.#facetHost.abort(name, reason),
      pin: (name, pinned) => {
        this.#facetHost.pin(name, pinned);
        if (!pinned && !firstPartyFacetClassOf(name)) this.#residency.armUnclaimedFacetSweep();
      },
    },
    abortAfterTheAnswer: (message) => this.#abortAfterTheAnswer(message),
    startNewVersion: (reason, source) => this.#startNewVersion(reason, source),
    schedules: {
      list: () => Object.values(this.#stream.coreReducedState.schedules),
      get: (key) => this.#stream.coreReducedState.schedules[key] ?? null,
    },
    subscriptions: {
      list: () => this.#subscriptionList(),
      get: (name) => this.#subscriptionList().find((s) => s.name === name) ?? null,
    },
    fetchRoutes: () => this.#stream.coreReducedState.fetchRoutes,
    rewriteRules: {
      list: (depth = REWRITE_BUDGET) => this.#rewriteRuleListAt(depth),
      get: async (match) => {
        let key: string;
        try {
          key = canonicalItxExpressionPrefix(match);
        } catch {
          return null;
        }
        return (await this.#rewriteRuleListAt(0)).find((row) => row.match === key) ?? null;
      },
      resolve: (call) => this.#itxExpressionResolver.resolve(call).map((step) => print(step)),
    },
    // "No event" alone cannot tell a deadline not yet due from one the runtime held.
    waitForEvent: (filter) =>
      this.#stream.waitForEvent(filter).catch((error: unknown) => {
        if (errorCode(error) !== "WAIT_TIMEOUT") throw error;
        throw codedError(
          "WAIT_TIMEOUT",
          `${(error as Error).message} — ${this.#alarmStory(Date.now())}`,
        );
      }),
    itxEntrypoint: (config, visitor, loadedByConfig) =>
      itxEntrypointFor(
        this.ctx,
        this.#durableObjectAddress.name,
        config,
        visitor,
        undefined,
        loadedByConfig,
      ),
    itx: this.#libraryItx,
    connections: this.#connections,
    pruneSettledRuns: (input) => {
      const dbBytesBefore = this.ctx.storage.sql.databaseSize;
      const { readers, unknown } = this.#subscriptionDelivery.readersOf(PRUNED_TYPES);
      const result = this.#stream.pruneSettledRuns(input, readers);
      const dbBytesAfter = this.ctx.storage.sql.databaseSize;
      return {
        ...result,
        ...(unknown.length > 0 ? { readersNotChecked: unknown } : {}),
        dbBytesBefore,
        dbBytesAfter,
      };
    },
  });

  // Declared after `#builtIns`: class fields initialize in order.
  readonly #itxExpressionResolver = new ItxExpressionResolver({
    reach: {
      ...this.#reach,
      recordLoopLimit: (_path, cause, message) => this.#stream.recordLoopLimit(cause, message),
    },
    rewriteRules: () => Object.values(this.#stream.coreReducedState.itxExpressionRewriteRules),
    builtIns: this.#builtIns,
    path: this.#durableObjectAddress.path,
    caller: () => this.#caller,
    // the rules that the call brought, else the read begun ahead of it
    verbRulesAhead: () =>
      this.#carriedVerbRules.take(this.#caller) ?? this.#verbRulesAhead.take(),
    ...(this.#durableObjectAddress.path !== "/" && {
      wrapActivity: (expression, caller, run) =>
        withTrackedActivity(
          describeItxCallActivity(expression, this.#durableObjectAddress.path, caller),
          {
            push: (entry, createdAt) => this.#activityStack.push(entry, { createdAt }),
            pop: (key) => this.#activityStack.pop({ key }),
          },
          run,
        ),
    }),
  });

  // This incarnation only ends the version: the next one empties what it left and is born
  // (`#emptyWhatTheEarlierVersionLeft`, `Stream.appendBirthRecord`). From the capstone on the
  // stream refuses every append. The answer waits out the rule snapshots that other isolates
  // hold, as a commit that takes a rule away does: when it leaves, no grant of the earlier
  // version answers anywhere.
  async #startNewVersion(
    reason: string | undefined,
    source: NonNullable<StreamEventInput["source"]>,
  ): Promise<StreamEvent> {
    const { path } = this.#durableObjectAddress;
    // A client's subscription row goes with the version, so the capstone batch is the one word its
    // live callback gets: its library (`iterate/client`) clears what it holds, subscribes again and
    // reads the new version from its start. The rows are evaluated while they and the rules stand;
    // the refusals below come after this, in the batch's own turn.
    const liveCallbacks = await this.#subscriptionDelivery.liveCallbacks();
    if (path === "/")
      throw codedError(
        "INVALID_CONTEXT",
        "itx.newVersion: the root holds the mind's routes and its published config; a new version of it is not supported",
      );
    const firstParty = this.#facetHost.firstPartyFacetsHosted();
    if (firstParty.length > 0)
      throw codedError(
        "INVALID_CONTEXT",
        `itx.newVersion: ${path} hosts the first-party facets ${firstParty.join(", ")}, which keep resources outside this context (a repo, a sandbox, a workspace, mail, integrations); a new version would leave them behind`,
      );
    const caller = this.#caller;
    // The masks stay, and so does a rule at one of the context's own verbs (core-processor.ts).
    // But a rule at any other name goes, and under a mask one of them may narrow a name that the
    // parent link gives again at the next start: the code the masks hold would then reach the
    // wider one. So only a member's session starts a new version of a masked context.
    const masked = Object.entries(this.#stream.coreReducedState.itxExpressionRewriteRules).flatMap(
      ([match, rule]) => (rule.target ? [] : [match]),
    );
    if (masked.length > 0 && !caller.principal)
      throw codedError(
        "FORBIDDEN",
        `itx.newVersion: this context masks names (${masked.slice(0, 5).join(", ")}${masked.length > 5 ? ", …" : ""}): only a member's session starts its new version`,
      );
    const before = this.#stream.coreReducedState;
    try {
      const { ended, created } = this.#stream.startNewVersion(
        { reason, callerPath: caller.path, app: caller.app },
        source,
      );
      this.#takeRevocationFence(before);
      // What this incarnation still says of the context to the mind's catalog is of the new
      // version: the earlier one's description and counts are not sent under the new offsets.
      this.#contextSummary.startOver();
      this.#activityStack.clear();
      // Best effort, as the kernel, whatever each row consumes: a callback that fails or is offline
      // misses the batch, and 2 s bounds how long the slowest one holds the answer. An event that
      // a row does not take reaches its callback as the bare border, with the version alone: not
      // the reason, who asked, or what the version held.
      const bare = (event: StreamEvent): StreamEvent => ({
        type: event.type,
        offset: event.offset,
        createdAt: event.createdAt,
        path: event.path,
        source: { origin: event.path },
        payload: { version: event.payload?.version },
      });
      const told = this.#callerStorage.run({ principal: null }, () =>
        Promise.allSettled(
          liveCallbacks.map(({ call, takes }) =>
            call(
              [ended, created].map((event) => (takes(event) ? event : bare(event))),
              { after: ended.offset - 1, through: created.offset },
            ),
          ),
        ),
      );
      await Promise.all([
        this.#waitOutOlderSnapshots(before, true),
        withTimeout(told, 2_000, "the capstone to live callbacks").catch(() => undefined),
      ]);
      return ended;
    } finally {
      // Only the call whose batch landed restarts the object, whatever threw after it: a second
      // call refused meanwhile leaves the first one's answer in place. In the answer's own turn,
      // as `abort` does: the answer leaves before the reset.
      if ((this.#stream.coreReducedState.version ?? 1) > (before.version ?? 1))
        this.#abortAfterTheAnswer(
          `itx.newVersion() started a new version of ${path}${reason ? `: ${reason}` : ""}`,
        );
    }
  }

  // Runs once for a version, before anything starts a facet: its last write is the marker
  // (`Stream.owesEmptying`). A fault leaves the marker unwritten: it is reported and thrown, the
  // constructor's critical section then resets the object, and the next construction tries again.
  // A version is never born over what the earlier one left. The facet host and the delivery read
  // their rows as fields, before this, so each clears memory too.
  #emptyWhatTheEarlierVersionLeft(): void {
    const { path } = this.#durableObjectAddress;
    const { version } = this.#stream.coreReducedState;
    try {
      const facets = this.#facetHost.deleteEveryFacet();
      this.#subscriptionDelivery.forgetEverySubscription();
      // Kept: the ancestors know this path, `life` names this storage in a snapshot's version, and
      // the fence guards the rules the earlier version took away.
      const kept = new Set(["ancestors-announced", "life", "rule-revocation-fence"]);
      for (const key of Array.from(this.ctx.storage.kv.list(), ([key]) => key))
        if (!kept.has(key)) this.ctx.storage.kv.delete(key);
      this.#stream.storage.writeEmptiedVersion(version ?? 1);
      console.info({ event: "context.version-emptied", path, version, facets });
    } catch (error) {
      reportIssue("iterate-context.version-empty", error, { path, version });
      throw error;
    }
  }

  // `ctx.abort` rejects an answer the output gate still holds, so the answer's own turn is a
  // critical section, `sync()` makes the fact durable, and the reset is one turn after.
  #abortAfterTheAnswer(message: string) {
    void this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.sync();
      setTimeout(() => this.#abort(message), 0);
    });
  }

  readonly #metrics = metrics(itxHost().metrics, this.#durableObjectAddress.path);
  #sizeMeasuredAt = -Infinity;

  #measureSize(): void {
    if (Date.now() - this.#sizeMeasuredAt < 3_600_000) return;
    this.#sizeMeasuredAt = Date.now();
    this.#metrics("context.size", [
      this.ctx.storage.sql.databaseSize,
      this.#stream.highestDurableOffset(),
    ]);
  }

  // Yields to the event loop every 8 appends, or a burst holds back the
  // pushes to subscribers. A count, since a Worker's clock stands still between calls with no I/O.
  #directAppendFor(facetHandle: FacetHandle) {
    const caller = {
      principal: null,
      processor: {
        name: this.#facetHost.nameOf(facetHandle),
        path: this.#durableObjectAddress.path,
      },
      ...(this.#facetHost.hostsLoadedCode(facetHandle)
        ? { app: true as const }
        : { path: this.#durableObjectAddress.path }),
    };
    return async (cause: unknown, events: StreamEventInput[]): Promise<unknown> => {
      const appended = this.invoke(["itx", ["append", ...events]], [], {
        ...caller,
        cause: parseCause(cause) || newChain("loaded code"),
      });
      if (++this.#directAppends % 8 !== 0) return appended;
      // started before the yield, so an append sent after it never lands first
      const [answer] = await Promise.all([
        appended,
        new Promise((resolve) => setTimeout(resolve, 0)),
      ]);
      return answer;
    };
  }
  #directAppends = 0;

  readonly #subscriptionDelivery = new SubscriptionDelivery({
    stream: this.#stream,
    // Never with delivery authority, whatever the store holds. And as a row's run
    // (`Caller.runsRow`): a target that is a call is run here, when its head is read.
    evaluateItxExpression: (itxExpression) =>
      this.#callerStorage.run({ principal: null, runsRow: true }, () =>
        this.#itxExpressionResolver.evaluate(itxExpression),
      ),
    refuseHeldVerb: (target) =>
      this.#callerStorage.run({ principal: null }, () =>
        this.#itxExpressionResolver.refuseHeldVerb(target),
      ),
    pushEventBatchToFacet: (facetHandle, events, range, cause) =>
      this.#facetHost.callFacetAsPlatform(
        facetHandle,
        [["processEventBatch", events, range, this.#directAppendFor(facetHandle)]],
        cause,
      ),
    catchUpFacetFromLog: (facetHandle, cause) =>
      this.#facetHost.callFacetAsPlatform(facetHandle, [["catchUpFromLog"]], cause),
    reconcileAlarm: () => this.#alarmCoordinator.reconcile(),
    runAsDelivery: async (events, call, delivery) => {
      const caller: Caller = { principal: null, runsRow: true, cause: causeOfDelivery(events) };
      if (delivery) caller.cause = { ...caller.cause!, writeKey: delivery };
      caller.delivery = await sha256Hex(JSON.stringify(delivery ? events[0] : events));
      return this.#callerStorage.run(caller, call);
    },
    // Through the target context's own rewrite rules, as `itx.cd(path).append` would be.
    appendCopy: async (path, { copiedFrom, ...eventCopy }) => {
      const context =
        path === this.#durableObjectAddress.path ? this.#localContext : this.#reach.contextOf(path);
      const appended = await context.invoke(["itx", ["append", eventCopy]], [], {
        principal: null,
        path: copiedFrom.path,
        cause: this.#caller.cause,
        copiedFrom,
      });
      releaseRpcSessions([appended]);
    },
    abortIncarnation: (reason) => this.#abortAfterTheAnswer(reason),
    metrics: this.#metrics,
  });

  readonly #alarmCoordinator = new AlarmCoordinator({
    setAlarm: (at) => this.ctx.storage.setAlarm(at),
    deleteAlarm: () => this.ctx.storage.deleteAlarm(),
    deadlines: () => [
      ...this.#durableAlarmDeadlines(),
      ...Object.values(this.#residency.deadlines()),
      ...[...this.#runsOwedToTheAlarm.values()].map(({ requestedAt }) => requestedAt),
      // until the catalog has answered all that this context said of itself (context/awake.ts)
      this.#awakeSocket.recoverAt(),
    ],
    held: () => this.#residency.holdsResident() || this.#runsOwedToTheAlarm.size > 0,
    // The prd fault alarm's pin (PINNED_WORKAROUNDS) counts the re-arm warning.
    onOverdue: ({ armedAt, overdueMs, action, rearms }) => {
      const detail = {
        name: this.#durableObjectAddress.name,
        armedAt: new Date(armedAt).toISOString(),
        overdueMs,
        rearms,
      };
      if (action === "give-up")
        reportIssue(
          "iterate-context.alarm-overdue",
          new Error(
            `the alarm armed for ${detail.armedAt} is still due ${overdueMs} ms past its time after ${ALARM_MAX_REARMS} re-arms of the overdue watch`,
          ),
          { ...detail, path: this.#durableObjectAddress.path },
        );
      else
        console.warn({
          event: "iterate-context.platform-failure-alarm-rearm",
          namespace: "iterate-context",
          message: "the runtime held an armed alarm past its time; re-armed it for now",
          ...detail,
        });
    },
  });

  // What a fresh incarnation derives again; the sweep and the owed runs are this incarnation's alone.
  #durableAlarmDeadlines(): (number | null)[] {
    return [
      this.#stream.nextScheduledAppendAt(),
      this.#subscriptionDelivery.deadlines()[0]?.at ?? null,
      this.#facetHost.deadlines()[0]?.at ?? null,
    ];
  }

  readonly #shareLiveState = ShareLiveState.at({
    path: this.#durableObjectAddress.path,
    sink: {
      append: (event) => {
        if (this.#stream.versionEnded()) return;
        try {
          this.#stream.append(event);
        } catch {
          // as the activity stack's: a watcher reads the seed again at the revision's gap
        }
      },
    },
    read: (afterOffset) => this.#stream.read(afterOffset, 1000),
  });

  readonly #facetHost = new FacetHost({
    ctx: this.ctx,
    deployId: deployId(),
    iterateContextName: this.#durableObjectAddress.name,
    path: this.#durableObjectAddress.path,
    itxEntrypoint: (config, facet) => {
      const processor = facet ? { name: facet, path: this.#durableObjectAddress.path } : undefined;
      const name = config ? DurableObjectNameCodec.stringify("/") : this.#durableObjectAddress.name;
      return itxEntrypointFor(this.ctx, name, config, undefined, processor);
    },
    invoke: (call) => this.#invokeAsLoadedCode(call),
    namedWorker: (source) => this.#namedWorker(source),
    keyScopeOf: (source) => this.#keyScopeOf(source),
    resolveItxExpression: (expression) => this.#itxExpressionResolver.resolve(expression),
    stream: this.#stream,
    reconcileAlarm: () => this.#alarmCoordinator.reconcile(),
    loadedFacetMaterialized: () => this.#residency.armUnclaimedFacetSweep(),
    deliveriesQueuedFor: (name) => this.#subscriptionDelivery.deliveriesQueuedFor(name),
    cause: () => this.#caller.cause,
    caller: () => this.#caller,
    causeOfCall: (call) => this.#causeNamingCaller(call),
    activitiesSnapshot: () => this.#activityStack.active(),
    activitiesLiveSnapshot: () => this.#activityStack.liveSnapshot(),
    shareLiveState: this.#shareLiveState,
  });

  // A facet's code calls as the context's, so the person who called it rides the call's cause,
  // signed (on-behalf-of.ts). A cause that names someone keeps them: they asked first.
  #causeNamingCaller(call: string): Cause | undefined | Promise<Cause | undefined> {
    const { cause } = this.#caller;
    // a member's own session, or a share's (`ItxEntrypoint` props), whose caller names its person
    const { principal, grant, via } = this.#caller.principal
      ? this.#caller
      : (this.#caller.app && this.#caller.onBehalfOf) || { principal: null };
    const { signingSecret } = itxHost();
    if (!principal || !cause || cause.onBehalfOf || !signingSecret) return cause;
    const onBehalfOf = {
      principal,
      grant,
      via,
      call: `${this.#durableObjectAddress.path}#${call}`,
    };
    return signingSecret()
      .then((secret) => mintOnBehalfOf(onBehalfOf, secret, Date.now()))
      .then((token) => ({ ...cause, onBehalfOf: token }));
  }

  readonly #residency = new Residency({
    name: this.#durableObjectAddress.name,
    facetHost: this.#facetHost,
    rpcStubs: this.#rpcStubs,
    connections: this.#connections,
    scriptRunsInFlight: () => this.#scriptRunsInFlight.size + this.#runsOwedToTheAlarm.size,
    reconcileAlarm: () => this.#alarmCoordinator.reconcile(),
    inboundCallsHeldChanged: () => this.#alarmCoordinator.watch(),
  });

  // Held while this context has work, so the mind can list its awake contexts (awake.ts). The dial
  // is a plain fetch of the accepting context's object: it is not a call of this context's caller.
  readonly #awakeSocket = new AwakeSocket({
    path: this.#durableObjectAddress.path,
    busy: () => this.#residency.busy(),
    summary: () => {
      const activities = this.#activityStack.active();
      return JSON.stringify({
        ...this.#contextSummary.current(),
        processors: Object.values(this.#stream.coreReducedState.subscriptions).flatMap((row) =>
          row.hostedFacet ? [row.hostedFacet.name] : [],
        ),
        storageBytes: this.ctx.storage.sql.databaseSize,
        ...(activities.length > 0 && { activities }),
      } satisfies ContextSummaryMessage);
    },
    dial: () =>
      contexts()
        .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
        .fetch("https://awake/", {
          headers: {
            Upgrade: "websocket",
            [AWAKE_WEBSOCKET_HEADER]: encodeURIComponent(this.#durableObjectAddress.path),
          },
        }),
    recoveryChanged: () => this.#alarmCoordinator.reconcile(),
    unanswered: unansweredSummaryTries(this.ctx.storage.kv),
  });

  // Live in-flight activities in RAM only (never persisted to KV/SQLite), streaming deltas via
  // `LiveState` and pushing live stack updates over `#awakeSocket`.
  readonly #activityStack = new ContextActivityTracker({
    sink: {
      append: (event) => {
        if (this.#stream.versionEnded()) return;
        try {
          this.#stream.append(event);
        } catch {
          // A paused or ended stream drops the live-state delta; clients re-seed on revision gap.
        }
      },
    },
    onChanged: () => this.#awakeSocket.activityChanged(),
  });

  // What this context says about itself, folded from its log (context/context-summary.ts).
  readonly #contextSummary = new ContextSummaryTracker({
    kv: this.ctx.storage.kv,
    read: (afterOffset, limit) => this.#stream.read(afterOffset, limit),
  });

  // The rows of the context that accepts the awake sockets (context/context-catalog.ts).
  readonly #contextCatalog = new ContextCatalog(this.ctx.storage.sql);
  // A copy of those rows that answers watched queries, in the same context
  // (context/reactive-catalog.ts). It keeps nothing until the first watch, and fills itself then
  // from the catalog's own rows.
  readonly #reactiveCatalog = new ReactiveCatalog(this.ctx.storage.sql, this.ctx, {
    awake: () => awakeContexts(this.ctx),
    seed: (after, limit) => this.#contextCatalog.rowsAfter(after, limit),
    row: (path) => this.#contextCatalog.row(path),
  });

  /** The mind's catalog of its contexts, asked of the context that accepts their sockets. It
   *  records no wake: a list reads the rows and the sockets this object holds. */
  listContexts(options: ContextListOptions): ContextListing[] {
    this.#nameActiveSpan();
    return this.#contextCatalog.list(options, awakeContexts(this.ctx));
  }

  /** Who watches what in the catalog, asked as `listContexts` is: it records no wake. */
  catalogWatches(options: { verify?: boolean; plans?: boolean }): CatalogWatches {
    this.#nameActiveSpan();
    return this.#reactiveCatalog.watches(options);
  }

  /** A context woke, said what it does now, or went quiet: who watches the awake list hears of
   *  it. `closing` is the socket whose close is being handled. With no watcher this reads
   *  nothing. It never throws. */
  #awakeListChanged(path: string, closing?: WebSocket): void {
    try {
      if (!this.#reactiveCatalog.awakeWatched()) return;
      this.#reactiveCatalog.awakeChanged(path, awakeContexts(this.ctx, closing).get(path));
    } catch (error) {
      // the awake socket's accept, summary and close go on, whatever the watched copy does
      reportIssue("iterate-context.reactive-catalog", error, { path });
    }
  }

  #traceAlarm(
    reason: AlarmTrace["reason"],
    before: number | null,
    extra: Pick<AlarmTrace, "error" | "dueSchedules" | "runs"> = {},
  ) {
    // A pass that met a new version traces nothing: the stream refuses the append.
    if (this.#stream.versionEnded()) return;
    const delivery = this.#subscriptionDelivery.deadlines();
    const facets = this.#facetHost.snapshot();
    const trace: AlarmTrace = {
      at: Date.now(),
      reason,
      ...extra,
      alarm: { before, after: this.#alarmCoordinator.snapshot().armedAt },
      deadlines: {
        schedule: this.#stream.nextScheduledAppendAt(),
        delivery: delivery.slice(0, 32),
        deliveryOmitted: Math.max(0, delivery.length - 32),
        claims: this.#facetHost.deadlines(),
        ...this.#residency.deadlines(),
      },
      durableHead: this.#stream.highestDurableOffset(),
      facetWorkInFlight: facets.facetWorkInFlight,
      liveFacets: facets.liveFacetNames.slice(0, 32),
      borrowedRpcStubs: this.#rpcStubs.hasBorrowedRpcStubs(),
      libraryHoldsSocket: this.#connections.holdsOpenSocket(),
      libraryKeepsSocket: this.#connections.keepsOpenSocket(),
    };
    // Not through `append`: a trace is not activity, and must never fail an alarm pass.
    try {
      this.#stream.append({
        type: "events.iterate.com/itx/alarm-trace",
        ephemeral: true,
        payload: trace,
      });
    } catch (error) {
      reportIssue("iterate-context.alarm-trace", error, {
        reason,
        path: this.#durableObjectAddress.path,
      });
    }
  }

  #alarmStory(now: number): string {
    const { armedAt, passInProgress, lastPassStartedAt } = this.#alarmCoordinator.snapshot();
    const when = (at: number | null | undefined) =>
      at === null || at === undefined
        ? "none"
        : `${new Date(at).toISOString()} (${at <= now ? `${now - at} ms ago` : `in ${at - now} ms`})`;
    return [
      `alarm armed for ${when(armedAt)}`,
      `${passInProgress ? "a pass running since" : "this incarnation's last pass"} ${when(lastPassStartedAt)}`,
      `next schedule ${when(this.#stream.nextScheduledAppendAt())}`,
      `delivery claim ${when(this.#subscriptionDelivery.deadlines()[0]?.at)}`,
      `facet claim ${when(this.#facetHost.deadlines()[0]?.at)}`,
    ].join("; ");
  }

  #subscriptionList(): SubscriptionListEntry[] {
    return Object.entries(this.#allSubscriptions()).map(([name, s]) => {
      const cursor = this.#subscriptionDelivery.cursor(name);
      return {
        name,
        target: print(s.target),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.consumes && { consumes: s.consumes }),
        configuredAtOffset: s.configuredAtOffset,
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.afterOffset !== undefined && { afterOffset: s.afterOffset }),
        ...(s.ordered === false && { ordered: false as const }),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.filter && { filter: s.filter }),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.copy && { copy: s.copy }),
        ...this.#subscriptionDelivery.fanOutView(name),
        ...(s.hostedFacet && {
          hostedFacet: { ...s.hostedFacet, restarts: this.#facetHost.restarts(s.hostedFacet.name) },
        }),
        ...(cursor && {
          cursor: {
            confirmedOffset: cursor.confirmedOffset,
            attempt: cursor.attempt,
            // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
            ...(cursor.nextAttemptAtMs !== undefined && {
              nextAttemptAtMs: cursor.nextAttemptAtMs,
            }),
          },
        }),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.halted && { halted: s.halted }),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.heldBy && { heldBy: s.heldBy }),
        // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent field stays absent on the wire
        ...(s.personAppends && { personAppends: s.personAppends }),
      };
    });
  }

  // Nothing re-arms until the pass completes; a pass that dies is retried by the runtime.
  async alarm(): Promise<void> {
    this.#nameActiveSpan();
    this.#measureSize();
    const { armedAt: fired } = this.#alarmCoordinator.snapshot();
    const wokeAt = Date.now();
    // A run a dead incarnation left open is settled by this incarnation's wake record.
    const wakeRecordSettlesARun =
      !this.#stream.wakeRecorded() &&
      Object.keys(this.#stream.coreReducedState.scriptRuns).length > 0;
    const [schedule, delivery, facetClaim] = this.#durableAlarmDeadlines().map(
      (at) => at !== null && at <= wokeAt,
    );
    if (
      this.#runsOwedToTheAlarm.size === 0 &&
      !wakeRecordSettlesARun &&
      !(schedule || delivery || facetClaim)
    ) {
      const outcome = await this.#alarmCoordinator.pass(async () => {
        // Nothing durable is due, so this may be the alarm that an entry leaves until the catalog
        // has answered all that the context said of itself (context/awake.ts): the context then
        // says its summary again. No wake record: nothing happened here, and the summary is of
        // the log as it is. Inside the pass, so its next alarm is written once, when the pass ends.
        this.#awakeSocket.recover(wokeAt);
        await this.#residency.alarmPassStarted(wokeAt);
      });
      if (!outcome.ok) this.#recordAbandonedAlarm(fired, outcome);
      return;
    }
    let outcome: Awaited<ReturnType<AlarmCoordinator["pass"]>>;
    try {
      this.#awakeSocket.entered();
      outcome = await this.#alarmCoordinator.pass(async () => {
        await this.#residency.alarmPassStarted(wokeAt);
        // Recorded inside the hold, so a wake with nothing else owed ends with no alarm write.
        const { schedules, scriptRuns } = this.#stream.coreReducedState;
        this.#stream.appendWakeRecord(
          {
            cause: "alarm",
            due: [
              ...(schedule ? ["schedule" as const] : []),
              ...(delivery ? ["retry" as const] : []),
              ...(facetClaim ? ["claim" as const] : []),
              ...(this.#runsOwedToTheAlarm.size > 0 || wakeRecordSettlesARun
                ? ["run" as const]
                : []),
            ],
          },
          deepestCause([
            ...Object.values(schedules)
              .filter((row) => !row.failure && Date.parse(row.nextAt) <= wokeAt)
              .map((row) => this.#causeOfFiring(row)),
            this.#subscriptionDelivery.owedCause(wokeAt),
            this.#facetHost.owedCause(wokeAt),
            ...Object.values(scriptRuns).map((run) => run.cause),
          ]),
        );
        const runs = this.#startRunsOwedToTheAlarm();
        // Appended before any subscriber RPC: the same transaction removes the obligation, so an
        // eviction or a duplicate alarm cannot repeat it.
        const now = Date.now();
        const due = Object.values(this.#stream.coreReducedState.schedules)
          .filter((row) => !row.failure && Date.parse(row.nextAt) <= now)
          .sort(
            (a, b) =>
              Date.parse(a.nextAt) - Date.parse(b.nextAt) ||
              a.scheduledAtOffset - b.scheduledAtOffset,
          )
          .slice(0, 32);
        this.#traceAlarm("alarm-fired", fired, { dueSchedules: due.length, runs });
        for (const row of due) {
          if (this.#stream.coreReducedState.paused) break;
          if (
            this.#stream.coreReducedState.schedules[row.key]?.scheduledAtOffset !==
            row.scheduledAtOffset
          )
            continue;
          const payload = {
            key: row.key,
            scheduledAtOffset: row.scheduledAtOffset,
            at: row.nextAt,
          };
          const cause = this.#causeOfFiring(row);
          try {
            this.#appendAndRunCommittedEffects([
              ...row.events.map((event) => ({
                ...event,
                source: {
                  cause,
                  // A schedule set here from another context fires as that context's words.
                  ...(row.source?.origin && { origin: row.source.origin }),
                  schedule: {
                    ...payload,
                    ...((row.source?.processor || row.source?.principal) && {
                      definedBy: {
                        ...(row.source?.processor && { processor: row.source.processor }),
                        ...(row.source?.principal && { principal: row.source.principal }),
                      },
                    }),
                  },
                },
              })),
              { type: "events.iterate.com/itx/schedule-fired", payload, source: { cause } },
            ]);
            console.log({
              event: "scheduled-append.completed",
              namespace: "iterate-context",
              ...payload,
              count: row.events.length,
              latenessMs: now - Date.parse(row.nextAt),
            });
          } catch (error) {
            // A commit that landed before an effect threw keeps its completion for the runtime's
            // retry; otherwise the definition is parked visibly.
            if (
              this.#stream.coreReducedState.schedules[row.key]?.nextAt !== row.nextAt ||
              this.#stream.coreReducedState.schedules[row.key]?.scheduledAtOffset !==
                row.scheduledAtOffset
            ) {
              reportIssue("scheduled-append.effect-failed", error, {
                ...payload,
                path: this.#durableObjectAddress.path,
              });
              throw error;
            }
            this.#appendAndRunCommittedEffects([
              {
                type: "events.iterate.com/itx/schedule-failed",
                payload: { ...payload, error: String(error).slice(0, 2000) },
                source: { cause },
              },
            ]);
            reportIssue("scheduled-append.failed", error, {
              ...payload,
              path: this.#durableObjectAddress.path,
            });
          }
        }
        // Awaited, so the deadlines they leave are the ones derived after the pass.
        await this.#subscriptionDelivery.deliverEveryCursorSubscription();
        await this.#facetHost.reviveDueClaims();
      });
    } catch (error) {
      this.#traceAlarm("alarm-abandoned", fired, { error: String(error).slice(0, 256) });
      throw error;
    }
    if (outcome.ok) this.#traceAlarm("alarm-pass", fired);
    else this.#recordAbandonedAlarm(fired, outcome);
    this.#residency.outsideActivityEnded();
  }

  #recordAbandonedAlarm(
    fired: number | null,
    outcome: { error: unknown; retryAt: number; failures: number },
  ): void {
    this.#traceAlarm("alarm-abandoned", fired, { error: String(outcome.error).slice(0, 256) });
    reportIssue("iterate-context.alarm-failed", outcome.error, {
      name: this.#durableObjectAddress.name,
      path: this.#durableObjectAddress.path,
      retryAt: new Date(outcome.retryAt).toISOString(),
      failures: outcome.failures,
    });
  }

  async invoke(
    call: ItxExpressionInput,
    args: unknown[] = [],
    caller: Caller = { principal: null },
  ): Promise<unknown> {
    this.#nameActiveSpan();
    nameActiveSpanCall(callSpanAttributes(normalizedItxExpression(call), caller));
    const kind = caller.app ? "loaded" : caller.path ? "context" : "other";
    if (!caller.cause) caller = { ...caller, cause: newChain("a call") };
    // The gate's rules that the call brought are for this one call (`Caller.verbRules`).
    const { approvedAct, ...sent } = caller;
    const asCalled = this.#carriedVerbRules.entered(sent);
    caller = approvedAct ? { ...asCalled, approvedAct } : asCalled;
    // before the wake record: the output gate holds a read that is sent after a write
    this.#readAhead(caller, this.#carriedVerbRules.has(asCalled));
    if (this.#stream.woken()) this.#awakeSocket.entered();
    else {
      const expression = normalizedItxExpression(call);
      const name = expression.map(itxExpressionStepName).join(".");
      const wake = { cause: "call", caller: kind, call: name.slice(0, 200) } as const;
      if (!(bearsNoBirth(expression, name, args) && this.#unbornEntry(wake, caller.cause)))
        this.#wakeForACall(wake, caller.cause);
    }
    this.#residency.inboundCallStarted();
    // THE CALL USES THIS CONTEXT'S PINS UNTIL ITS ANSWER HAS ENDED, BODY AND ALL. A held
    // connection's socket and a lent stub are let go 30 s after the last use of them
    // (residency.ts), and an answer's body arrives over them after the call has answered: a
    // model's answer through a lent AI binding takes minutes. Until 26 Nov 2026 only the hop that
    // opened a connection counted, so every such body was cut 30 s after that hop ("ReadableStream
    // received over RPC disconnected prematurely").
    this.#residency.pinCallStarted();
    // An approved act's text is for this one call (`Caller.approvedAct`).
    let result: unknown;
    try {
      result = await (
        approvedAct
          ? this.#callerStorage.run(asCalled, () =>
              this.#itxExpressionResolver.invokeApproved(approvedAct, call, args),
            )
          : this.#invokeInProcess(call, args, asCalled)
      ).finally(() => {
        this.#residency.inboundCallEnded(caller.app === true);
        this.#settleEntryIn(0);
      });
    } catch (error) {
      this.#residency.pinCallEnded();
      throw error;
    }
    // Every Workers-RPC caller arrives here, so the caller's session ends with the call, whatever
    // the caller disposes.
    return untilBodyEnds(itxAnswerDetachedFromSession(result, call, args), (how) => {
      this.#residency.pinCallEnded();
      // a body that nobody reads must not keep the pins, and with them this context, for good
      if (how === "unread")
        console.warn({
          event: "iterate-context.answer-body-unread",
          path: this.#durableObjectAddress.path,
          call: normalizedItxExpression(call).map(itxExpressionStepName).join(".").slice(0, 200),
        });
    });
  }

  // THE FIRST CALL AFTER A WAKE WAITS FOR NO WRITE OF ITS ENTRY. An entry wrote the wake record and
  // the alarm of the awake socket, and the output gate held the call of a facet, and then the
  // answer, until both were confirmed: some 25 ms (1 Dec 2026, iterate.com, context in LHR). Both
  // are owed instead (`Stream.oweWakeRecord` says when a record can be): in a turn after the call's
  // answer was handed back, or `ENTRY_SETTLES_AFTER_MS` after the entry under a call that takes
  // longer, the wake is said (`#wakeSaid`) and the socket's alarm written, so that a context at long
  // work is in the catalog of the awake ones. The incarnation's first durable append writes the
  // record (`Stream.append`), whenever it comes; an incarnation that has none stores no record. A
  // row that names an RPC stub is swept at the wake, so a context that has one records its wake at
  // the entry: the call must not meet a stub that died with the last incarnation.
  #entryOwed: ReturnType<typeof setTimeout> | undefined;

  #wakeForACall(wake: Parameters<Stream["appendWakeRecord"]>[0], cause: Cause | undefined): void {
    if (this.#entryOwed !== undefined) return;
    if (
      rpcStubKeysNamed(this.#rowsForRpcStubCensus()).size > 0 ||
      !this.#stream.oweWakeRecord(wake, cause)
    ) {
      this.#stream.appendWakeRecord(wake, cause);
      this.#awakeSocket.entered();
      return;
    }
    this.#settleEntryIn(ENTRY_SETTLES_AFTER_MS, true);
  }

  #settleEntryIn(ms: number, entry = false): void {
    if (!entry && this.#entryOwed === undefined) return;
    clearTimeout(this.#entryOwed);
    this.#entryOwed = setTimeout(() => {
      this.#entryOwed = undefined;
      try {
        this.#stream.announceOwedWake();
      } catch (error) {
        // nothing waits for this turn: a wake that could not be said is reported
        reportIssue("iterate-context.owed-wake-record-failed", error, {
          name: this.#durableObjectAddress.name,
          path: this.#durableObjectAddress.path,
        });
      }
      this.#awakeSocket.entered();
    }, ms);
  }

  // A thrown error can lose its `code` between runtimes (since workerd v1.20261030.1), and a gradual
  // rollout runs two at once; a return value arrives whatever the runtimes.
  async invokeSafe(
    call: ItxExpressionInput,
    args: unknown[] = [],
    caller: Caller = { principal: null },
  ) {
    // A CALL THAT WAS ROUTED BY A TABLE VERSION RUNS ONLY WHEN THAT VERSION IS THIS TABLE'S NOW
    // (./context/rule-snapshots.ts `StaleTable`). Else the answer is the table, as a read of it
    // answers, and the call has not run: nothing is recorded, and no wake is. Said in the
    // envelope, which loaded code's answer cannot be. A version of another context's table (a
    // caller that a deploy has not reached sent it on) says nothing here.
    const { ifTable, ...sent } = caller;
    if (ifTable) caller = sent;
    if (ifTable?.at === this.#durableObjectAddress.path) {
      const table = this.#tableUnless(ifTable.version);
      if (table.rules) return { ok: false as const, staleTable: table };
    }
    try {
      const data = (await this.invoke(call, args, caller)) as Partial<Disposable> | undefined;
      // Never add a disposer to every answer: workerd would keep this context open after each call.
      return {
        ok: true as const,
        data,
        ...(data?.[Symbol.dispose] && { [Symbol.dispose]: data[Symbol.dispose] }),
      };
    } catch (error) {
      const code = errorCode(error);
      if (error instanceof Error && code) {
        const data = "data" in error ? error.data : undefined;
        return { ok: false as const, error: { code, message: error.message, data } };
      }
      throw error;
    }
  }

  // At most once: neither recorded nor reserved when an earlier attempt reserved and recorded nothing.
  reserveSend(key: string): { recorded?: StreamEvent; reserved: boolean } {
    this.#nameActiveSpan();
    const row = this.#stream.storage.readEventByIdempotencyKey(key);
    if (row)
      return {
        recorded: {
          ...(JSON.parse(row.body) as object),
          offset: row.offset,
          path: this.#durableObjectAddress.path,
        } as StreamEvent,
        reserved: false,
      };
    if (this.ctx.storage.kv.get(`send:${key}`)) return { reserved: false };
    this.ctx.storage.kv.put(`send:${key}`, true);
    return { reserved: true };
  }
  releaseSend(key: string): void {
    this.#nameActiveSpan();
    this.ctx.storage.kv.delete(`send:${key}`);
  }
  // A read alone: a fact under the key, or a `send:` row (`reserveSend` puts one).
  sentBefore(key: string): boolean {
    this.#nameActiveSpan();
    return (
      !!this.#stream.storage.readEventByIdempotencyKey(key) ||
      !!this.ctx.storage.kv.get(`send:${key}`)
    );
  }

  recordLoopLimit(cause: unknown, message: string): void {
    const refused = parseCause(cause);
    if (!refused || this.#stream.highestDurableOffset() === 0) return;
    this.#inboundRequestInOneTurn("recordLoopLimit");
    this.#stream.recordLoopLimit(refused, String(message));
  }

  // A name is resolved as the platform; its producer runs as the loaded code of the context whose
  // rule named it.
  async #namedWorker(source: ItxExpressionInput): Promise<NamedWorker> {
    // Cached, since a facet resolves its source on every push: valid while the table is the same
    // committed object and until the first snapshot it read expires.
    const rules = this.#stream.coreReducedState.itxExpressionRewriteRules;
    const key = JSON.stringify(source);
    let known = this.#namedWorkers.get(key);
    const now = Date.now();
    if (!known || known.rules !== rules || now >= known.validUntil) {
      // Root-anchored expressions (`["itx", ["cd", "/"], ...]`) on a context with no own rewrite
      // rules resolve identically across every context DO on this isolate until `validUntil`.
      const rootAnchored =
        Object.keys(rules).length === 0 &&
        Array.isArray(source) &&
        source[0] === "itx" &&
        Array.isArray(source[1]) &&
        source[1][0] === "cd" &&
        source[1][1] === "/";
      let sharedCache = rootAnchored ? sharedNamedWorkersByEnv.get(this.env) : undefined;
      const shared = sharedCache?.get(key);
      if (shared && now < shared.validUntil) {
        known = { rules, ...shared };
      } else {
        const resolved = await this.#callerStorage.run(
          { principal: null, cause: this.#caller.cause },
          () => this.#itxExpressionResolver.namedWorker(source),
        );
        known = { rules, ...resolved };
        if (rootAnchored) {
          if (!sharedCache) {
            sharedCache = new Map();
            sharedNamedWorkersByEnv.set(this.env, sharedCache);
          }
          if (sharedCache.size >= 100) sharedCache.clear();
          sharedCache.set(key, resolved);
        }
      }
      if (this.#namedWorkers.size >= 100) this.#namedWorkers.clear();
      this.#namedWorkers.set(key, known);
    }
    const { at, spec, vouched } = known;
    const { cause } = this.#caller;
    return {
      spec,
      vouched,
      invoke: (call) =>
        at === this.#durableObjectAddress.path
          ? this.#invokeInProcess(call, [], { principal: null, app: true, cause })
          : this.#reach.loadedCodeAt(at, cause)(call),
    };
  }

  readonly #namedWorkers = new Map<
    string,
    { rules: object; at: string; spec: unknown; vouched: boolean; validUntil: number }
  >();

  // What a producer under its caller's own `cacheKey` is scoped by when it is a call of the
  // published config (`publishedConfigCall`). Kept as a worker's name is: a facet asks on every
  // start and `workers.get` on every call.
  async #keyScopeOf(source: ItxExpressionInput): Promise<string | undefined> {
    const rules = this.#stream.coreReducedState.itxExpressionRewriteRules;
    const key = JSON.stringify(source);
    let known = this.#keyScopes.get(key);
    if (!known || known.rules !== rules || Date.now() >= known.validUntil) {
      const resolved = await this.#callerStorage.run(
        { principal: null, cause: this.#caller.cause },
        () => this.#itxExpressionResolver.publishedConfigCall(source),
      );
      known = { rules, ...resolved };
      if (this.#keyScopes.size >= 100) this.#keyScopes.clear();
      this.#keyScopes.set(key, known);
    }
    return known.scope;
  }

  readonly #keyScopes = new Map<
    string,
    { rules: object; scope: string | undefined; validUntil: number }
  >();

  // WHAT THE NEXT CALL WOULD WAIT FOR IS READ BEFORE THE CALL ASKS (./context/read-ahead.ts). A
  // call of a facet waits for the gate's verb rules and then for the table that names the facet's
  // worker, each kept 5 s: after 5 s of quiet that was two round trips, one after the other
  // (measured 1 Dec 2026 on iterate.com: 20 to 40 ms and 20 ms, of a call that takes 15 to 35 ms
  // warm). Begun by a read of this context's table, which a caller sends before its call, and by
  // the call's own entry. Nothing is kept for longer than it was: the rules are the read's that
  // the call would have made, and a named worker's answer ends when its snapshot does.
  #readAhead(caller?: Caller, broughtVerbRules = false): void {
    const gate = itxHost().acts;
    if (gate && !caller?.platform && !broughtVerbRules)
      this.#verbRulesAhead.begin(() => gate.verbRules());
    const rules = this.#stream.coreReducedState.itxExpressionRewriteRules;
    for (const [key, known] of this.#namedWorkers)
      if (known.rules === rules && Date.now() >= known.validUntil) {
        // gone until it resolves again: a name that no longer resolves is not asked for again
        this.#namedWorkers.delete(key);
        this.ctx.waitUntil(
          this.#namedWorker(JSON.parse(key) as ItxExpressionInput).catch(() => undefined),
        );
      }
  }
  readonly #verbRulesAhead = new ReadAhead<readonly ActRule[]>();
  readonly #carriedVerbRules = new CarriedVerbRules();

  #invokeInProcess(call: ItxExpressionInput, args: unknown[], caller: Caller): Promise<unknown> {
    return this.#callerStorage.run(caller, () => this.#itxExpressionResolver.invoke(call, ...args));
  }
  // A producer is loaded code's word: walled on its input and on every row it appends.
  #invokeAsLoadedCode(call: ItxExpressionInput): Promise<unknown> {
    return this.#invokeInProcess(call, [], {
      principal: null,
      app: true,
      cause: this.#caller.cause,
    });
  }
  // The wake record of a firing goes under it too: else, deeper than a continuation's event, it
  // is the parent of the step's next set (`causeOfDelivery`), and the job deepens each firing.
  #causeOfFiring(row: Parameters<typeof causeOfFiring>[0]): Cause | undefined {
    return causeOfFiring(row, this.#durableObjectAddress.path, (offset) => {
      const [event] = this.#stream.read(offset - 1, 1).events;
      return event?.offset === offset ? event : undefined;
    });
  }

  readonly #callerStorage = new AsyncLocalStorage<Caller>();
  get #caller(): Caller {
    return this.#callerStorage.getStore() ?? { principal: null };
  }

  // A body still streaming after the Response is handed back is not counted as an inbound call.
  async fetch(request: Request): Promise<Response> {
    this.#nameActiveSpan();
    const fromLoadedCode = request.headers.get(ITX_APP_HEADER) !== null;
    // Before the wake record: an awake socket wakes the accepting context for one turn that writes
    // nothing. Loaded code dials none, as it attaches no pager.
    if (!fromLoadedCode) {
      const awake = acceptAwakeWebSocket(this.ctx, this.#durableObjectAddress.path, request);
      if (awake) {
        if (awake.status === 101)
          this.#awakeListChanged(
            decodeURIComponent(request.headers.get(AWAKE_WEBSOCKET_HEADER) || ""),
          );
        return awake;
      }
      // A watch of the catalog, dialled by a session's end (context/catalog-watch.ts): the kernel's
      // own dial, as the awake socket is. A request that names an expression is a caller's `fetch`
      // and is none: no session and no code opens a watch socket by a header.
      if (
        request.headers.has(CATALOG_WATCH_HEADER) &&
        !request.headers.has(ITX_EXPRESSION_FETCH_HEADER)
      )
        return this.#durableObjectAddress.path === AWAKE_CONTEXT_PATH
          ? this.#reactiveCatalog.acceptWatchWebSocket()
          : new Response(`only ${AWAKE_CONTEXT_PATH} accepts a watch socket\n`, { status: 404 });
    }
    const kind = fromLoadedCode ? "loaded" : "other";
    const wake = { cause: "call", caller: kind, call: "fetch" } as const;
    const cause = parseCause(request.headers.get(ITERATE_CAUSE_HEADER));
    // A follow's attach bears no context: a live callback's row is ephemeral, and a lend whose
    // rows are durable bears it with them.
    if (!(isRpcStubPagerAttach(request, fromLoadedCode) && this.#unbornEntry(wake, cause))) {
      this.#awakeSocket.entered();
      this.#stream.appendWakeRecord(wake, cause);
    }
    this.#residency.inboundCallStarted();
    return this.#serveFetch(request).finally(() =>
      this.#residency.inboundCallEnded(fromLoadedCode),
    );
  }

  async #serveFetch(request: Request): Promise<Response> {
    const app = request.headers.get(ITX_APP_HEADER) !== null;
    // Loaded code gets neither the pager nor the fetch upgrade: both append rows past every table.
    if (!app) {
      const before = this.#stream.coreReducedState;
      this.#attachWritesSnapshotRows = false;
      const pager = this.#rpcStubs.acceptRpcStubPagerWebSocket(request);
      if (pager) {
        // A subscription's attach writes no rule, so it does not wait for a provide's fence.
        await this.#waitOutOlderSnapshots(before, this.#attachWritesSnapshotRows);
        return pager;
      }
      const upgradeLeg = this.#rpcStubFetch.acceptFetchUpgradeLeg(request);
      if (upgradeLeg) return upgradeLeg;
    }
    const itxExpressionHeader = request.headers.get(ITX_EXPRESSION_FETCH_HEADER);
    // oxlint-disable-next-line iterate/simple-truthiness-check -- an untrusted HTTP header: present (even empty) selects an itx-expression fetch, absent (null) routes to egress — that distinction must not collapse
    if (itxExpressionHeader !== null) {
      try {
        const itxExpression = parseFetchExpression(itxExpressionHeader);
        const headers = new Headers(request.headers);
        headers.delete(ITX_EXPRESSION_FETCH_HEADER);
        headers.delete(ITX_APP_HEADER);
        const caller = callerOfStampedRequest(request, headers, app);
        const forwarded = new Request(
          requestWithOwnedBody(request, `iterate-context ${this.#durableObjectAddress.name}`),
          { headers },
        );
        const result = await this.#callerStorage.run(caller, () =>
          this.#itxExpressionResolver.invoke(itxExpressionEndingInFetch(itxExpression), forwarded),
        );
        return result instanceof Response
          ? result
          : new Response(`expression fetch: ${JSON.stringify(result)}\n`);
      } catch (error) {
        return expressionFetchErrorAnswer(error, itxExpressionHeader, this.#durableObjectAddress.path);
      }
    }
    if (app) return new Response("loaded code's fetch names no expression\n", { status: 404 });
    return new Response("a context's fetch names no expression\n", { status: 404 });
  }

  #egress(request: Request, options?: { signFor?: string }): Promise<Response> {
    const run = () =>
      egress(request, {
        cause: this.#caller.cause,
        path: this.#durableObjectAddress.path,
        ...options,
      });
    if (this.#durableObjectAddress.path === "/") return run();
    return withTrackedActivity(
      describeFetchActivity(request, options),
      {
        push: (entry, createdAt) => this.#activityStack.push(entry, { createdAt }),
        pop: (key) => this.#activityStack.pop({ key }),
      },
      run,
    );
  }

  /** Receives best-effort live activity push/pop notifications from `statelessResolverFor`.
   *  Root (`/`) and unborn or asleep contexts ignore notifications without touching storage. */
  reportActivity(rawReport: unknown): void {
    this.#nameActiveSpan();
    if (
      this.#durableObjectAddress.path === "/" ||
      this.#stream.highestDurableOffset() === 0 ||
      !this.#stream.woken()
    )
      return;
    const parsed = ContextActivityReport.safeParse(rawReport);
    if (!parsed.success) return;
    if (parsed.data.kind === "push") {
      this.#activityStack.push(parsed.data.entry, {
        createdAt: parsed.data.createdAt,
        runOffset: parsed.data.runOffset,
      });
      return;
    }
    this.#activityStack.pop({ key: parsed.data.key });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.#nameActiveSpan();
    // A context's summary: one durable row written, live activities kept on the socket attachment.
    if (isAwakeWebSocket(this.ctx, ws)) {
      const { path, activities: saidBefore } = awakeContextOf(ws);
      // WHAT THE CONTEXT IS ANSWERED (context/awake.ts). `kept`: the catalog has its row.
      // `refused`: the message is no summary. `failed`: the catalog could not keep it, and the
      // context says it again. The copy that answers watched queries is ABOVE the catalog: a
      // write that it cannot make it records and makes again itself
      // (context/reactive-catalog.ts `keep`), and the catalog's row stands in every case. Only a
      // copy that cannot even record its debt has the context say its summary again.
      let answer = AWAKE_SUMMARY_KEPT;
      try {
        const kept = this.#contextCatalog.store(path, typeof message === "string" ? message : "");
        setAwakeActivities(ws, kept.activities);
        if (JSON.stringify(kept.activities || []) !== JSON.stringify(saidBefore || []))
          this.#awakeListChanged(path);
        if (kept.row) this.#reactiveCatalog.keep(kept.row);
      } catch (error) {
        if (error instanceof NotASummary) {
          answer = AWAKE_SUMMARY_REFUSED;
          console.info({
            event: "context.catalog-summary-refused",
            path,
            message: error.message,
          });
        } else {
          answer = AWAKE_SUMMARY_FAILED;
          reportIssue("iterate-context.catalog-summary", error, { path });
        }
      }
      // The context waits for this before it closes its socket. The runtime holds it until the
      // row is durable.
      try {
        ws.send(answer);
      } catch {
        // a socket that is closing: the context says its summary again
      }
      return;
    }
    if (this.#reactiveCatalog.isWatchWebSocket(ws))
      return this.#reactiveCatalog.handleWatchMessage(ws, message);
    this.#inboundRequestInOneTurn("webSocketMessage");
    this.#rpcStubFetch.handleWebSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.#nameActiveSpan();
    // An awake socket that closed is off the list already: no wake record, no entry.
    if (isAwakeWebSocket(this.ctx, ws)) {
      // echoed, as fetch-upgrade.ts `handleWebSocketClose` says why
      try {
        ws.close(1000, "closed");
      } catch {
        // already closing
      }
      this.#awakeListChanged(awakeContextOf(ws).path, ws);
      return;
    }
    if (this.#reactiveCatalog.isWatchWebSocket(ws))
      return this.#reactiveCatalog.handleWatchClose(ws);
    this.#inboundRequestInOneTurn("webSocketClose");
    if (this.#rpcStubFetch.handleWebSocketClose(ws, code, reason)) return;
    this.#rpcStubs.rpcStubPagerClosed(ws, code);
  }
  webSocketError(ws: WebSocket): void {
    this.#nameActiveSpan();
    this.webSocketClose(ws, 1006, "transport error");
  }

  // A Workers-RPC stub is a callable Proxy on the wire: it cannot be validated structurally.
  lendRpcStub(input: { rpcStubKey: string; stub: unknown }): void {
    this.#inboundRequestInOneTurn("lendRpcStub");
    this.#rpcStubs.lendRpcStub({
      rpcStubKey: input.rpcStubKey,
      stub: input.stub as BorrowedRpcStub,
    });
  }
}

type Requester = Pick<OnBehalfOf, "principal" | "grant" | "via" | "turn" | "session">;

// A script's own request carries `source.onBehalfOf`, which the append stamped after verifying its
// token. None for a run no person asked for.
function requesterOf(event: StreamEvent): Requester | undefined {
  const { principal, grant, via, onBehalfOf } = event.source;
  if (principal) return { principal, grant, via };
  if (onBehalfOf) {
    const { principal: person, grant: theirs, via: page, turn, session } = onBehalfOf;
    return { principal: person, grant: theirs, via: page, turn, session };
  }
  return undefined;
}
