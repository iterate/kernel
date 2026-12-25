import { AsyncLocalStorage } from "node:async_hooks";
import {
  codedError,
  errorCode,
  ITERATE_CAUSE_HEADER,
  releaseRpcSessions,
  gadgetOfLend,
  LEND_CONNECTED,
  LEND_ENDED,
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
  LendEnd,
  ContextListing,
  ContextListOptions,
  ReadEventsOptions,
  RewriteRuleListEntry,
  StreamPage,
  SubscriptionListEntry,
} from "iterate/api";
import { RunRequested, type RunOrigin, type RunSettlement } from "iterate/stream/run";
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
import { FacetHandle, RpcStubHandle, itxAnswerDetachedFromSession, rpcSuccess } from "./context/dispatch.ts";
import { FACET_LINE_KEY, type FacetLineLease } from "./context/facet-line.ts";
import {
  isSessionOf,
  mintOnBehalfOf,
  SESSION_HEAD_EVENTS,
  turnProblem,
  type OnBehalfOf,
} from "./on-behalf-of.ts";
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
  type Registration,
  isRegisteredLend,
} from "./context/rpc-stubs.ts";
import { RpcStubFetchServer } from "./context/fetch-upgrade.ts";
import { waitForEventOnContext } from "./context-stub.ts";
import { PRUNED_TYPES, Stream, type ReachableContext } from "./stream/stream.ts";
import { ALARM_MAX_REARMS, AlarmCoordinator } from "./alarm-coordinator.ts";
import { ancestorPathsOf, DurableObjectNameCodec } from "./context/paths.ts";
import { expressionFetchErrorAnswer } from "./unavailable.ts";
import { contexts, deployId, itxEntrypointFor, itxHost, type LibraryItx } from "./host.ts";
import { untilBodyEnds } from "./context/answer-body.ts";
import { executeScript, runSettlementOf, settlementOfRun } from "./context/run.ts";
import { measureAppendReceipt, measureContextReady, measureEvent, metrics } from "./metrics.ts";
import {
  ItxExpressionResolver,
  REWRITE_BUDGET,
  runContextOf,
  describeRewriteRules,
  rowsNamingRpcStub,
  refuseLiftingAJail,
  rpcStubKeysNamed,
  implicitRootsAt,
  leftToTheBuiltIn,
  namesTakenAway,
  rulesChangeNeedsCommitWait,
  refuseMoreArguments,
  type ItxExpressionRewriteRule,
} from "./context/itx-expression-rewriting.ts";
import { buildBuiltIns } from "./context/built-ins.ts";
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
import { activeContextActivities, ContextActivityTracker } from "./context/context-activity-stack.ts";
import {
  ContextCatalog,
  NotASummary,
  type ContextSummaryMessage,
} from "./context/context-catalog.ts";
import { CONTEXT_DESCRIBED_TYPE, ContextSummaryTracker } from "./context/context-summary.ts";
import {
  CONTEXT_AWAKE_CHANGED_TYPE,
  CONTEXT_SUMMARY_UPDATED_TYPE,
} from "./stream/core-events.ts";
import { egress } from "./context/egress.ts";
import {
  SNAPSHOT_TTL_MS,
  UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS,
  type RulesSnapshotAnswer,
} from "./context/rule-snapshots.ts";
import {
  ROOT_TABLE_FORMAT,
  RootTableEncoding,
  observeRootWrites,
  observeWakeWrite,
  rootReplySpan,
  type RootStartup,
} from "./context/root-table.ts";
import { SubscriptionDelivery, type DeliveryDeadline } from "./stream/subscription-delivery.ts";
import { requestWithOwnedBody } from "./request-body.ts";

const BEARS_NO_BIRTH: ReadonlySet<string> = new Set([
  "read",
  "append of ephemerals",
  "webSocketMessage",
  "webSocketClose",
  ...["itx", "itx.builtins"].flatMap((at) => [`${at}.readEvents`, `${at}.waitForEvent`]),
]);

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
  facetPinned: boolean;
};

export type Env = object;

type RevocationFence = { until: number; takenAway: ItxExpressionPrefix[] };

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
const ROOT_CONFIG_NAME = JSON.stringify(["itx", ["cd", "/"], "config"]);

let rootStartsInIsolate = 0;
// An older context in this isolate rules out a new isolate for this
// startup. The converse does not hold. Loading can predate any context.
let firstContextAt: number | undefined;

export class IterateContextDurableObject extends DurableObject<Env> {
  readonly #initializingAt = Date.now();
  readonly #durableObjectAddress = iterateContextAddressOf(this.ctx);
  readonly #implicitRoots = implicitRootsAt(this.#durableObjectAddress.path);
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
    ruleFor: (key) => this.#stream.coreReducedState.itxExpressionRewriteRules[key],
    revokeRegistration: (key, reason) => this.#sayLendEnded(key, reason),
    lostRegistrationFor: key => this.ctx.storage.kv.get<UnsetByClose>(`rpc-stub-unset:${key}`)?.lost,
    registrationFor: (key) => this.#registrationFor(key),
    appendEvents: (events, lend) => {
      const { rpcStubKey, registration, redial, onlyFrom, lenderStamp, kind, presentation } = lend;
      this.#attachWritesSnapshotRows = events.some((event) => SNAPSHOT_ROW_TYPES.has(event.type));
      const record = `rpc-stub-unset:${rpcStubKey}`;
      const ephemeralOnly = events.length > 0 && events.every((event) => event.ephemeral);
      appendAtAttach({
        events,
        redial,
        onlyFrom,
        rows: this.#stream.coreReducedState,
        liveSubscriptions: this.#subscriptionDelivery.liveSubscriptions(),
        record: ephemeralOnly
          ? { read: () => undefined, end: () => {} }
          : {
              read: () => this.ctx.storage.kv.get<UnsetByClose>(record),
              end: () => void this.ctx.storage.kv.delete(record),
            },
        append: (kept) =>
          void this.#appendAndRunCommittedEffects(
            kept.map((event) =>
              stampCaller(
                event,
                lenderStamp || { principal: null },
                this.#durableObjectAddress.path,
              ),
            ),
          ),
      });
      if (redial) return;
      const grant = lenderStamp?.grant;
      if (!kind) this.#sayLendEnded(rpcStubKey, "replaced");
      if (!isRegisteredLend(lend)) return;
      // Public receipts identify an object. Only its private pager can recover it.
      const owner: Registration = { pager: registration, registration: crypto.randomUUID(), grant, gadget: kind, presentation };
      this.ctx.storage.kv.put(`lend-gadget:${rpcStubKey}`, owner);
      if (!kind) return;
      return this.#sayLendFact(rpcStubKey, kind, {
        registration: owner.registration,
        gadget: kind,
        ...(!grant?.startsWith("key:") && lenderStamp?.principal && { actor: lenderStamp.principal.actor }),
        ...(grant && { lentBy: grant }),
        ...(grant?.startsWith("key:") && lenderStamp?.approvedBy && { approvedBy: lenderStamp.approvedBy }),
      }, presentation);
    },
    liveSubscriptionFor: (rpcStubKey) => {
      if (!rpcStubKey.startsWith("subscription:")) return undefined;
      const name = rpcStubKey.slice("subscription:".length);
      const row = this.#subscriptionDelivery.liveSubscriptions().get(name);
      return row ? { name, row } : undefined;
    },
    rejectLiveSubscription: ({ name, row }, previous) => {
      // Only the row that was refused: a row that replaced it since is somebody else's.
      if (this.#subscriptionDelivery.liveSubscriptions().get(name) !== row) return;
      if (previous) return this.#subscriptionDelivery.restoreLiveSubscriptions([previous]);
      this.#appendAndRunCommittedEffects([
        {
          type: "events.iterate.com/itx/subscription-configured",
          ephemeral: true,
          payload: { name, target: null, ifConfiguredAtOffset: row.configuredAtOffset },
        },
      ]);
    },
    headOffset: () => this.#stream.highestDurableOffset(),
    onPresence: (kind, rpcStubKey) => this.#sayRpcStubPresence(kind, rpcStubKey),
    unsetWhatNamesRpcStub: (rpcStubKey, reason) =>
      this.#unsetWhatNamesRpcStub(rpcStubKey, reason),
  });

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

  #registrationFor(key: string): Registration | undefined {
    return this.ctx.storage.kv.get<Registration>(`lend-gadget:${key}`);
  }

  #sayLendEnded(key: string, reason: LendEnd): Registration | undefined {
    const owner = this.#registrationFor(key);
    if (!owner) return;
    this.ctx.storage.kv.delete(`lend-gadget:${key}`);
    if (owner.gadget) void this.#sayLendFact(key, owner.gadget, { reason }, owner.presentation);
    return owner;
  }

  // The catalogue observes registered apps. Binding and recovery never replay its events.
  readonly #lendFacts = new Map<string, Promise<boolean>>();
  #sayLendFact(key: string, kind: string, fact: Record<string, unknown>, presentation?: Registration["presentation"]) {
    const origin = this.#durableObjectAddress.path;
    const path = gadgetOfLend(origin, key);
    if (!path) throw codedError("INVALID_INPUT", "invalid app address");
    const online = !("reason" in fact);
    const type = online ? LEND_CONNECTED : LEND_ENDED;
    const gadget = {
      ...presentation, kind, address: key, online,
      ...(online && { registration: fact.registration, ...(typeof fact.actor === "string" && { actor: fact.actor }) }),
    };
    const payload = { rpcStubKey: key, ...fact };
    // Key both events so contextReach can retry a transient failure once, even
    // after an acknowledgement was lost. Later facts still wait for this pair.
    const id = crypto.randomUUID();
    const previous = this.#lendFacts.get(path) ?? Promise.resolve(true);
    const said = previous
      .then(() =>
        this.#reach.contextOf(path).invoke(
          ["itx", "builtins", ["append",
            { type, payload, source: { origin }, idempotencyKey: id },
            { type: CONTEXT_DESCRIBED_TYPE, payload: { metadata: { gadget } }, source: { origin }, idempotencyKey: id + "/description" },
          ]],
          [],
          { principal: null, platform: true },
        ),
      )
      .then(
        () => true,
        (error: unknown) => {
          console.error({ event: "context.lend-fact-failed", path, type, error: String(error) });
          return false;
        },
      );
    this.#lendFacts.set(path, said);
    this.ctx.waitUntil(said.then(() => {
      if (this.#lendFacts.get(path) === said) this.#lendFacts.delete(path);
    }));
    return said;
  }

  #unsetWhatNamesRpcStub(rpcStubKey: string, reason: LendEnd): void {
    const owner = this.#sayLendEnded(rpcStubKey, reason);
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
    const unset = (event: StreamEventInput) => {
      try {
        this.#appendAndRunCommittedEffects([event]);
      } catch {
      }
    };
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
    // Record the automatic unset after its synchronous rewrite effects.
    if (ruleUnsets.length + durableSubscriptionNames.length + fetchRouteNames.length > 0)
      this.ctx.storage.kv.put<UnsetByClose>(`rpc-stub-unset:${rpcStubKey}`, {
        ...(owner?.registration && reason === "lost" && {
          lost: { pager: owner.pager, grant: owner.grant, gadget: owner.gadget },
        }),
        rules: ruleUnsets.map(({ match }) => print(match)),
        subscriptions: durableSubscriptionNames,
        fetchRoutes: fetchRouteNames,
      });
  }

  #allSubscriptions() {
    return {
      ...Object.fromEntries(this.#subscriptionDelivery.liveSubscriptions()),
      ...this.#stream.coreReducedState.subscriptions,
    };
  }

  #rowsForRpcStubCensus() {
    const { itxExpressionRewriteRules, fetchRoutes } = this.#stream.coreReducedState;
    return {
      implicitRoots: this.#implicitRoots,
      rules: Object.values(itxExpressionRewriteRules),
      subscriptions: this.#allSubscriptions(),
      fetchRoutes,
    };
  }

  // A deploy kills every hibernatable socket silently, and a pause refuses an un-set, so the wake and
  // the resume treat every key with no transport as dropped: what a lender does not re-dial within
  // the drop's grace is un-set.
  #unsetWhatNamesDeadRpcStubs(committedEvents: StreamEvent[], wake: boolean): void {
    const sweep =
      wake || committedEvents.some((event) => event.type === "events.iterate.com/itx/resumed");
    if (!sweep) return;
    const named = rpcStubKeysNamed(this.#rowsForRpcStubCensus());
    queueMicrotask(() => {
      const present = new Set(this.#rpcStubs.listRpcStubKeys());
      for (const rpcStubKey of named)
        if (!present.has(rpcStubKey)) this.#rpcStubs.rpcStubPagerLost(rpcStubKey);
    });
  }

  #endLiveSubscriptionsWithNoRow(committedEvents: StreamEvent[], wake: boolean): void {
    const mayHaveLostARow =
      wake ||
      committedEvents.some(
        (event) =>
          event.type === "events.iterate.com/itx/resumed" ||
          event.type === "events.iterate.com/itx/rewrite-rule-configured" ||
          event.type === "events.iterate.com/itx/fetch-route-configured" ||
          (event.type === "events.iterate.com/itx/subscription-configured" &&
            (!event.ephemeral ||
              (event.payload as { target?: unknown } | undefined)?.target === null)),
      );
    if (!mayHaveLostARow) return;
    queueMicrotask(() => {
      const ended = this.#rpcStubs.endSubscriptionPagersNotNamed(() =>
        rpcStubKeysNamed(this.#rowsForRpcStubCensus()),
      );
      if (ended.length > 0)
        console.info({ event: "context.live-subscriptions-ended-with-no-row", ended });
    });
  }

  #wakeSwept = false;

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
    const firstContext = (firstContextAt ??= this.#initializingAt);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(
        RPC_STUB_PAGER_KEEPALIVE_REQUEST,
        RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
      ),
    );
    const startedAt = Date.now();
    const ready = this.ctx.blockConcurrencyWhile(async () => {
      const alarmAt = await this.ctx.storage.getAlarm();
      this.#alarmCoordinator.restore(alarmAt);
      if (this.#stream.owesEmptying()) this.#emptyWhatTheEarlierVersionLeft();
      this.#restoreUnstartedRuns();
      // Restore in-memory live-callback subscriptions from hibernatable pager sockets (zero SQLite I/O).
      this.#subscriptionDelivery.restoreLiveSubscriptions(this.#rpcStubs.liveSubscriptions());
      const facetsStartedAt = Date.now();
      await this.#residency.resetUnclaimedFacetsAtBirth();
      const facetsMs = Date.now() - facetsStartedAt;
      // A pending incarnation write can hold every subsequent outbound RPC.
      // Warm only the table. Never await a prediction or open a processor here.
      let predictedAt: number | undefined;
      try {
        if (
          // An overdue alarm often performs only bookkeeping and emits no wake.
          (alarmAt === null || alarmAt > Date.now()) &&
          this.#facetHost.hasGuardedRootWakeProcessor()
        )
          predictedAt = this.#reach.predictWakeRoot();
      } catch (error) {
        reportIssue("iterate-context.wake-prediction", error);
      }
      this.#stream.storage.countIncarnation();
      if (predictedAt !== undefined)
        observeWakeWrite(this.ctx.storage, this.#metrics, predictedAt);
      if (this.#stream.highestDurableOffset() > 0)
        this.#snapshotLeaseUntil = Date.now() + SNAPSHOT_TTL_MS + 250;
      this.#alarmCoordinator.rearmIfOverdue(Date.now());
      const readyAt = Date.now();
      this.#wakeTook = { wakeMs: readyAt - startedAt, facetsMs };
      // Snapshot calls can arrive long before the first wake record. Match
      // the first JS timestamp here to the receiving object's trace clock.
      if (this.#durableObjectAddress.name === "/") {
        this.#rootStartup = {
          firstMs: this.#initializingAt,
          readyMs: readyAt,
          facetsMs,
          setupMs: facetsStartedAt - startedAt,
          startsInIsolate: ++rootStartsInIsolate,
          priorContextMs: this.#initializingAt - firstContext,
          guarded: this.#facetHost.rootBirthGuardCount(),
        };
        this.#metrics("rule_snapshot.root_ready_ms", [
          readyAt - this.#initializingAt,
          startedAt - this.#initializingAt,
          facetsStartedAt - startedAt,
          facetsMs,
          this.#initializingAt,
          this.#rootStartup.startsInIsolate,
          this.#rootStartup.priorContextMs,
          this.#rootStartup.guarded,
        ]);
      } else {
        measureContextReady(this.#metrics, deployId(), {
          entered: this.#initializingAt,
          setup: startedAt,
          restoring: facetsStartedAt,
          restoreMs: facetsMs,
          ready: readyAt,
          incarnation: this.#stream.storage.incarnation,
          through: this.#stream.highestDurableOffset(),
          reset: this.#residency.wakeRecordDetail().facetsReset?.length ?? 0,
          queued: this.#runsOwedToTheAlarm.size,
          isolateSince: firstContext,
        });
      }
    });
    if (this.#durableObjectAddress.name === "/")
      this.ctx.waitUntil(ready.then(() => this.#facetHost.resumeRootBirth()));
  }

  #wakeTook: { wakeMs: number; facetsMs: number } | undefined;

  #abort(message: string): void {
    console.info({ event: "context.aborted", message });
    this.ctx.abort(message);
  }

  readonly #stream = new Stream({
    storage: this.ctx.storage,
    deployId: deployId(),
    path: this.#durableObjectAddress.path,
    birthEvents: itxHost().birthEvents?.(this.#durableObjectAddress.path),
    wakeEvents: () => itxHost().wakeEvents?.(this.#durableObjectAddress.path) || [],
    wakeRecordDetail: () => this.#residency.wakeRecordDetail(),
    wakeLogDetail: () => ({ ...this.#wakeTook, ...this.#residency.wakeLogDetail() }),
    wakeSaid: () => this.#wakeSaid(),
    queuedForAlarm: (offset) => this.#runsOwedToTheAlarm.has(offset),
    cause: () => this.#callerStorage.getStore()?.cause,
    onCommit: (freshEvents, afterOffset, throughOffset) => {
      for (const event of freshEvents) if (event.ephemeral) measureEvent(this.#metrics, event);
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
      if (events.some((event) => !event.ephemeral && event.type === CONTEXT_DESCRIBED_TYPE))
        this.#awakeSocket.activityChanged();
      const woken = events.find((event) => event.type === "events.iterate.com/itx/woken");
      if (woken) this.#announceToAncestors(woken.source?.cause);
      this.#measureSize();
      const wake = !!woken && this.#firstWakeOfIncarnation();
      for (const event of events) {
        if (event.type !== "events.iterate.com/itx/rewrite-rule-configured") continue;
        const { match } = event.payload as { match: ItxExpressionInput };
        const key = canonicalItxExpressionPrefix(match);
        this.#rpcStubs.endUnboundRegistration(key);
        // A later explicit unset, even of an already absent row, retires
        // permission to renew. A present rewrite blocks renewal itself.
        if (!this.#stream.coreReducedState.itxExpressionRewriteRules[key]) {
          const record = `rpc-stub-unset:${key}`;
          const unset = this.ctx.storage.kv.get<UnsetByClose>(record);
          if (unset?.lost) this.ctx.storage.kv.put(record, { ...unset, lost: undefined });
        }
      }
      this.#unsetWhatNamesDeadRpcStubs(events, wake);
      this.#endLiveSubscriptionsWithNoRow(events, wake);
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

  #fence: RevocationFence | null | undefined;

  #snapshotLeaseUntil = 0;

  #attachWritesSnapshotRows = false;

  #rootTable?: RootTableEncoding;
  #rootStartup?: RootStartup;

  rulesSnapshot(
    ifVersion?: string,
    accept?: typeof ROOT_TABLE_FORMAT,
    probeAt?: number,
  ): RulesSnapshotAnswer {
    const enteredAt = Date.now();
    this.#readAhead();
    const reply = this.#tableUnless(ifVersion);
    reply.handlerAtMs = enteredAt;
    if (this.#durableObjectAddress.path !== "/") return reply;
    const sent = accept === ROOT_TABLE_FORMAT && reply.rules
      ? (this.#rootTable ??= new RootTableEncoding()).encode(reply)
      : reply;
    // This trace survives even if the caller never receives the result.
    const marks = rootReplySpan(sent, this.#rootStartup, enteredAt, SNAPSHOT_TTL_MS);
    if (probeAt !== undefined && Number.isSafeInteger(probeAt)) {
      marks["iterate.root.lookup_start_ms"] = String(probeAt);
      observeRootWrites(
        this.ctx.storage,
        this.#metrics,
        probeAt,
        enteredAt,
        marks["iterate.root.reply"],
      );
    }
    nameActiveSpanCall(marks);
    return sent;
  }

  /** The rules that this context answers with now hold for whoever holds them until the lease
   *  ends: a rule that takes something away waits for it (#takeRevocationFence). */
  #leaseRules(unpublishedRoot = false): number {
    const ttlMs = unpublishedRoot ? UNPUBLISHED_ROOT_SNAPSHOT_TTL_MS : SNAPSHOT_TTL_MS;
    this.#snapshotLeaseUntil = Math.max(this.#snapshotLeaseUntil, Date.now() + ttlMs);
    return ttlMs;
  }

  #tableUnless(ifVersion?: string): RulesSnapshotAnswer {
    this.#nameActiveSpan();
    this.#residency.snapshotRead();
    const { snapshotVersion, itxExpressionRewriteRules, fetchRoutes, ingressTarget } =
      this.#stream.coreReducedState;
    const rules = Object.values(itxExpressionRewriteRules);
    const { path } = this.#durableObjectAddress;
    const unpublishedRoot = path === "/" && !rules.some(({ match }) => isConfigPointerMatch(match));
    const ttlMs = this.#leaseRules(unpublishedRoot);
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

  #unbornEntry(wake: Parameters<Stream["appendWakeRecord"]>[0], cause?: Cause): boolean {
    if (this.#stream.wakeRecorded() || !this.#stream.oweBirthRecord(wake, cause)) return false;
    this.#endLiveSubscriptionsWithNoRow([], this.#firstWakeOfIncarnation());
    return true;
  }

  #nameActiveSpan(): void {
    nameActiveSpan(this.#durableObjectAddress);
  }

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
    refuseNonPlatformWrites(normalized, this.#caller, this.#durableObjectAddress.path);
    const committedEvents = this.#stream.append(...normalized);
    this.#takeRevocationFence(stateBeforeCommit);
    const freshEvents = committedEvents.filter((event) => event.offset > headBeforeCommit);
    this.#facetHost.deleteFacetsWhoseHostingSubscriptionWasRemoved(
      freshEvents,
      subscriptionsBeforeCommit,
    );
    this.#facetHost.refreshFacetStartupMemosFromHostingConfigurations(freshEvents);
    const receipt = this.#appendTiming.getStore();
    if (receipt && !receipt.done) {
      receipt.done = true;
      measureAppendReceipt(this.#metrics, receipt, freshEvents, this.#stream.storage.incarnation);
    }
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

  readonly #libraryItx = new InvokeHandle((steps) => {
    this.#residency.pinCallStarted();
    const { app: _loadedCode, ...caller } = this.#caller;
    return this.#invokeInProcess(["itx", ...steps], [], { ...caller, libraryHop: true }).finally(
      () => this.#residency.pinCallEnded(),
    );
  }) as unknown as LibraryItx;
  readonly #connections = {};

  readonly #scriptRunsInFlight = new Set<number>();
  #checkRunAt: number | null = null;
  readonly #runsOwedToTheAlarm = new Map<
    number,
    { run: RunRequested; requestedAt: number; requester: Requester | undefined }
  >();

  // The committed request alone says nothing about external effects. Only
  // the producer writes this marker. The alarm consumes it before starting
  // the first invocation. Historical and already-claimed runs never qualify.
  #restoreUnstartedRuns(): void {
    const { scriptRuns, paused } = this.#stream.coreReducedState;
    for (const [key, state] of Object.entries(scriptRuns)) {
      const offset = Number(key);
      const pending = `run-awaiting-alarm:${offset}`;
      const version = this.ctx.storage.kv.get<string>(pending);
      if (version === undefined) continue;
      const age = Date.now() - Date.parse(state.requestedAt);
      if (!paused && version === deployId() && age >= 0 && age <= 5_000) {
        const [event] = this.#stream.read(offset - 1, 1).events;
        if (
          event?.offset === offset &&
          event.type === "events.iterate.com/itx/run-requested" &&
          event.source.processor
        ) {
          this.#runsOwedToTheAlarm.set(offset, {
            run: event.payload as RunRequested,
            requestedAt: Date.parse(state.requestedAt),
            requester: requesterOf(event),
          });
          this.#metrics("run.recovered_before_start_ms", [age, offset]);
          continue;
        }
      }
      this.ctx.storage.kv.delete(pending);
    }
    if (this.#runsOwedToTheAlarm.size) this.#alarmCoordinator.reconcile();
  }

  #startRequestedRuns(committedEvents: StreamEvent[]): void {
    for (const event of committedEvents) {
      if (event.type !== "events.iterate.com/itx/run-requested") continue;
      const run = event.payload as RunRequested;
      const requester = requesterOf(event);
      if (event.source?.processor) {
        const requestedAt = Date.now();
        this.ctx.storage.kv.put(`run-awaiting-alarm:${event.offset}`, deployId());
        this.#runsOwedToTheAlarm.set(event.offset, { run, requestedAt, requester });
        this.#alarmCoordinator.cover(requestedAt + 1_000);
      } else this.#startRun(event.offset, run, requester);
    }
  }

  #startRunsOwedToTheAlarm(): number {
    const owed = [...this.#runsOwedToTheAlarm];
    this.#runsOwedToTheAlarm.clear();
    return owed.filter(([offset, { run, requester }]) => {
      // Synchronous deletion and replacement alarm share the storage turn.
      // The output gate holds the script's calls until both are durable.
      this.ctx.storage.kv.delete(`run-awaiting-alarm:${offset}`);
      return this.#startRun(offset, run, requester);
    }).length;
  }

  #startRun(requestOffset: number, run: RunRequested, requester: Requester | undefined): boolean {
    if (
      this.#scriptRunsInFlight.has(requestOffset) ||
      !this.#stream.coreReducedState.scriptRuns[requestOffset]
    )
      return false;
    this.#scriptRunsInFlight.add(requestOffset);
    if (this.#checkRunAt === null) {
      this.#checkRunAt = Date.now() + 1_000;
      this.#alarmCoordinator.cover(this.#checkRunAt);
    }
    void this.#executeRun(requestOffset, run, requester);
    return true;
  }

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
    { code, turn: claimedTurn, session: claimedSession, origin, environment }: RunRequested,
    requester: Requester | undefined,
  ): Promise<void> {
    const cause = this.#stream.coreReducedState.scriptRuns[requestOffset]?.cause;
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
                this.#scriptExecution(code, origin, environment),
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
      this.#scriptRunsInFlight.delete(requestOffset);
      if (this.#scriptRunsInFlight.size === 0) {
        this.#checkRunAt = null;
        this.#alarmCoordinator.reconcile();
      }
    }
  }

  // What `itx.run(code)` resolves to here: a table that names no run runs the script here.
  #resolvedRun(code: string, options?: Pick<RunRequested, "origin" | "environment">): ItxExpression {
    try {
      const call: ItxExpression = options ? ["itx", ["run", code, options]] : ["itx", ["run", code]];
      return this.#itxExpressionResolver.resolve(call).at(-1)!;
    } catch (error) {
      if (errorCode(error) !== "NO_ITX_EXPRESSION_MATCH") throw error;
      return ["itx", "builtins", ["run", code]];
    }
  }

  async #scriptExecution(code: string, origin?: RunOrigin, environment?: number): Promise<unknown> {
    const options = origin || environment !== undefined ? { origin, environment } : undefined;
    const resolvedRun = this.#resolvedRun(code, options);
    const path = this.#durableObjectAddress.path;
    const redirect = runContextOf(path, resolvedRun) === path ? undefined : resolvedRun;
    if (!redirect) {
      const cause = {
        ...causeOfDelivery([{ source: { cause: this.#caller.cause } }]),
        onBehalfOf: this.#caller.cause?.onBehalfOf,
      };
      return this.#callerStorage.run({ ...this.#caller, cause }, () =>
        executeScript(this.#libraryItx, code, origin),
      );
    }
    const answer = await this.#itxExpressionResolver.invoke(redirect);
    return settlementOfRun(answer, waitForEventOnContext(contexts())) ?? answer;
  }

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
    keyScopeOf: async (source) => (await this.#keyScopeOf(source))?.scope,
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
      bind: async (key, registration, ...more: unknown[]) => {
        refuseMoreArguments("rpcStubs.bind(key, registration)", more);
        return this.#rpcStubs.bind(key, registration, this.#caller, this.#residency);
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
      if (at === null && !firstPartyFacetClassOf(name)) this.#residency.armUnclaimedFacetSweep();
    },
    facets: {
      get: (name, spec, ...more: unknown[]) => {
        refuseMoreArguments("facets.get(name, spec)", more);
        return this.#facetHost.handle(name, spec);
      },
      abort: (name, reason) => this.#facetHost.abort(name, reason),
      pin: (name, pinned, keepWarm) => {
        if (this.#facetHost.pin(name, pinned, keepWarm))
          this.#metrics("facet.pin", [
            Number(pinned),
            this.#stream.storage.incarnation,
            this.#stream.highestDurableOffset(),
            Date.now(),
            this.#facetHost.runningModuleTag(name),
            pinned ? keepWarm?.length ?? 0 : 0,
          ], name.slice(0, 100));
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
      forScripts: async (depth = REWRITE_BUDGET) => {
        const there = runContextOf(this.#durableObjectAddress.path, this.#resolvedRun(""));
        return there ? this.#rewriteRuleListAt(depth, there) : [];
      },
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
  });

  async #startNewVersion(
    reason: string | undefined,
    source: NonNullable<StreamEventInput["source"]>,
  ): Promise<StreamEvent> {
    const { path } = this.#durableObjectAddress;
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
      this.#contextSummary.startOver();
      this.#activityStack.clear();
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
      if ((this.#stream.coreReducedState.version ?? 1) > (before.version ?? 1))
        this.#abortAfterTheAnswer(
          `itx.newVersion() started a new version of ${path}${reason ? `: ${reason}` : ""}`,
        );
    }
  }

  #emptyWhatTheEarlierVersionLeft(): void {
    const { path } = this.#durableObjectAddress;
    const { version } = this.#stream.coreReducedState;
    try {
      const facets = this.#facetHost.deleteEveryFacet();
      this.#subscriptionDelivery.forgetEverySubscription();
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
    evaluateItxExpression: (itxExpression) =>
      this.#callerStorage.run({ principal: null, runsRow: true }, () =>
        this.#itxExpressionResolver.evaluate(itxExpression),
      ),
    pushEventBatchToFacet: (facetHandle, events, range, cause, delivery) =>
      this.#facetHost.callFacetAsPlatform(
        facetHandle,
        [["processEventBatch", events, range, this.#directAppendFor(facetHandle)]],
        cause,
        delivery,
      ),
    catchUpFacetFromLog: (facetHandle, cause, delivery, reportProgress) =>
      this.#facetHost.callFacetAsPlatform(
        facetHandle,
        reportProgress ? [["catchUpFromLog", { reportProgress }]] : [["catchUpFromLog"]],
        cause,
        delivery,
      ),
    reconcileAlarm: (protectAt) =>
      protectAt === undefined
        ? this.#alarmCoordinator.reconcile()
        : this.#alarmCoordinator.cover(protectAt),
    runAsDelivery: async (events, call, delivery) => {
      const caller: Caller = { principal: null, runsRow: true, cause: causeOfDelivery(events) };
      if (delivery) caller.cause = { ...caller.cause!, writeKey: delivery };
      caller.delivery = await sha256Hex(JSON.stringify(delivery ? events[0] : events));
      return this.#callerStorage.run(caller, call);
    },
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
      this.#checkRunAt,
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

  #durableAlarmDeadlines(): (number | null)[] {
    return [
      this.#stream.nextScheduledAppendAt(),
      this.#subscriptionDelivery.deadlines()[0]?.at ?? null,
      this.#facetHost.deadlines()[0]?.at ?? null,
    ];
  }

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
    reconcileAlarm: (protectAt) =>
      protectAt === undefined
        ? this.#alarmCoordinator.reconcile()
        : this.#alarmCoordinator.cover(protectAt),
    metrics: this.#metrics,
    loadedFacetMaterialized: () => this.#residency.armUnclaimedFacetSweep(),
    deliveriesQueuedFor: (name) => this.#subscriptionDelivery.deliveriesQueuedFor(name),
    cause: () => this.#caller.cause,
    caller: () => this.#caller,
    causeOfCall: (call) => this.#causeNamingCaller(call),
    activitiesSnapshot: () => this.#activityStack.active(),
    activitiesLiveSnapshot: () => this.#activityStack.liveSnapshot(),
  });

  #causeNamingCaller(call: string): Cause | undefined | Promise<Cause | undefined> {
    const { cause } = this.#caller;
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
    scriptRunsInFlight: () => this.#scriptRunsInFlight.size + this.#runsOwedToTheAlarm.size,
    reconcileAlarm: () => this.#alarmCoordinator.reconcile(),
    inboundCallsHeldChanged: () => this.#alarmCoordinator.watch(),
  });

  readonly #awakeSocket = new AwakeSocket({
    path: this.#durableObjectAddress.path,
    measure: this.#metrics,
    busy: () => this.#residency.busy(),
    through: () => this.#stream.highestDurableOffset(),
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

  readonly #activityStack = new ContextActivityTracker({
    sink: {
      append: (event) => {
        if (this.#stream.versionEnded()) return;
        try {
          this.#stream.append(event);
        } catch {
        }
      },
    },
    onChanged: () => this.#awakeSocket.activityChanged(),
  });

  readonly #contextSummary = new ContextSummaryTracker({
    kv: this.ctx.storage.kv,
    read: (afterOffset, limit) => this.#stream.read(afterOffset, limit),
  });

  readonly #contextCatalog = new ContextCatalog(this.ctx.storage.sql);

  listContexts(options: ContextListOptions): ContextListing[] {
    this.#nameActiveSpan();
    return this.#contextCatalog.list(options, awakeContexts(this.ctx));
  }

  #emitAwakeEvent(type: string, payload: Record<string, unknown>): void {
    if (this.#stream.versionEnded()) return;
    try {
      this.#stream.append({ type, ephemeral: true, payload });
    } catch {
    }
  }

  #awakeListChanged(path: string, closing?: WebSocket): void {
    const state = awakeContexts(this.ctx, closing).get(path);
    const activities = state ? activeContextActivities(state.activities) : [];
    this.#emitAwakeEvent(CONTEXT_AWAKE_CHANGED_TYPE, {
      path,
      awake: state
        ? { since: state.since, ...(activities.length > 0 && { activities }) }
        : null,
    });
  }

  #traceAlarm(
    reason: AlarmTrace["reason"],
    before: number | null,
    extra: Pick<AlarmTrace, "error" | "dueSchedules" | "runs"> = {},
  ) {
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
      facetPinned: this.#facetHost.hasPinnedFacet(),
    };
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

  async alarm(): Promise<void> {
    this.#nameActiveSpan();
    this.#measureSize();
    const { armedAt: fired } = this.#alarmCoordinator.snapshot();
    const wokeAt = Date.now();
    // A live long run keeps one check. In a new incarnation the wake
    // settles a claimed run as interrupted even with no external traffic.
    if (this.#checkRunAt !== null && this.#checkRunAt <= wokeAt)
      this.#checkRunAt = wokeAt + 5_000;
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
        // Both paths cover their durable work before yielding. A subscriber
        // or a processor can depend on a later alarm on this same object.
        this.ctx.waitUntil(this.#subscriptionDelivery.deliverEveryCursorSubscription());
        this.ctx.waitUntil(this.#facetHost.reviveDueClaims());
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
    // before the wake record: the output gate holds a read that is sent after a write
    this.#readAhead();
    if (this.#stream.woken()) this.#awakeSocket.entered();
    else {
      const expression = normalizedItxExpression(call);
      const name = expression.map(itxExpressionStepName).join(".");
      const wake = { cause: "call", caller: kind, call: name.slice(0, 200) } as const;
      if (!(bearsNoBirth(expression, name, args) && this.#unbornEntry(wake, caller.cause)))
        this.#wakeForACall(wake, caller.cause);
    }
    this.#residency.inboundCallStarted();
    this.#residency.pinCallStarted();
    let result: unknown;
    try {
      result = await this.#invokeInProcess(call, args, caller).finally(() => {
        this.#residency.inboundCallEnded(caller.app === true);
        this.#settleEntryIn(0);
      });
    } catch (error) {
      this.#residency.pinCallEnded();
      throw error;
    }
    const answer = itxAnswerDetachedFromSession(result, call, args);
    const lease = await this.#facetLineFor(result, call, args, caller);
    const lent = lease ? { ...(answer as object), [FACET_LINE_KEY]: lease } : answer;
    return untilBodyEnds(lent, (how) => {
      this.#residency.pinCallEnded();
      if (how === "unread")
        console.warn({
          event: "iterate-context.answer-body-unread",
          path: this.#durableObjectAddress.path,
          call: normalizedItxExpression(call).map(itxExpressionStepName).join(".").slice(0, 200),
        });
    });
  }

  // A facet of this context that asks for a sibling gets a line with the handle, while no rule
  // stands between them: its calls then pass this context's output gate by (facet-line.ts). A
  // caller with a path came through a resolver, which keeps no line.
  async #facetLineFor(
    result: unknown,
    call: ItxExpressionInput,
    args: unknown[],
    caller: Caller,
  ): Promise<FacetLineLease | undefined> {
    const { path } = this.#durableObjectAddress;
    const expression = normalizedItxExpression(call);
    const [, root, get] = expression;
    if (
      !(result instanceof FacetHandle) ||
      args.length > 0 ||
      !caller.app ||
      caller.path ||
      caller.principal ||
      caller.onBehalfOf ||
      caller.processor?.path !== path ||
      expression.length !== 3 ||
      root !== "facets" ||
      !Array.isArray(get) ||
      get.length !== 2
    )
      return undefined;
    const { snapshotVersion, itxExpressionRewriteRules } = this.#stream.coreReducedState;
    if (!leftToTheBuiltIn(Object.values(itxExpressionRewriteRules), expression, this.#implicitRoots))
      return undefined;
    const line = await this.#facetHost.lendLine(result, path);
    if (!line) return undefined;
    if (this.#stream.coreReducedState.snapshotVersion !== snapshotVersion) {
      releaseRpcSessions([line]);
      return undefined;
    }
    return { line: line as FacetLineLease["line"], ttlMs: this.#leaseRules() };
  }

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
    // No pre-wake named RPC stubs exist; mark the incarnation sweep done now (and drop any orphan
    // pagers) before this call runs, so a deferred wake (#wakeSaid / settleOwedWakeRecord) cannot
    // sweep a subscription row appended by the waking call before its pager attaches.
    this.#endLiveSubscriptionsWithNoRow([], this.#firstWakeOfIncarnation());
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
  readonly #appendTiming = new AsyncLocalStorage<{ submittedAt: number; enteredAt: number; done: boolean }>();

  async invokeSafe(
    call: ItxExpressionInput,
    args: unknown[] = [],
    caller: Caller = { principal: null },
    submittedAt?: number,
  ) {
    const { ifTable, ...sent } = caller;
    if (ifTable) caller = sent;
    if (ifTable?.at === this.#durableObjectAddress.path) {
      const table = this.#tableUnless(ifTable.version);
      if (table.rules) return { ok: false as const, staleTable: table };
    }
    try {
      if (submittedAt !== undefined && Number.isSafeInteger(submittedAt)) {
        const timing = { submittedAt, enteredAt: Date.now(), done: false };
        return rpcSuccess(await this.#appendTiming.run(timing, () => this.invoke(call, args, caller)));
      }
      return rpcSuccess(await this.invoke(call, args, caller));
    } catch (error) {
      const code = errorCode(error);
      if (error instanceof Error && code) {
        const data = "data" in error ? error.data : undefined;
        return { ok: false as const, error: { code, message: error.message, data } };
      }
      throw error;
    }
  }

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

  async #namedWorker(source: ItxExpressionInput): Promise<NamedWorker> {
    const rules = this.#stream.coreReducedState.itxExpressionRewriteRules;
    const key = JSON.stringify(source);
    let known = this.#namedWorkers.get(key);
    const now = Date.now();
    if (!known || known.rules !== rules || now >= known.validUntil) {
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
    } else this.#reach.renewRootForWorker(known);
    const { at, spec, vouched, validUntil } = known;
    const { cause } = this.#caller;
    return {
      spec,
      vouched,
      // A deferred open may wait for source I/O and then for the input lock.
      // Check the same local rules and lease again without I/O under that lock.
      isCurrent: () => {
        const current = this.#namedWorkers.get(key);
        return (
          Date.now() < validUntil &&
          this.#stream.coreReducedState.itxExpressionRewriteRules === rules &&
          current?.rules === rules &&
          current.at === at &&
          current.spec === spec &&
          current.vouched === vouched
        );
      },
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

  async #keyScopeOf(source: ItxExpressionInput) {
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
    const { scope, validUntil } = known;
    if (!scope) return undefined;
    return {
      scope,
      // A replacement can wait for both a producer and the input gate.
      // Recheck the original lease without routing another RPC inside it.
      isCurrent: () => {
        const current = this.#keyScopes.get(key);
        // Concurrent readers can cache the same answer independently.
        return (
          this.#stream.coreReducedState.itxExpressionRewriteRules === rules &&
          current?.rules === rules &&
          current.scope === scope &&
          Date.now() < Math.min(validUntil, current.validUntil)
        );
      },
    };
  }

  readonly #keyScopes = new Map<
    string,
    { rules: object; scope: string | undefined; validUntil: number }
  >();

  #readAhead(): void {
    const rules = this.#stream.coreReducedState.itxExpressionRewriteRules;
    for (const [key, known] of this.#namedWorkers)
      if (known.rules === rules && Date.now() >= known.validUntil) {
        this.#namedWorkers.delete(key);
        // Even an unrelated inbound read reaches here. Predict the root
        // lookup before any wake writes, but only resolve the worker and
        // start its foreground budget if a call actually needs the name.
        if (key === ROOT_CONFIG_NAME && known.at === "/" && known.vouched) {
          this.#reach.snapshotAhead("/");
          continue;
        }
        this.ctx.waitUntil(
          this.#namedWorker(JSON.parse(key) as ItxExpressionInput).catch(() => undefined),
        );
      }
  }
  #invokeInProcess(call: ItxExpressionInput, args: unknown[], caller: Caller): Promise<unknown> {
    return this.#callerStorage.run(caller, () => this.#itxExpressionResolver.invoke(call, ...args));
  }
  #invokeAsLoadedCode(call: ItxExpressionInput): Promise<unknown> {
    return this.#invokeInProcess(call, [], {
      principal: null,
      app: true,
      cause: this.#caller.cause,
    });
  }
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

  async fetch(request: Request): Promise<Response> {
    this.#nameActiveSpan();
    const fromLoadedCode = request.headers.get(ITX_APP_HEADER) !== null;
    if (!fromLoadedCode) {
      const awake = acceptAwakeWebSocket(this.ctx, this.#durableObjectAddress.path, request);
      if (awake) {
        if (awake.status === 101)
          this.#awakeListChanged(
            decodeURIComponent(request.headers.get(AWAKE_WEBSOCKET_HEADER) || ""),
          );
        return awake;
      }
    }
    const kind = fromLoadedCode ? "loaded" : "other";
    const wake = { cause: "call", caller: kind, call: "fetch" } as const;
    const cause = parseCause(request.headers.get(ITERATE_CAUSE_HEADER));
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
    if (!app) {
      const before = this.#stream.coreReducedState;
      this.#attachWritesSnapshotRows = false;
      const pager = this.#rpcStubs.acceptRpcStubPagerWebSocket(request);
      if (pager) {
        await this.#waitOutOlderSnapshots(before, this.#attachWritesSnapshotRows);
        return "afterConnect" in pager ? pager.afterConnect() : pager;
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
    return egress(request, {
      cause: this.#caller.cause,
      path: this.#durableObjectAddress.path,
      ...options,
    });
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.#nameActiveSpan();
    if (isAwakeWebSocket(this.ctx, ws)) {
      const { path, activities: saidBefore } = awakeContextOf(ws);
      let answer = AWAKE_SUMMARY_KEPT;
      try {
        const kept = this.#contextCatalog.store(path, typeof message === "string" ? message : "");
        setAwakeActivities(ws, kept.activities);
        if (JSON.stringify(kept.activities || []) !== JSON.stringify(saidBefore || []))
          this.#awakeListChanged(path);
        if (kept.row) this.#emitAwakeEvent(CONTEXT_SUMMARY_UPDATED_TYPE, kept.row);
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
      try {
        ws.send(answer);
      } catch {
      }
      return;
    }
    this.#inboundRequestInOneTurn("webSocketMessage");
    this.#rpcStubFetch.handleWebSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    this.#nameActiveSpan();
    if (isAwakeWebSocket(this.ctx, ws)) {
      try {
        ws.close(1000, "closed");
      } catch {
        // already closing
      }
      this.#awakeListChanged(awakeContextOf(ws).path, ws);
      return;
    }
    this.#inboundRequestInOneTurn("webSocketClose");
    if (this.#rpcStubFetch.handleWebSocketClose(ws, code, reason)) return;
    this.#rpcStubs.rpcStubPagerClosed(ws, code, reason);
  }
  webSocketError(ws: WebSocket): void {
    this.#nameActiveSpan();
    this.webSocketClose(ws, 1006, "transport error");
  }

  lendRpcStub(input: { rpcStubKey: string; registration: string; stub: unknown }): void {
    this.#inboundRequestInOneTurn("lendRpcStub");
    this.#rpcStubs.lendRpcStub({
      rpcStubKey: input.rpcStubKey,
      registration: input.registration,
      stub: input.stub as BorrowedRpcStub,
    });
  }
}

type Requester = Pick<OnBehalfOf, "principal" | "grant" | "via" | "turn" | "session">;

function requesterOf(event: StreamEvent): Requester | undefined {
  const { principal, grant, via, onBehalfOf } = event.source;
  if (principal) return { principal, grant, via };
  if (onBehalfOf) {
    const { principal: person, grant: theirs, via: page, turn, session } = onBehalfOf;
    return { principal: person, grant: theirs, via: page, turn, session };
  }
  return undefined;
}
