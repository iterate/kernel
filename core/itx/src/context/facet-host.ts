import * as v from "valibot";
import {
  codedError,
  errorCode,
  jsonEqual,
  releaseRpcSessions,
  reportIssue,
  withTimeout,
} from "iterate/lib";
import { consumesEvent, REVIVE_AFTER_MAX_MS, REVIVE_AFTER_MS, type StreamEvent } from "iterate/stream/processor";
import {
  itxExpressionStepName,
  normalizedItxExpression,
  print,
  type ItxExpression,
  type ItxExpressionInput,
} from "iterate/expression";
import type { FacetProps } from "iterate/sdk";
import type { ContextActivity, FacetSpec, WorkerSource } from "iterate/api";
import {
  durableLadderDelayMs,
  failureKind,
  isPlatformFailureKind,
  RETRY_AFTER_MS,
  unavailableError,
} from "iterate/platform-retry";
import type { Caller } from "../caller.ts";
import { deepestCause, requestCausedBy, type Cause } from "../cause.ts";
import { resendableRequest } from "../request-body.ts";
import { askerOf, type OnBehalfOf } from "../on-behalf-of.ts";
import {
  CoreContract,
  directlyPushesFacet,
  facetSpecFromHostingTarget,
  facetSpecOf,
  rowsPushingFacet,
  type CoreState,
} from "../stream/core-processor.ts";
import {
  assertFacetPlacement,
  firstPartyFacetClassOf,
  retiredFacet,
} from "../first-party-facets.ts";
import { itxLoader } from "../host.ts";
import type { Metrics } from "../metrics.ts";
import type { Stream } from "../stream/stream.ts";
import type { FacetDelivery } from "../stream/subscription-delivery.ts";
import { CONTEXT_ACTIVITIES_FACET } from "./context-activity-stack.ts";
import {
  walkSteps,
  awaitAnswerReleasedIfRejected,
  FacetHandle,
  isMissingRpcMethod,
} from "./dispatch.ts";
import {
  assertFacetSourceWithinCeiling,
  isWorkerModules,
  loadedIdentityChanges,
  keyScopeFor,
  namedWorkerLoad,
  warnOnLoadedCallError,
  type KeyScopeOf,
  type KeptModules,
  type NamedWorker,
  type WorkerModules,
} from "./worker-loader.ts";
import { PROCESSOR_READS } from "./facet-line.ts";
import { namesAWorker } from "./itx-expression-rewriting.ts";
import { fetchStepsForLoadedCode } from "./rpc-stubs.ts";
import { criticalSectionDeadline } from "./critical-section-deadline.ts";
import { ruleSnapshots } from "./rule-snapshots.ts";

// Workaround for a platform defect (https://github.com/iterate/alarm-loader-facet-repro): on prd, a
// loaded facet started in an alarm-woken incarnation can reject at start. Remove when it is fixed.
const isFacetStartPlatformFailure = (error: unknown): error is Error =>
  error instanceof Error &&
  errorCode(error) === undefined &&
  (error.message.includes("Unable to deserialize cloned data") ||
    error.message.startsWith("internal error; reference = "));
const FACET_CALL_WATCHDOG_MS = 60_000;
// Workaround: start facets at birth so a stopped facet does not reset the DO on the next commit (probe: facet-abort-storage-reset.js).
const FACET_START_WATCHDOG_MS = 10_000;
const FACET_ACTIVATION_WATCHDOG_MS = 2_000;
type Activation = boolean | "resolve-again";
type OpenRootChild = (batchSize: number) => Promise<Activation>;
type OpenAtBirth = (name: string, open: OpenRootChild) => Promise<Activation>;
type StorageGuard = {
  retryAt: number;
  confirmed?: boolean;
  catchUp?: FacetDelivery | "spent";
  opening?: Promise<Activation>;
  preparing?: { memo: FacetSpec; loaderId: string; current?: () => boolean; ready: Promise<boolean> };
  reviveOnOpen?: boolean;
  openAtBirth?: OpenAtBirth;
};

// The input lock blocks delivery of earlier I/O. Let nearby source reads
// finish together, including those delivered after an earlier batch opens.
// Never wait for a sibling inside the lock. The last ready child pays no
// extra delay. A stalled source cannot hold the queue.
const ROOT_JOIN_MS = 8;
function rootOpens({ ctx, metrics }: FacetHostDeps, names: string[]): OpenAtBirth {
  const pending = new Set(names);
  const ready: {
    open: OpenRootChild;
    resolve(value: Activation): void;
    reject(reason: unknown): void;
  }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = async () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const batch = ready.splice(0);
    try {
      const results = await ruleSnapshots.withInputLock(ctx, metrics, () =>
        Promise.allSettled(batch.map(({ open }) => open(batch.length))),
      );
      results.forEach((r, i) => {
        if (r.status === "fulfilled") batch[i]!.resolve(r.value);
        else batch[i]!.reject(r.reason);
      });
    } catch (error) {
      for (const row of batch) row.reject(error);
    }
  };
  return (name, open) =>
    new Promise<Activation>((resolve, reject) => {
      pending.delete(name);
      ready.push({ open, resolve, reject });
      if (!pending.size) void flush();
      else timer ??= setTimeout(flush, ROOT_JOIN_MS);
    });
}

function rootBirthSource(memo: FacetSpec): boolean {
  if (!memo.mainModule) return false;
  const published = ["itx", ["cd", "/"], "config"];
  if (!memo.cacheKey) return jsonEqual(memo.source, published);
  if (!memo.shared || !Array.isArray(memo.source) || memo.source.length !== 4) return false;
  const call = memo.source[3];
  if (!Array.isArray(call) || call[0] !== "appTree" || call.length !== 2) return false;
  const app = (call[1] as { app?: unknown } | undefined)?.app;
  // An explicit tree of commits, custom producer or inline module keeps
  // its old startup semantics.
  return (
    typeof app === "string" &&
    app.startsWith("/repos/") &&
    jsonEqual(call[1], { app }) &&
    jsonEqual(memo.source.slice(0, 3), published)
  );
}

function pinnedAgentSource(source: unknown): boolean {
  const commitOid: unknown = Array.isArray(source) && source[4]?.[1]?.commitOid;
  return (
    typeof commitOid === "string" &&
    /^[a-f0-9]{40}$/.test(commitOid) &&
    jsonEqual(source, [
      "itx",
      ["cd", "/"],
      "repos",
      ["get", "/repos/stdlib"],
      ["modules", { dir: "agent", commitOid }],
    ])
  );
}

const KEPT_MODULES_MAX_BYTES = 1_800_000;
type FacetClaim = { at: number; cause?: Cause };

type FacetGeneration = {
  opened?: boolean;
  worker?: { moduleIdentity: string; loaderId: string; separate: boolean };
  className?: string;
  endedBy?: { code: "FACET_ABORTED" | "FACET_RESTARTED" | "NO_FACET"; message: string };
};

// a deletion claims only the runtime's own words for it (workerd server.c++ `deleteFacet`)
function isRejectionByEndOfRun(
  code: NonNullable<FacetGeneration["endedBy"]>["code"],
  error: unknown,
): boolean {
  if (code === "FACET_ABORTED") return true;
  if (code === "FACET_RESTARTED") return errorCode(error) !== "TIMEOUT";
  return error instanceof Error && error.message === "Facet was deleted.";
}

// A platform start's timeout leaves the facet alone: an abort then would stop it outside the
// start's `blockConcurrencyWhile`.
type FacetCallWatchdog = { watchdogMs: number; onTimeout: "restart" | "leave" };
const FACET_CALL_WATCHDOG: FacetCallWatchdog = {
  watchdogMs: FACET_CALL_WATCHDOG_MS,
  onTimeout: "restart",
};
type FacetCallOptions = {
  delivery?: FacetDelivery;
  byItxExpression?: boolean;
  cause?: Cause;
  onBehalfOf?: OnBehalfOf;
};
export const UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS = 60_000;

type FacetHostDeps = {
  ctx: Pick<DurableObjectState, "facets" | "storage" | "exports" | "blockConcurrencyWhile">;
  deployId: string;
  iterateContextName: string;
  path: string;
  itxEntrypoint: (config?: boolean, facet?: string) => Fetcher;
  invoke: (call: ItxExpressionInput) => Promise<unknown>;
  namedWorker: (source: ItxExpressionInput) => Promise<NamedWorker>;
  keyScopeOf: KeyScopeOf<{ scope: string; isCurrent: () => boolean }>;
  resolveItxExpression: (expression: ItxExpressionInput) => ItxExpression[];
  stream: Stream;
  metrics: Metrics;
  reconcileAlarm: (protectAt?: number) => void;
  loadedFacetMaterialized: () => void;
  deliveriesQueuedFor: (name: string) => Promise<unknown>;
  cause: () => Cause | undefined;
  caller: () => Caller;
  causeOfCall: (call: string) => Cause | undefined | Promise<Cause | undefined>;
  activitiesSnapshot?: () => ContextActivity[];
  activitiesLiveSnapshot?: () => { rev: number; state: ContextActivity[] };
};

type NamedWorkerStarted = {
  name: WorkerSource;
  mainModule?: string;
  generation: number;
  source: WorkerSource;
  cacheKey?: string;
  moduleIdentity?: string;
  publishedModule?: string;
  vouched?: boolean;
};

type FacetWorker = {
  source: WorkerSource;
  cacheKey?: string;
  keyScope?: string;
  moduleIdentity?: string;
  publishedModule?: string;
  vouched?: boolean;
  invoke: (call: ItxExpression) => Promise<unknown>;
  started?: NamedWorkerStarted;
  isCurrent?: () => boolean;
};

type MaterializedFacet = {
  facet: Fetcher;
  retireLoadedIdentity?: () => void;
  startupFailed: () => boolean;
  generation: FacetGeneration;
  recordLoadedIdentity?: () => void;
  loaderId?: string;
  openCapabilities?: () => Promise<void>;
  openAndCall?: (
    cause: unknown,
    steps: ItxExpression,
    onBehalfOf?: OnBehalfOf,
    callerPath?: string,
  ) => Promise<unknown>;
};

const FACET_INTERNAL_METHODS: ReadonlySet<string> = new Set([
  "callWithCause",
  "openAndCall",
  "processEventBatch",
  "catchUpFromLog",
  "revive",
  "getItx",
  "lendLine",
]);

export class FacetHost {
  readonly #deps: FacetHostDeps;
  readonly #guards = new Map<string, StorageGuard>();
  readonly #liveFacetNames = new Set<string>();
  readonly #pinnedFacets = new Map<string, ReadonlySet<string>>();
  readonly #facetStartupMemoByName = new Map<string, FacetSpec>();
  readonly #facetGenerationByName = new Map<string, FacetGeneration>();
  readonly #facetRecoveryByName = new Map<string, Promise<void>>();
  #facetWorkInFlight = 0;
  readonly #facetClaims = new Map<string, FacetClaim>();
  readonly #reviving = new Set<string>();
  #checkRevivesAt = 0;
  readonly #facetReviveFailures = new Map<string, number>();
  readonly #facetAddressByFacetHandle = new WeakMap<
    FacetHandle,
    { name: string; spec: FacetSpec | undefined }
  >();
  readonly #loaderIdByName = new Map<string, string>();
  readonly #namedWorkerInstalled = new Map<string, NamedWorkerStarted>();
  readonly #ranThisIncarnation = new Set<string>();
  readonly #materializedThisIncarnation = new Set<string>();
  readonly #rows = new Map<string, unknown>();
  #row<T>(key: string): T | undefined {
    if (!this.#rows.has(key)) this.#rows.set(key, this.#deps.ctx.storage.kv.get(key));
    return this.#rows.get(key) as T | undefined;
  }
  #putRow(key: string, value: unknown): void {
    this.#deps.ctx.storage.kv.put(key, value);
    this.#rows.set(key, value);
  }
  #deleteRow(key: string): void {
    this.#deps.ctx.storage.kv.delete(key);
    this.#rows.delete(key);
  }

  constructor(deps: FacetHostDeps) {
    this.#deps = deps;
    for (const [key, n] of deps.ctx.storage.kv.list({ prefix: "facet-claim-failures:" }))
      this.#facetReviveFailures.set(key.slice("facet-claim-failures:".length), n as number);
    const bornAt = Date.now();
    for (const [key, row] of deps.ctx.storage.kv.list({ prefix: "facet-claim:" })) {
      const name = key.slice("facet-claim:".length);
      if (retiredFacet(deps.path, name)) continue;
      const claim = row as FacetClaim;
      const dueAtBirth = firstPartyFacetClassOf(name) && !this.#facetReviveFailures.has(name);
      this.#facetClaims.set(name, dueAtBirth ? { ...claim, at: Math.min(claim.at, bornAt) } : claim);
    }
  }

  #due(name: string, at: number): number {
    return this.#reviving.has(name) ? Math.max(at, this.#checkRevivesAt) : at;
  }

  deadlines(): { name: string; at: number }[] {
    return [...this.#facetClaims]
      .map(([name, { at }]) => ({ name, at: this.#due(name, at) }))
      .sort((a, b) => a.at - b.at);
  }

  snapshot(): { facetWorkInFlight: number; liveFacetNames: string[] } {
    return {
      facetWorkInFlight: this.#facetWorkInFlight,
      liveFacetNames: [...this.#liveFacetNames],
    };
  }

  pin(name: string, pinned: boolean, keepWarm: readonly string[] = []): boolean {
    if (typeof name !== "string" || !name || typeof pinned !== "boolean")
      throw codedError(
        "INVALID_INPUT",
        "itx.facets.pin(name, pinned): name the facet and pass a boolean",
      );
    if (pinned && retiredFacet(this.#deps.path, name)) assertFacetPlacement(name, this.#deps.path);
    if (!Array.isArray(keepWarm) || keepWarm.some((peer) => typeof peer !== "string" || !peer))
      throw codedError("INVALID_INPUT", "itx.facets.pin: keepWarm must be a list of facet names");
    if (this.#pinnedFacets.has(name) === pinned) return false;
    if (pinned) this.#pinnedFacets.set(name, new Set(keepWarm));
    else this.#pinnedFacets.delete(name);
    return true;
  }

  // A live sibling that has opened this exact loader already proved which
  // binding works. A recorded id alone can outlive a stopped container.
  #openedWorker(loaderId: string, except: string): boolean | undefined {
    for (const name of this.#liveFacetNames) {
      if (name === except || this.#guards.has(name)) continue;
      const generation = this.#facetGenerationByName.get(name);
      if (generation?.opened && generation.worker?.loaderId === loaderId)
        return generation.worker.separate;
    }
  }

  // Only report the published class that was minted. A lookup can see the
  // next revision while the live container still serves a pinned socket.
  runningModuleTag(name: string): number {
    if (!this.#liveFacetNames.has(name)) return -1;
    const identity = this.#facetGenerationByName.get(name)?.worker?.moduleIdentity;
    const prefix = identity && /^(?:own:)?([a-f0-9]{12})[a-f0-9]{52}$/.exec(identity)?.[1];
    return prefix ? Number.parseInt(prefix, 16) : -1;
  }

  hasPinnedFacet(): boolean {
    return this.#pinnedFacets.size > 0;
  }

  restarts(name: string): number {
    return (this.#deps.ctx.storage.kv.get(`facet:${name}:restarts`) as number | undefined) ?? 0;
  }

  claim(name: string, at: number | null, cause?: Cause): void {
    if (at !== null && retiredFacet(this.#deps.path, name)) assertFacetPlacement(name, this.#deps.path);
    this.#facetRevived(name);
    this.#claimFacetAlarm(name, at, cause);
    if (firstPartyFacetClassOf(name) || this.#deps.ctx.storage.kv.get(`facet:${name}`) !== undefined)
      this.#markRan(name);
  }

  async reviveDueClaims(): Promise<void> {
    const now = Date.now();
    const due: [string, FacetClaim][] = [];
    for (const [name, claim] of this.#facetClaims) {
      if (this.#due(name, claim.at) > now) continue;
      if (this.#checkRevivesAt <= now) this.#checkRevivesAt = now + durableLadderDelayMs(1);
      if (this.#reviving.has(name)) continue;
      this.#reviving.add(name);
      due.push([name, claim]);
    }
    // Keep the original durable claim throughout the call. Only this
    // incarnation knows which facets are busy. Arm before crossing any RPC.
    const first = this.deadlines()[0];
    if (first) this.#deps.reconcileAlarm(first.at);
    await Promise.all(due.map(([name, claim]) => this.#revive(name, claim)));
  }

  async #revive(name: string, claim: FacetClaim) {
    const { cause } = claim;
    const current = () => this.#facetClaims.get(name) === claim;
    const start = Date.now();
    const late = Math.max(0, start - claim.at);
    let failed = false;
    let replaced = false;
    try {
      if (!current() || this.#deps.stream.versionEnded()) return;
      await this.callFacetAsPlatform(name, [["revive"]], cause);
      replaced = !current();
      if (replaced || this.#deps.stream.versionEnded()) return;
      this.#claimFacetAlarm(name, null);
      this.#facetRevived(name);
    } catch (error) {
      // The processor can cancel or schedule its next wake inside revive.
      // Even an identical timestamp denotes a different claim.
      failed = true;
      replaced = !current();
      if (replaced || this.#deps.stream.versionEnded()) return;
      const code = errorCode(error);
      if (code === "FACET_ABORTED" || code === "FACET_RESTARTED") {
        this.#claimFacetAlarm(name, Date.now(), cause);
        return;
      }
      if (code === "PERMANENT_FAILURE") {
        this.#deps.stream.append({
          type: "events.iterate.com/itx/work-failed",
          payload: { facet: name, error: error instanceof Error ? error.message : String(error) },
        });
        if (current()) this.#claimFacetAlarm(name, null);
        return;
      }
      reportIssue("iterate-context.revive", error, { name, path: this.#deps.path });
      if (code === "NO_FACET") return this.#claimFacetAlarm(name, null);
      const failures = this.#facetReviveFailed(name);
      this.#claimFacetAlarm(
        name,
        Date.now() + Math.min(REVIVE_AFTER_MS * 2 ** failures, REVIVE_AFTER_MAX_MS),
        cause,
      );
    } finally {
      this.#reviving.delete(name);
      if (!this.#deps.stream.versionEnded()) this.#deps.reconcileAlarm();
      const duration = Date.now() - start;
      if (failed || late >= 250 || duration >= 250)
        this.#deps.metrics("facet.revive_ms", [
          duration, late, start, Number(failed), Number(replaced),
        ], name.slice(0, 100));
    }
  }

  async abort(name: string, reason: string | undefined): Promise<void> {
    // oxlint-disable-next-line iterate/simple-truthiness-check -- name arrives as a client-authored itx expression argument; the static string type is the API contract, not a runtime guarantee
    if (typeof name !== "string")
      throw new Error("itx.facets.abort(name, reason?): name the facet");
    if (name === CoreContract.slug || name === CONTEXT_ACTIVITIES_FACET)
      throw new Error(`"${name}" is built into the context — never a facet, nothing to abort`);
    if (firstPartyFacetClassOf(name)) assertFacetPlacement(name, this.#deps.path);
    else this.#facetStartupMemoFor(name, undefined);
    const why = reason ? `: ${reason}` : "";
    await this.#restart(name, "itx.facets.abort", () =>
      this.#abortFacetIfRunning(name, `facet "${name}" aborted${why}`, {
        code: "FACET_ABORTED",
        message: `facet "${name}" was aborted${why} — its next call starts it fresh`,
      }),
    );
  }

  async startFacetsTheLastIncarnationRan(): Promise<{
    reset: string[];
    startMs: Map<string, number>;
  }> {
    const ran = Array.from(this.#deps.ctx.storage.kv.list({ prefix: "facet-ran:" }), ([key]) =>
      key.slice("facet-ran:".length),
    );
    const startMs = new Map<string, number>();
    for (const name of ran) this.#ranThisIncarnation.add(name);
    const reset = ran.filter(
      (name) => !firstPartyFacetClassOf(name) && !this.#facetClaims.has(name),
    );
    // A claimed or custom loaded child still needs the input gate. In
    // that case keep all of the old starts in the same parallel batch.
    const deferRoot =
      this.#deps.path === "/" &&
      "FacetStorageGuard" in this.#deps.ctx.exports &&
      ran.every((name) => {
        if (firstPartyFacetClassOf(name)) return true;
        if (this.#facetClaims.has(name) || this.#pinnedFacets.has(name)) return false;
        const memo =
          this.#facetStartupMemoByName.get(name) ??
          this.#deps.ctx.storage.kv.get<FacetSpec>(`facet:${name}`);
        return !!memo && rootBirthSource(memo);
      });
    await this.#restartAll(
      "birth",
      ran.map((name) => ({
        name,
        abort: reset.includes(name)
          ? () =>
              this.#abortFacetIfRunning(name, "reset: loaded, unclaimed, and its context reborn")
          : null,
      })),
      startMs,
      deferRoot ? rootOpens(this.#deps, reset) : undefined,
    );
    return { reset, startMs };
  }

  rootBirthGuardCount(): number {
    return [...this.#guards.values()].filter((guard) => guard.openAtBirth).length;
  }

  // The constructor gate is now released. Resume even children without
  // subscribers. A retry belongs to this background task only. Readers
  // never wait on its backoff or inherit permission to skip a cooldown.
  async resumeRootBirth(): Promise<void> {
    if (this.#deps.path !== "/") return;
    await Promise.all(
      [...this.#guards].map(async ([name, guard]) => {
        if (!guard.openAtBirth) return;
        const memo = this.#facetStartupMemoByName.get(name);
        if (!memo) return;
        const ownsGuard = () =>
          this.#guards.get(name) === guard && this.#facetStartupMemoByName.get(name) === memo;
        for (let attempt = 0; attempt < 2 && ownsGuard(); attempt++) {
          try {
            // Non-platform materialization opens the child and records the
            // loaded identity itself, just as it does for a demand reader.
            await this.#materialize(name, undefined, memo, {
              platformStart: false,
              resuming: guard,
            });
            return;
          } catch (error) {
            if (!ownsGuard()) return;
            reportIssue("iterate-context.resume-root", error, { name, attempt });
            const kind = failureKind(error);
            if (attempt || kind === "refused") return;
            const delay =
              guard.retryAt > Date.now()
                ? guard.retryAt - Date.now()
                : RETRY_AFTER_MS[isPlatformFailureKind(kind) ? kind : "disconnected"];
            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }
        }
      }),
    );
  }

  // Predict only for a directly addressed published wake processor. The
  // root already has its own rules and must never predict a call to itself.
  hasGuardedRootWakeProcessor(): boolean {
    if (!this.#guards.size || this.#deps.path === "/") return false;
    const state = this.#deps.stream.coreReducedState;
    if (state.paused) return false;
    const wake = { type: "events.iterate.com/itx/woken" };
    return Object.values(state.subscriptions).some((row) => {
      const facet = row.hostedFacet;
      if (!facet || facet.cacheKey || row.halted || !this.#guards.has(facet.name)) return false;
      const memo = this.#facetStartupMemoByName.get(facet.name);
      return (
        !!memo &&
        !memo.cacheKey &&
        jsonEqual(memo.source, facet.source) &&
        jsonEqual(row.target, ["itx", "builtins", "facets", ["get", facet.name], "processEventBatch"]) &&
        consumesEvent(row.consumes, wake)
      );
    });
  }

  // This is only a quiet-sweep exception. Do not create a pin, wake a
  // sibling or keep it on an old publication. Use actual loaded identities
  // since a pinned child can still be serving an earlier publication.
  #keptForPin(name: string): boolean {
    if (!this.#pinnedFacets.size || !this.#liveFacetNames.has(name)) return false;
    const peer = this.#facetStartupMemoByName.get(name);
    const loader = this.#loaderIdByName.get(name);
    if (!loader || !peer?.mainModule || peer.cacheKey || !this.#canGuard(name, peer, "reset"))
      return false;
    for (const [owner, peers] of this.#pinnedFacets) {
      if (!peers.has(name) || !this.#liveFacetNames.has(owner)) continue;
      if (this.#loaderIdByName.get(owner) !== loader) continue;
      const holder = this.#facetStartupMemoByName.get(owner);
      if (
        holder && !holder.cacheKey && holder.mainModule === peer.mainModule &&
        jsonEqual(holder.source, peer.source)
      ) return true;
    }
    return false;
  }

  async resetUnclaimedLoadedFacets(): Promise<string[]> {
    const start = Date.now();
    const reset: string[] = [];
    const unheld = (name: string) => !this.#facetClaims.has(name) && !this.#pinnedFacets.has(name);
    // A confirmed storage guard has no app to stop. Replacing it discards
    // backoff and recovery ownership. A failed guard still needs a start.
    const guarded = (name: string) => {
      const guard = this.#guards.get(name);
      return guard?.confirmed || !!guard?.opening;
    };
    const idle = Array.from(this.#deps.ctx.storage.kv.list({ prefix: "facet-ran:" }), ([key]) =>
      key.slice("facet-ran:".length),
    ).filter((name) => !firstPartyFacetClassOf(name) && unheld(name));
    const unguarded = idle.filter((name) => !guarded(name));
    const candidates = unguarded.filter((name) => !this.#keptForPin(name));
    await this.#restartAll(
      "quiet",
      candidates.map((name) => {
        const generation = this.#facetGeneration(name);
        return {
          name,
          // Recheck in the gate. A new pin, claim or generation wins.
          when: () =>
            this.#facetGenerationByName.get(name) === generation &&
            unheld(name) && !guarded(name) && !this.#keptForPin(name),
          abort: () => {
            reset.push(name);
            this.#abortFacetIfRunning(name, "reset: loaded, unclaimed, and its context quiet");
          },
        };
      }),
    );
    if (idle.length)
      this.#deps.metrics("facet.quiet_ms", [
        Date.now() - start,
        idle.length,
        idle.length - unguarded.length,
        candidates.length - reset.length,
        reset.length,
        this.#pinnedFacets.size,
        start,
        unguarded.length - candidates.length,
      ]);
    return reset;
  }

  // A facet restarted mid-life lost its processor's work in flight, a live session too: its claim
  // falls due now, so `revive` takes it up from the log at its start, not at its next event.
  async #restart(name: string, why: string, abort: () => void): Promise<boolean> {
    const [started] = await this.#restartAll(why, [{ name, abort }]);
    if (started) this.#reviveAfterRestart(name);
    return started!;
  }

  #reviveAfterRestart(name: string, at = Date.now()): void {
    if (rowsPushingFacet(this.#deps.stream.coreReducedState, name).length > 0)
      this.#writeOutsideStarts(() =>
        this.#claimFacetAlarm(
          name,
          at,
          this.#facetClaims.get(name)?.cause ?? this.#deps.cause(),
        ),
      );
  }

  // Under `blockConcurrencyWhile`, so no commit lands between a facet's stop and its start
  // (FACET_START_WATCHDOG_MS). Never throws: a callback that throws there resets the object.
  #restartAll(
    why: string,
    restarts: { name: string; abort: (() => void) | null; when?: () => boolean }[],
    startMs?: Map<string, number>,
    openAtBirth?: OpenAtBirth,
  ): Promise<boolean[]> {
    if (restarts.length === 0) return Promise.resolve([]);
    return ruleSnapshots.withInputLock(this.#deps.ctx, this.#deps.metrics, () =>
      this.#betweenStopsAndStarts(async () => {
        const selected = restarts.filter(({ when }) => !when || when());
        for (const { abort } of selected) abort?.();
        const owed: (() => void)[] = [];
        const batch = new AbortController();
        const deadline = criticalSectionDeadline(FACET_START_WATCHDOG_MS, batch.signal);
        const startedAt = Date.now();
        const started = await Promise.all(
          selected.map(({ name }) =>
            this.#start(name, why, owed, deadline, openAtBirth).finally(() =>
              startMs?.set(name, Date.now() - startedAt),
            ),
          ),
        );
        batch.abort();
        for (const write of owed) write();
        return started;
      }),
    );
  }

  #stopsNotStarted = 0;
  readonly #writesAfterStarts: (() => void)[] = [];
  async #betweenStopsAndStarts<T>(work: () => Promise<T>): Promise<T> {
    this.#stopsNotStarted++;
    try {
      return await work();
    } finally {
      if (--this.#stopsNotStarted === 0)
        for (const write of this.#writesAfterStarts.splice(0)) write();
    }
  }
  #writeOutsideStarts(write: () => void): void {
    if (this.#stopsNotStarted > 0) this.#writesAfterStarts.push(write);
    else write();
  }

  #keptModulesOf(name: string, memo: FacetSpec, loaderIdOf: () => string | undefined): KeptModules {
    const row = `facet:${name}:modules`;
    type Kept = { key: string; files: WorkerModules };
    return {
      get: (key) => {
        const kept = this.#deps.ctx.storage.kv.get<Kept>(row);
        return kept?.key === key ? kept.files : undefined;
      },
      keep: (key, files) => {
        if (2 * JSON.stringify(files).length > KEPT_MODULES_MAX_BYTES) return;
        this.#writeOutsideStarts(() => {
          if (this.#facetStartupMemoByName.get(name) !== memo) return;
          if (this.#loaderIdByName.get(name) !== loaderIdOf()) return;
          try {
            this.#deps.ctx.storage.kv.put(row, { key, files } satisfies Kept);
          } catch (error) {
            console.warn({
              event: "facet.platform-failure-keep-modules",
              namespace: "iterate-context",
              name,
              message: String(error instanceof Error ? error.message : error).slice(0, 512),
            });
          }
        });
      },
    };
  }

  // A room can also host an agent. Its producers have the same callbacks
  // into this context as those on the conventional path. Use the current
  // committed subscription, never a description, a path guess or an RPC.
  #hostsAgent(): boolean {
    if (this.#deps.path.startsWith("/agents/")) return true;
    if (this.#deps.path === "/") return false;
    const state = this.#deps.stream.coreReducedState;
    const row = state.subscriptions.agent;
    if (state.paused || !row || row.halted || !row.hostedFacet) return false;
    const facet = row.hostedFacet;
    if (
      facet.name !== "agent" ||
      facet.className !== "AgentFacet" ||
      !facet.mainModule ||
      !row.consumes?.includes("events.iterate.com/agent/context-added") ||
      !directlyPushesFacet(state, row, "agent")
    )
      return false;
    if (!facet.cacheKey) return jsonEqual(facet.source, ["itx", ["cd", "/"], "config"]);
    if (
      facet.mainModule !== "facets.ts" ||
      facet.shared ||
      typeof facet.cacheKey !== "string" ||
      !/^agent:[a-f0-9]{24}$/.test(facet.cacheKey)
    )
      return false;
    if (facet.source !== undefined) return pinnedAgentSource(facet.source);

    // Older checkpoints omitted the source. Never infer it from the key alone.
    const memo =
      this.#facetStartupMemoByName.get("agent") ??
      this.#deps.ctx.storage.kv.get<FacetSpec>("facet:agent");
    return (
      !!memo &&
      !memo.shared &&
      memo.cacheKey === facet.cacheKey &&
      memo.className === facet.className &&
      memo.mainModule === facet.mainModule &&
      pinnedAgentSource(memo.source)
    );
  }

  // These three processors normally start together. Leaving either shared
  // observer under the input lock would still block a cold repository read.
  #canDeferRepoProcessor(name: string, memo: FacetSpec): boolean {
    const state = this.#deps.stream.coreReducedState;
    if (this.#deps.path === "/" || state.paused) return false;
    const repo = state.subscriptions["repo-v2"];
    const owner = repo?.hostedFacet;
    const wake = { type: "events.iterate.com/itx/woken" };
    if (
      !owner || repo.halted || owner.name !== "repo-v2" || owner.className !== "RepoFacet" ||
      owner.mainModule !== "stdlib/repo-facet.ts" || owner.cacheKey || owner.shared ||
      !jsonEqual(owner.source, ["itx", ["cd", "/"], "config"]) ||
      !repo.consumes?.includes("events.iterate.com/repo/create-requested") ||
      !repo.consumes.includes("events.iterate.com/repo/pushed") ||
      !repo.consumes.includes("events.iterate.com/repo/commit-completed") ||
      consumesEvent(repo.consumes, wake) || !directlyPushesFacet(state, repo, owner.name)
    ) return false;

    const row = state.subscriptions[name];
    const facet = row?.hostedFacet;
    if (
      !facet || row.halted || facet.name !== name || facet.className !== memo.className ||
      facet.mainModule !== memo.mainModule || facet.cacheKey !== memo.cacheKey ||
      !!facet.shared !== !!memo.shared || !directlyPushesFacet(state, row, name)
    ) return false;
    if (name === owner.name) return jsonEqual(memo.source, owner.source);
    if (!memo.shared || !consumesEvent(row.consumes, wake)) return false;
    if (name === "config")
      return memo.className === "ProcessEventFacet" && memo.mainModule === "config/process-event.ts" &&
        !memo.cacheKey && jsonEqual(memo.source, owner.source) && jsonEqual(facet.source, owner.source);
    // The durable marker of a keyed processor may omit the source. Check
    // the complete stored call and refuse even a pinned variant.
    return name === "interests" && memo.className === "InterestsDurableObject" &&
      memo.mainModule === "interests/worker.ts" && memo.cacheKey === "interests:1" &&
      (facet.source === undefined || jsonEqual(facet.source, memo.source)) &&
      jsonEqual(memo.source, ["itx", ["cd", "/"], "config", ["appTree", { app: "/repos/interests" }]]);
  }

  // Both a published name and a keyed call into a published config can
  // call back into the parent. Only the resolver can attest the latter.
  // Prepare replacements before stopping anything. Keep reset policy separate.
  #canGuard(
    name: string,
    memo: FacetSpec,
    during: "reset" | "replacement",
    keyScope?: string,
  ): boolean {
    if (isWorkerModules(memo.source) || !("FacetStorageGuard" in this.#deps.ctx.exports))
      return false;
    if (during === "reset" && this.#canDeferRepoProcessor(name, memo)) return true;
    const agent = this.#hostsAgent();
    if (memo.cacheKey)
      return agent || (during === "replacement" && this.#deps.path !== "/" && !!keyScope);
    const published = !!memo.mainModule && jsonEqual(memo.source, ["itx", ["cd", "/"], "config"]);
    return published && (during === "replacement" ? this.#deps.path !== "/" : agent);
  }

  async #guardStorage(name: string, guard: StorageGuard): Promise<void> {
    const { FacetStorageGuard } = this.#deps.ctx.exports as unknown as {
      FacetStorageGuard(options: object): DurableObjectClass;
    };
    guard.confirmed = false;
    this.#guards.set(name, guard);
    const stub = this.#deps.ctx.facets.get(name, () => ({ class: FacetStorageGuard({}) }));
    await (stub as unknown as { ping(): Promise<void> }).ping();
    guard.confirmed = true;
  }

  async #start(
    name: string,
    why: string,
    owed: (() => void)[],
    deadline: Promise<void>,
    openAtBirth?: OpenAtBirth,
  ): Promise<boolean> {
    if (retiredFacet(this.#deps.path, name)) return false;
    const startedAt = Date.now();
    const steps: ItxExpression = [["ping"]];
    const watchdog: FacetCallWatchdog = { watchdogMs: FACET_START_WATCHDOG_MS, onTimeout: "leave" };
    const startedIfRefused = (error: unknown) => {
      if (!isMissingRpcMethod(error, "ping")) throw error;
    };
    const start = async () => {
      const firstPartyClassName = firstPartyFacetClassOf(name);
      const facetStartupMemo = firstPartyClassName
        ? undefined
        : this.#facetStartupMemoFor(name, undefined);
      if (
        (why === "birth" || why === "quiet") &&
        !this.#facetClaims.has(name) &&
        facetStartupMemo &&
        (openAtBirth || this.#canGuard(name, facetStartupMemo, "reset"))
      ) {
        await this.#guardStorage(name, { retryAt: 0, openAtBirth });
        if (!facetStartupMemo.cacheKey)
          this.#deps.metrics(
            "facet.published_guard_ms",
            [Date.now() - startedAt, Number(why === "birth")],
            name.slice(0, 100),
          );
        return;
      }
      const started = await this.#materialize(name, firstPartyClassName, facetStartupMemo, {
        platformStart: true,
      });
      try {
        if (started.openCapabilities) {
          await withTimeout(
            started
              .openCapabilities()
              .catch(
                warnOnLoadedCallError({
                  steps: "open",
                  callerPath: this.#deps.caller().path || this.#deps.path,
                  where: `facet "${name}"`,
                  loaderId: started.loaderId,
                }),
              )
              .then(() => {
                started.generation.opened = true;
              }),
            watchdog.watchdogMs,
            () => `facet "${name}" open()`,
          );
        } else {
          await this.#call(started, name, steps, watchdog).catch(startedIfRefused);
        }
        if (started.recordLoadedIdentity) owed.push(started.recordLoadedIdentity);
      } catch (error) {
        // Not queued behind a call's recovery of the same facet: this start holds
        // `blockConcurrencyWhile`, which that recovery would wait on.
        if (!this.#isRecoverableFacetFailure(name, error, started)) throw error;
        await this.#recover(
          name,
          firstPartyClassName,
          facetStartupMemo,
          () => steps,
          { failedOn: started, error },
          watchdog,
          {},
          owed,
        ).catch(startedIfRefused);
      }
    };
    try {
      await Promise.race([
        start(),
        deadline.then(() => {
          throw codedError(
            "TIMEOUT",
            `facet "${name}" start: no answer in ${FACET_START_WATCHDOG_MS / 1000}s`,
          );
        }),
      ]);
      owed.push(() => this.#markRan(name));
      return true;
    } catch (error) {
      if (errorCode(error) === "NO_FACET") return true;
      if (errorCode(error) === "INVALID_INPUT") {
        owed.push(() => this.#forgetRan(name));
        console.info({
          event: "facet.start-refused",
          namespace: "iterate-context",
          name,
          why,
          message: String(error instanceof Error ? error.message : error).slice(0, 512),
        });
        return false;
      }
      owed.push(() => this.#markRan(name));
      console.warn({
        event: isFacetStartPlatformFailure(error)
          ? "facet.platform-failure-start"
          : "facet.start-failed",
        namespace: "iterate-context",
        name,
        why,
        elapsedMs: Date.now() - startedAt,
        message: String(error instanceof Error ? error.message : error).slice(0, 512),
      });
      return false;
    }
  }

  #markRan(name: string): void {
    if (this.#ranThisIncarnation.has(name)) return;
    this.#ranThisIncarnation.add(name);
    this.#deps.ctx.storage.kv.put(`facet-ran:${name}`, true);
  }

  #forgetRan(name: string): void {
    this.#ranThisIncarnation.delete(name);
    this.#deps.ctx.storage.kv.delete(`facet-ran:${name}`);
  }

  #facetReviveFailed(name: string) {
    const failures = (this.#facetReviveFailures.get(name) ?? 0) + 1;
    this.#facetReviveFailures.set(name, failures);
    this.#deps.ctx.storage.kv.put(`facet-claim-failures:${name}`, failures);
    return failures;
  }
  #facetRevived(name: string) {
    this.#facetReviveFailures.delete(name);
    this.#deps.ctx.storage.kv.delete(`facet-claim-failures:${name}`);
  }
  #claimFacetAlarm(
    name: string,
    at: number | null,
    cause = this.#facetClaims.get(name)?.cause,
  ): void {
    if (at === null) {
      this.#facetClaims.delete(name);
      this.#deps.ctx.storage.kv.delete(`facet-claim:${name}`);
    } else {
      const claim: FacetClaim = cause ? { at, cause } : { at };
      this.#facetClaims.set(name, claim);
      this.#deps.ctx.storage.kv.put(`facet-claim:${name}`, claim);
    }
    this.#deps.reconcileAlarm(at === null ? undefined : this.#due(name, at));
  }

  owedCause(dueBy: number): Cause | undefined {
    return deepestCause(
      [...this.#facetClaims]
        .filter(([name, claim]) => this.#due(name, claim.at) <= dueBy)
        .map(([, claim]) => claim.cause),
    );
  }

  refreshFacetStartupMemosFromHostingConfigurations(committedEvents: StreamEvent[]): void {
    for (const event of committedEvents) {
      if (event.type !== "events.iterate.com/itx/subscription-configured") continue;
      const { name, target } = event.payload as SubscriptionConfiguredPayload;
      const hosted = this.#deps.stream.coreReducedState.subscriptions[name]?.hostedFacet;
      if (!target || !hosted) continue;
      this.#sayHosted(hosted.name);
      try {
        const spec = facetSpecFromHostingTarget(
          this.#deps.resolveItxExpression(normalizedItxExpression(target)).at(-1)!,
        );
        if (!spec || firstPartyFacetClassOf(spec.name)) continue;
        this.#facetStartupMemoFor(spec.name, spec as FacetSpec);
      } catch (error) {
        reportIssue("iterate-context.facet-startup-memo", error, { name, path: this.#deps.path });
      }
    }
  }

  #sayHosted(name: string): void {
    if (this.#hostedToSay.size === 0)
      queueMicrotask(() => {
        const names = [...this.#hostedToSay];
        this.#hostedToSay.clear();
        for (const hosted of names)
          try {
            this.#deps.stream.append({
              type: "events.iterate.com/itx/facet-hosted",
              ephemeral: true,
              payload: { name: hosted },
            });
          } catch {
          }
      });
    this.#hostedToSay.add(name);
  }
  readonly #hostedToSay = new Set<string>();

  firstPartyFacetsHosted(): string[] {
    const ran = Array.from(this.#deps.ctx.storage.kv.list({ prefix: "facet-ran:" }), ([key]) =>
      key.slice("facet-ran:".length),
    );
    const hosted = Object.values(this.#deps.stream.coreReducedState.subscriptions).flatMap((row) =>
      row.hostedFacet ? [row.hostedFacet.name] : [],
    );
    return [...new Set([...ran, ...this.#facetClaims.keys(), ...hosted])].filter(
      (name) => !!firstPartyFacetClassOf(name),
    );
  }

  deleteEveryFacet(): string[] {
    const names = new Set(this.#liveFacetNames);
    for (const prefix of ["facet-ran:", "facet-claim:", "facet-claim-failures:"])
      for (const [key] of this.#deps.ctx.storage.kv.list({ prefix })) names.add(key.slice(prefix.length));
    for (const [key, row] of this.#deps.ctx.storage.kv.list({ prefix: "facet:" }))
      if (Object.hasOwn(Object(row), "className")) names.add(key.slice("facet:".length));
    if (names.delete(CoreContract.slug)) {
      this.#claimFacetAlarm(CoreContract.slug, null);
      this.#facetRevived(CoreContract.slug);
    }
    names.delete(CONTEXT_ACTIVITIES_FACET);
    for (const name of names)
      this.#deleteFacet(
        name,
        firstPartyFacetClassOf(name) || this.#deps.ctx.storage.kv.get<FacetSpec>(`facet:${name}`)?.className,
      );
    return [...names];
  }

  deleteFacetsWhoseHostingSubscriptionWasRemoved(
    committedEvents: StreamEvent[],
    subscriptionsBeforeCommit: CoreState["subscriptions"],
  ): void {
    for (const event of committedEvents) {
      if (event.type !== "events.iterate.com/itx/subscription-configured") continue;
      const { name, target } = event.payload as SubscriptionConfiguredPayload;
      const removedRow = !target ? subscriptionsBeforeCommit[name] : undefined;
      const hosted = removedRow?.hostedFacet;
      if (!hosted) continue;
      const stillHosted = Object.values(this.#deps.stream.coreReducedState.subscriptions).some(
        (row) => row.hostedFacet?.name === hosted.name,
      );
      if (!stillHosted) this.#deleteFacet(hosted.name, hosted.className);
    }
  }

  handle(name: string, spec?: FacetSpec): FacetHandle {
    const facetHandle = new FacetHandle((called) => {
      const caller = this.#deps.caller();
      const itxExpressionSteps = firstPartyFacetClassOf(name)
        ? called
        : fetchStepsForLoadedCode(called, caller);
      const [first] = itxExpressionSteps;
      if (
        caller.app &&
        Array.isArray(first) &&
        first[0] === "fetch" &&
        first[1] instanceof Request &&
        first[1].headers.get("Upgrade")?.toLowerCase() === "websocket"
      )
        throw codedError(
          "FACET_NO_UPGRADE",
          `facet "${name}": loaded code cannot upgrade a facet socket`,
        );
      const steps = itxExpressionSteps.map(itxExpressionStepName);
      const isFetch = steps[0] === "fetch";
      const callName = `${name}.${steps.join(".")}`.slice(0, 200);
      const callId = `${this.#deps.path}#${callName}`;
      const onBehalfOf = isFetch ? undefined : askerOf(caller, callId, this.#deps.path);
      const call = (cause: Cause | undefined) =>
        this.#callFacet(name, spec, itxExpressionSteps, {
          byItxExpression: true,
          cause,
          onBehalfOf,
        });
      const cause = isFetch ? this.#deps.cause() : this.#deps.causeOfCall(callName);
      return cause instanceof Promise ? cause.then(call) : call(cause);
    });
    this.#facetAddressByFacetHandle.set(facetHandle, { name, spec });
    return facetHandle;
  }

  /** A line to a loaded facet, which a facet of this room calls with no room between them; or
   *  none: a first-party facet lends none, nor code older than lines, and a call through the room
   *  says what else is wrong. */
  async lendLine(facetHandle: FacetHandle, callerPath: string): Promise<unknown> {
    const name = this.nameOf(facetHandle);
    if (firstPartyFacetClassOf(name)) return undefined;
    const { spec } = this.#facetAddressByFacetHandle.get(facetHandle)!;
    try {
      return await this.#callFacet(name, spec, [["lendLine", callerPath]]);
    } catch {
      return undefined;
    }
  }

  hostsLoadedCode(facetHandle: FacetHandle): boolean {
    return !firstPartyFacetClassOf(this.nameOf(facetHandle));
  }

  nameOf(facetHandle: FacetHandle): string {
    const facetAddress = this.#facetAddressByFacetHandle.get(facetHandle);
    if (!facetAddress)
      throw new Error("facet: a FacetHandle this context's facet host never minted");
    return facetAddress.name;
  }

  async callFacetAsPlatform(
    facet: string | FacetHandle,
    itxExpressionSteps: ItxExpression,
    cause = this.#deps.cause(),
    delivery?: FacetDelivery,
  ): Promise<unknown> {
    if (typeof facet === "string")
      return this.#callFacet(facet, undefined, itxExpressionSteps, { cause });
    const facetAddress = this.#facetAddressByFacetHandle.get(facet);
    if (!facetAddress)
      throw new Error("facet: a FacetHandle this context's facet host never minted");
    return this.#callFacet(facetAddress.name, facetAddress.spec, itxExpressionSteps, {
      cause,
      delivery: delivery?.stillOwed
        ? jsonEqual(itxExpressionSteps, [["catchUpFromLog"]]) ||
          jsonEqual(itxExpressionSteps, [["catchUpFromLog", { reportProgress: true }]])
          ? delivery : undefined
        : delivery && itxExpressionStepName(itxExpressionSteps[0]) === "processEventBatch"
          ? delivery
          : undefined,
    });
  }

  async #callFacet(
    name: string,
    spec: FacetSpec | undefined,
    itxExpressionSteps: ItxExpression,
    { byItxExpression = false, cause, onBehalfOf, delivery }: FacetCallOptions = {},
  ): Promise<unknown> {
    // oxlint-disable-next-line iterate/simple-truthiness-check -- name arrives as a client-authored itx expression argument; the static string type is the API contract, not a runtime guarantee, so a non-string is rejected with a usage error
    if (typeof name !== "string")
      throw new Error(
        "itx.facets.get(name, spec?): name the facet; pass { source, className } to load and host it",
      );
    if (itxExpressionSteps.length === 0) throw new Error(`facet: name a method`);
    if (name === CoreContract.slug) {
      if (spec) throw new Error(`"${name}" is the core reduce — never a facet name`);
      return (
        await walkSteps(
          {
            value: { snapshot: () => this.#deps.stream.coreReducedStateSnapshot() },
            receiver: undefined,
          },
          itxExpressionSteps,
        )
      ).value;
    }
    if (name === CONTEXT_ACTIVITIES_FACET) {
      if (spec) throw new Error(`"${name}" is the context activity stack — never a facet name`);
      return (
        await walkSteps(
          {
            value: {
              snapshot: () => this.#deps.activitiesSnapshot?.() ?? [],
              liveSnapshot: () => this.#deps.activitiesLiveSnapshot?.() ?? { rev: 0, state: [] },
            },
            receiver: undefined,
          },
          itxExpressionSteps,
        )
      ).value;
    }
    const firstPartyClassName = firstPartyFacetClassOf(name);
    if (firstPartyClassName && spec)
      throw new Error(
        `facet "${name}" is first-party — hosted from this worker's own ${firstPartyClassName}, never a loaded source; call itx.facets.get("${name}") without a spec`,
      );
    assertFacetPlacement(name, this.#deps.path);
    const facetStartupMemo = firstPartyClassName
      ? undefined
      : this.#facetStartupMemoFor(name, spec);
    if (PROCESSOR_READS.has(itxExpressionStepName(itxExpressionSteps[0]) ?? ""))
      await this.#deps.deliveriesQueuedFor(name);
    // A recovery sends the call again: each send of a fetch takes its own copy of the body.
    const [first, ...rest] = itxExpressionSteps;
    const fetched =
      Array.isArray(first) && first[0] === "fetch" && first[1] instanceof Request
        ? resendableRequest(cause ? requestCausedBy(first[1], cause) : first[1])
        : undefined;
    const stepsToSend = fetched
      ? (): ItxExpression => [["fetch", fetched.send(), ...first.slice(2)], ...rest]
      : () => itxExpressionSteps;
    const callOptions = { byItxExpression, cause, onBehalfOf };
    this.#markRan(name);
    this.#facetWorkInFlight++;
    try {
      const materialized = await this.#materialize(name, firstPartyClassName, facetStartupMemo, {
        platformStart: false,
        delivery,
      }).catch((error: unknown) => {
        if (
          errorCode(error) === "INVALID_INPUT" &&
          !this.#guards.has(name) &&
          !this.#materializedThisIncarnation.has(name)
        )
          this.#forgetRan(name);
        throw error;
      });
      try {
        if (delivery?.stillOwed && !delivery.stillOwed())
          throw unavailableError("overloaded", "facet catch-up superseded");
        const answer = await this.#callOn(
          materialized,
          name,
          stepsToSend,
          FACET_CALL_WATCHDOG,
          callOptions,
        );
        materialized.recordLoadedIdentity?.();
        return answer;
      } catch (error) {
        if (!this.#isRecoverableFacetFailure(name, error, materialized)) throw error;
        const owed: (() => void)[] = [];
        try {
          return await this.#afterEarlierRecoveries(name, () =>
            this.#betweenStopsAndStarts(() =>
              this.#recover(
                name,
                firstPartyClassName,
                facetStartupMemo,
                stepsToSend,
                { failedOn: materialized, error },
                FACET_CALL_WATCHDOG,
                callOptions,
                owed,
              ),
            ),
          );
        } finally {
          for (const write of owed) write();
        }
      }
    } finally {
      fetched?.release();
      this.#facetWorkInFlight--;
    }
  }

  async #callOn(
    materialized: MaterializedFacet,
    name: string,
    stepsToSend: () => ItxExpression,
    watchdog: FacetCallWatchdog,
    { byItxExpression = false, cause, onBehalfOf }: FacetCallOptions,
  ): Promise<unknown> {
    const send = () => {
      const itxExpressionSteps = stepsToSend();
      const firstName = itxExpressionStepName(itxExpressionSteps[0]) ?? "";
      if (byItxExpression && FACET_INTERNAL_METHODS.has(firstName))
        throw codedError(
          "FORBIDDEN",
          `facet "${name}": ${JSON.stringify(firstName)} is a platform-internal hook`,
        );
      const withCause = Boolean(cause && firstName !== "fetch");
      const callerPath = this.#deps.caller().path || this.#deps.path;
      return this.#call(
        materialized,
        name,
        withCause
          ? [["callWithCause", cause, itxExpressionSteps, onBehalfOf, callerPath]]
          : itxExpressionSteps,
        watchdog,
      );
    };
    try {
      return await send();
    } catch (error) {
      // workerd starts an idle facet's instance anew while this host stays awake, and the new
      // instance was never opened: the host learns that only from its refusal. The call is sent
      // again, so a fetch takes a fresh copy of its body.
      if (
        !materialized.openCapabilities ||
        !(error instanceof Error) ||
        !error.message.includes("FACET_NOT_OPENED")
      )
        throw error;
      materialized.generation.opened = false;
      return await send();
    }
  }

  async #recover(
    name: string,
    firstPartyClassName: string | undefined,
    facetStartupMemo: FacetSpec | undefined,
    stepsToSend: () => ItxExpression,
    failure: { failedOn: MaterializedFacet; error: unknown },
    watchdog: FacetCallWatchdog,
    callOptions: FacetCallOptions,
    owed: (() => void)[],
  ): Promise<unknown> {
    let { failedOn, error } = failure;
    let retriedOnReplacement = false;
    let restarted = false;
    for (;;) {
      if (facetStartupMemo && this.#facetStartupMemoByName.get(name) !== facetStartupMemo)
        throw codedError("NO_FACET", `facet "${name}" was deleted or reconfigured while it recovered`);
      if (this.#facetGeneration(name) !== failedOn.generation) {
        if (retriedOnReplacement) throw error;
        retriedOnReplacement = true;
      } else {
        if (restarted || !isFacetStartPlatformFailure(error)) throw error;
        restarted = true;
        this.#abortFacetIfRunning(name, "platform failure at facet start — restarting");
        failedOn.retireLoadedIdentity?.();
        const restarts = this.restarts(name) + 1;
        owed.push(() => this.#deps.ctx.storage.kv.put(`facet:${name}:restarts`, restarts));
        console.warn({
          event: "facet.platform-failure-retry",
          namespace: "iterate-context",
          name,
          restarts,
          message: error.message,
        });
      }
      const attempt = await this.#materialize(name, firstPartyClassName, facetStartupMemo, {
        platformStart: true,
      });
      try {
        return await this.#callOn(attempt, name, stepsToSend, watchdog, callOptions);
      } catch (attemptError) {
        if (!this.#isRecoverableFacetFailure(name, attemptError, attempt)) throw attemptError;
        failedOn = attempt;
        error = attemptError;
      } finally {
        if (attempt.recordLoadedIdentity) owed.push(attempt.recordLoadedIdentity);
      }
    }
  }

  #isRecoverableFacetFailure(
    name: string,
    error: unknown,
    attempt: MaterializedFacet,
  ): error is Error {
    if (attempt.startupFailed()) return false;
    if (isFacetStartPlatformFailure(error)) return true;
    return (
      error instanceof Error &&
      error.message === "platform failure at facet start — restarting" &&
      this.#facetGeneration(name) !== attempt.generation
    );
  }

  // Resolve all source RPCs before entering this section, but mint the loader
  // stub *inside* it. A getCode callback created in the previous turn cannot
  // run while open() holds the input lock. Return failures across the lock:
  // throwing from blockConcurrencyWhile resets the entire context.
  async #activate(
    name: string,
    guard: StorageGuard,
    memo: FacetSpec,
    loaderId: string,
    bind: () => MaterializedFacet,
    preparingAt: number,
    isCurrent?: () => boolean,
    replacing?: { generation: FacetGeneration; live: boolean },
    delivery?: FacetDelivery,
  ): Promise<Activation> {
    const swappingAt = Date.now();
    let queuedMs = -1;
    let openMs = -1;
    let restoreMs = -1;
    let openTimedOut = false;
    let restored = false;
    let enteredAt = swappingAt;
    let batchSize = 1;
    let childMs = -1;
    const open = (size = 1): Promise<Activation> =>
      this.#betweenStopsAndStarts(async () => {
        enteredAt = Date.now();
        batchSize = size;
        queuedMs = enteredAt - swappingAt;
        if (this.#guards.get(name) !== guard) return false;
        if (this.#facetStartupMemoByName.get(name) !== memo) {
          if (replacing) this.#guards.delete(name);
          return false;
        }
        if (delivery?.stillOwed && !delivery.stillOwed()) return false;
        if (
          (isCurrent && !isCurrent()) ||
          (replacing &&
            (this.#facetGeneration(name) !== replacing.generation ||
              this.#liveFacetNames.has(name) !== replacing.live ||
              this.#pinnedFacets.has(name)))
        ) {
          // Nothing stopped. Re-resolve once so a new pin keeps the live
          // child and a superseded publication cannot displace it.
          if (replacing) this.#guards.delete(name);
          return "resolve-again" as const;
        }
        const pendingPin = this.#pinnedFacets.get(name);
        if (replacing) {
          this.#abortForRestart(name, "loaded identity changed", replacing.generation);
          // If open fails, the eventual retry still owes the stopped processor a wake.
          guard.reviveOnOpen = true;
        } else this.#abortFacetIfRunning(name, "activate guarded facet");
        // A pin issued during preparation belongs to the real child, never the
        // temporary storage guard we just stopped.
        if (pendingPin) this.#pinnedFacets.set(name, pendingPin);
        this.#guards.set(name, guard);
        const openingAt = Date.now();
        try {
          const real = bind();
          await withTimeout(real.openCapabilities!(), FACET_ACTIVATION_WATCHDOG_MS, () => {
            openTimedOut = true;
            return "facet open";
          });
          openMs = Date.now() - openingAt;
          if (guard.openAtBirth) childMs = Date.now() - enteredAt;
          this.#guards.delete(name);
          real.generation.opened = true;
          this.#loaderIdByName.set(name, loaderId);
          return true;
        } catch (error) {
          const restoringAt = Date.now();
          openMs = restoringAt - openingAt;
          this.#abortFacetIfRunning(name, "failed facet activation");
          if (pendingPin) this.#pinnedFacets.set(name, pendingPin);
          guard.retryAt = Date.now() + RETRY_AFTER_MS.overloaded;
          try {
            await withTimeout(
              this.#guardStorage(name, guard),
              FACET_ACTIVATION_WATCHDOG_MS,
              "restore guard",
            );
            restored = true;
          } catch (guardError) {
            reportIssue("iterate-context.guard", guardError, { name, path: this.#deps.path });
          }
          restoreMs = Date.now() - restoringAt;
          // Only a local open watchdog followed by a confirmed storage
          // restore can make the first durable catch-up eligible. A failed
          // retry, a replacement or an explicit refusal keeps full backoff.
          guard.catchUp =
            openTimedOut &&
            restored &&
            delivery &&
            !delivery.stillOwed &&
            !guard.catchUp &&
            !guard.reviveOnOpen &&
            !guard.openAtBirth &&
            (this.#hostsAgent() || this.#canDeferRepoProcessor(name, memo))
              ? delivery
              : "spent";
          reportIssue("iterate-context.activate", error, { name, path: this.#deps.path });
          return false;
        }
      });
    let started: Activation;
    try {
      started = await (guard.openAtBirth
        ? guard.openAtBirth(name, open)
        : ruleSnapshots.withInputLock(this.#deps.ctx, this.#deps.metrics, open));
    } finally {
      guard.opening = undefined;
    }
    if (
      guard.reviveOnOpen &&
      started !== "resolve-again" &&
      (started || this.#guards.get(name) === guard)
    )
      this.#reviveAfterRestart(name, started ? Date.now() : guard.retryAt);
    if (guard.openAtBirth)
      this.#deps.metrics(
        "facet.root_open_ms",
        // A fast child can finish before the last sibling releases the gate.
        [
          swappingAt - preparingAt,
          enteredAt - swappingAt,
          Date.now() - enteredAt,
          Number(started === true),
          batchSize,
          childMs,
          Number(started === "resolve-again"),
        ],
        name.slice(0, 100),
      );
    this.#deps.metrics(
      "facet.activation_ms",
      // The swap includes any wait behind earlier activations. Keep the
      // first three fields stable and report each phase on the same point.
      [
        swappingAt - preparingAt,
        Date.now() - swappingAt,
        Number(started === true),
        preparingAt,
        queuedMs,
        openMs,
        restoreMs,
        Number(openTimedOut),
        Number(restored),
        Number(!!replacing),
        Number(!!delivery?.stillOwed),
      ],
      name.slice(0, 100),
    );
    return started;
  }

  // A real caller may already have opened and replaced the child.
  #checkResume(name: string, guard: StorageGuard): void {
    if (this.#guards.get(name) !== guard)
      throw codedError("NO_FACET", `facet "${name}" no longer needs its root start`);
  }

  // Delivery tries again after about 1, 3, 7 and 15 seconds. Without
  // this one chance the first three alarms only observe the cooldown.
  // Reserve synchronously and leave every other caller's deadline intact.
  #reserveCatchUp(name: string, guard: StorageGuard, delivery: FacetDelivery, now: number) {
    const { catchUp: failed, retryAt } = guard;
    const { stillOwed } = delivery;
    if (
      !failed ||
      failed === "spent" ||
      failed.name !== delivery.name ||
      failed.configuredAtOffset !== delivery.configuredAtOffset ||
      failed.after !== delivery.after ||
      guard.opening ||
      retryAt <= now ||
      this.#pinnedFacets.has(name) ||
      !stillOwed?.()
    )
      return;
    guard.catchUp = "spent";
    const generation = this.#facetGeneration(name);
    return {
      ...delivery,
      stillOwed: () =>
        this.#guards.get(name) === guard &&
        guard.retryAt === retryAt &&
        this.#facetGeneration(name) === generation &&
        !this.#pinnedFacets.has(name) &&
        stillOwed(),
    };
  }

  async #materialize(
    name: string,
    firstPartyClassName: string | undefined,
    facetStartupMemo: FacetSpec | undefined,
    {
      platformStart,
      refreshed,
      resuming,
      delivery,
    }: {
      platformStart: boolean;
      refreshed?: "scoped" | "ordinary";
      resuming?: StorageGuard;
      delivery?: FacetDelivery;
    },
  ): Promise<MaterializedFacet> {
    let codeId = this.#deps.deployId;
    let sharedFacet = false;
    const propsAtStart = () =>
      ({
        iterateContextName: this.#deps.iterateContextName,
        name,
        path: this.#deps.path,
        codeId,
        ...(sharedFacet && { shared: true as const }),
        ...(rowsPushingFacet(this.#deps.stream.coreReducedState, name).length > 0 && {
          fedByPushes: true,
        }),
      }) satisfies FacetProps;
    let mintClass: () => DurableObjectClass;
    let retireLoadedIdentity: (() => void) | undefined;
    let recordLoadedIdentity: (() => void) | undefined;
    let materializedLoaderId: string | undefined;
    if (firstPartyClassName) {
      const exportsOf = this.#deps.ctx.exports as unknown as Record<
        string,
        (options: { props: FacetProps }) => DurableObjectClass
      >;
      mintClass = () => exportsOf[firstPartyClassName]!({ props: propsAtStart() });
    } else {
      const memo = facetStartupMemo!;
      if (resuming) this.#checkResume(name, resuming);
      const guard = this.#guards.get(name);
      const preparingAt = Date.now();
      const birthRules =
        guard?.openAtBirth && memo.cacheKey
          ? this.#deps.stream.coreReducedState.itxExpressionRewriteRules
          : undefined;
      const unavailable = () =>
        unavailableError("overloaded", `facet "${name}" failed to activate`);
      const early =
        guard && delivery?.stillOwed
          ? this.#reserveCatchUp(name, guard, delivery, preparingAt)
          : undefined;
      const cooling = (owner: StorageGuard) =>
        owner.retryAt > Date.now() && (owner !== guard || !early?.stillOwed());
      if (guard && (platformStart || cooling(guard))) throw unavailable();
      const resolved = await this.#workerOf(name, memo).then(
        (worker) => ({ worker }),
        (error: unknown) => ({ error }),
      );
      if (resuming) this.#checkResume(name, resuming);
      if (early && !early.stillOwed()) throw unavailable();
      const liveLoaderId = this.#liveFacetNames.has(name)
        ? this.#loaderIdByName.get(name)
        : undefined;
      if ("error" in resolved) {
        if (!liveLoaderId || !isPlatformFailureKind(failureKind(resolved.error)))
          throw resolved.error;
        materializedLoaderId = liveLoaderId;
        mintClass = () => {
          throw resolved.error;
        };
      } else {
        const { worker } = resolved;
        // If the publisher disappeared during preparation, don't fall back
        // to an unscoped restart under the lock on the same request.
        if (refreshed === "scoped" && !worker.keyScope) throw unavailable();
        sharedFacet = memo.shared === true && worker.vouched === true;
        let preparedLoaderId: string | undefined;
        const loader = itxLoader(`facet "${name}"`);
        const { loaderId, load, retire, prepareCode } = await loader.prepareConfinedWorker({
          iterateContextName: this.#deps.iterateContextName,
          vouched: worker.vouched,
          recoveryOwner: this.#deps.itxEntrypoint(false),
          source: worker.source,
          cacheKey: worker.cacheKey,
          keyScope: worker.keyScope,
          mainModule: memo.mainModule,
          moduleIdentity: worker.moduleIdentity,
          publishedModule: worker.publishedModule,
          invoke: worker.invoke,
          kept: this.#keptModulesOf(name, memo, () => preparedLoaderId),
          onLoaderReady: (ms, outcome) =>
            this.#deps.metrics("facet.loader_ready_ms", [ms, outcome], name.slice(0, 100)),
          onPublishedLookup: (ms, result, producerMs) =>
            this.#deps.metrics("facet.published_lookup_ms", [
              ms, result === "memo" ? 1 : result === "files" ? 2 : 3, producerMs, Date.now(),
            ], name.slice(0, 100)),
          where: `facet "${name}"`,
        });
        if (resuming) this.#checkResume(name, resuming);
        if (early && !early.stillOwed()) throw unavailable();
        preparedLoaderId = loaderId;
        codeId = JSON.stringify([this.#deps.deployId, loaderId, memo.className]);
        if (this.#facetStartupMemoByName.get(name) !== memo)
          throw codedError(
            "NO_FACET",
            `facet "${name}" was deleted or reconfigured while its source resolved`,
          );
        if (worker.started) {
          if ((this.#namedWorkerStarted(name, memo)?.generation ?? 0) > worker.started.generation)
            return this.#materialize(name, firstPartyClassName, facetStartupMemo, {
              platformStart,
              resuming,
            });
          this.#namedWorkerInstalled.set(name, worker.started);
        }
        let separateWorker = false;
        mintClass = () => {
          const minted = load().getDurableObjectClass("Stateful", {
            props: { ...propsAtStart(), export: memo.className },
          });
          this.#facetGeneration(name).worker = worker.vouched && worker.moduleIdentity
            ? { moduleIdentity: worker.moduleIdentity, loaderId, separate: separateWorker }
            : undefined;
          return minted;
        };
        retireLoadedIdentity = retire;
        // workerd hands back the same facet container on every `facets.get`, even one whose startup
        // rejected; only an abort clears it. The row is written once the facet started under the new identity.
        const recordedLoaderId = this.#row<string>(`facet:${name}:loader-id`);
        const previousLoaderId = this.#loaderIdByName.get(name) ?? recordedLoaderId;
        // Two exports can share a module loader. The running container still holds just one.
        const liveClass = this.#facetGeneration(name).className;
        const changedClass = liveClass !== undefined && liveClass !== memo.className;
        const changed = previousLoaderId !== loaderId || changedClass;
        // A pinned facet that runs (a call's sockets) keeps its loaded identity until it unpins: the
        // next call after that upgrades it. A start of the container meanwhile mints the new class.
        const keptWhilePinned =
          previousLoaderId !== undefined &&
          changed &&
          this.#pinnedFacets.has(name) &&
          this.#liveFacetNames.has(name);
        if (keptWhilePinned) materializedLoaderId = previousLoaderId;
        else {
          let started = true;
          // A recorded id can outlive the ran marker, e.g. after a refused start.
          // A failed producer may have returned a fallback id. Resolve the code
          // before replacing anything, never try that producer again inside the lock.
          const existing = this.#guards.get(name);
          const replace =
            !existing &&
            !platformStart &&
            !!previousLoaderId &&
            changed &&
            this.#canGuard(name, memo, "replacement", worker.keyScope);
          if (previousLoaderId && changed && !existing) {
            console.info({
              event: "facet.loaded-identity-changed",
              namespace: "iterate-context",
              name,
              changed: [
                ...loadedIdentityChanges(previousLoaderId, loaderId),
                ...(changedClass ? ["className"] : []),
              ],
            });
          }
          if (existing || replace) {
            // A platform start holds the input lock. It cannot wait for a
            // concurrent activation to acquire that same lock.
            if (platformStart || !prepareCode || (existing && cooling(existing)))
              throw unavailable();
            const generation = this.#facetGeneration(name);
            const live = this.#liveFacetNames.has(name);
            const sibling = worker.vouched && worker.moduleIdentity
              ? this.#openedWorker(loaderId, name)
              : undefined;
            // Coalesce cold reads outside the input lock. A new publication can
            // start immediately. Each waiter binds its own handle after the swap.
            const cold = !delivery && !resuming ? existing : undefined;
            const pending = cold?.preparing;
            if (pending?.memo === memo && pending.loaderId === loaderId && pending.current?.() !== false) {
              await pending.ready;
              await existing?.opening;
              return this.#materialize(name, firstPartyClassName, memo, { platformStart, refreshed });
            }
            const ready = prepareCode(sibling);
            if (cold) cold.preparing = { memo, loaderId, current: worker.isCurrent, ready };
            try {
              separateWorker = await ready;
            } catch (error) {
              this.#deps.metrics(
                "facet.activation_ms",
                [
                  Date.now() - preparingAt, -1, 0, preparingAt, -1, -1, -1, 0, 0,
                  Number(replace), Number(!!early),
                ],
                name.slice(0, 100),
              );
              throw error;
            } finally {
              if (cold?.preparing?.ready === ready) cold.preparing = undefined;
            }
            if (early && !early.stillOwed()) throw unavailable();
            if (this.#facetStartupMemoByName.get(name) !== memo)
              throw codedError("NO_FACET", `facet "${name}" was reconfigured while preparing`);
            if (
              this.#guards.get(name) !== existing ||
              this.#facetGeneration(name) !== generation ||
              (replace &&
                (this.#liveFacetNames.has(name) !== live || (live && this.#pinnedFacets.has(name))))
            )
              return this.#materialize(name, firstPartyClassName, memo, {
                platformStart,
                resuming,
              });
            const swap: StorageGuard = existing ?? { retryAt: 0 };
            if (cooling(swap)) throw unavailable();
            // A restore after a failed swap is also a replacement. Birth and
            // quiet guards keep their own publication policy.
            const scopedSwap = !!worker.keyScope && (replace || !!existing?.reviveOnOpen);
            const current = worker.keyScope && !scopedSwap ? undefined : worker.isCurrent;
            // A quiet sweep can stop the confirming sibling while we wait for the gate.
            const isCurrent = sibling === undefined ? current : () =>
              current?.() !== false && this.#openedWorker(loaderId, name) === sibling;
            this.#guards.set(name, swap);
            swap.opening ??= this.#activate(
              name,
              swap,
              memo,
              loaderId,
              () => this.#bind(name, memo, mintClass, sharedFacet, loaderId, retire),
              preparingAt,
              birthRules
                ? () =>
                    this.#deps.stream.coreReducedState.itxExpressionRewriteRules === birthRules &&
                    isCurrent?.() !== false
                : isCurrent,
              replace ? { generation, live } : undefined,
              delivery?.stillOwed ? early : delivery,
            );
            const activated = await swap.opening;
            if (activated === "resolve-again" && !refreshed)
              return this.#materialize(name, firstPartyClassName, memo, {
                platformStart,
                resuming,
                refreshed: scopedSwap ? "scoped" : "ordinary",
              });
            if (activated !== true) throw unavailable();
            if (this.#facetStartupMemoByName.get(name) !== memo)
              throw codedError("NO_FACET", `facet "${name}" was reconfigured while activating`);
            if (this.#guards.has(name) || this.#loaderIdByName.get(name) !== loaderId)
              return this.#materialize(name, firstPartyClassName, memo, {
                platformStart,
                resuming,
              });
          } else this.#loaderIdByName.set(name, loaderId);
          if (previousLoaderId && changed && !existing && !replace) {
            const abort = () => this.#abortForRestart(name, "loaded identity changed");
            if (platformStart) abort();
            else {
              started = await this.#restart(name, "loaded identity changed", abort);
              if (this.#facetStartupMemoByName.get(name) !== memo)
                throw codedError(
                  "NO_FACET",
                  `facet "${name}" was deleted or reconfigured while it restarted`,
                );
            }
          }
          if (this.#row(`facet:${name}:loader-id`) !== loaderId)
            recordLoadedIdentity = () => {
              this.#putRow(`facet:${name}:loader-id`, loaderId);
              if (worker.started) this.#putRow(`facet:${name}:named-worker`, worker.started);
            };
          if (!platformStart && started) {
            recordLoadedIdentity?.();
            recordLoadedIdentity = undefined;
          }
          materializedLoaderId = loaderId;
        }
      }
    }
    const bound = this.#bind(
      name,
      facetStartupMemo,
      mintClass,
      sharedFacet,
      materializedLoaderId,
      retireLoadedIdentity,
    );
    if (!firstPartyClassName && !platformStart && !resuming) this.#deps.loadedFacetMaterialized();
    return { ...bound, recordLoadedIdentity };
  }

  #bind(
    name: string,
    facetStartupMemo: FacetSpec | undefined,
    mintClass: () => DurableObjectClass,
    sharedFacet: boolean,
    materializedLoaderId?: string,
    retireLoadedIdentity?: () => void,
  ): MaterializedFacet {
    // A cold facet's class is minted before `facets.get`, so a loader that refuses leaves no container
    // behind: a startup callback that throws leaves workerd's container broken until an abort.
    let startupClass = mintClass;
    if (!this.#liveFacetNames.has(name)) {
      const minted = mintClass();
      this.#facetGeneration(name).className = facetStartupMemo?.className;
      startupClass = () => minted;
    }
    let startupFailed = false;
    const facet = this.#deps.ctx.facets.get(name, () => {
      try {
        return { class: startupClass() };
      } catch (error) {
        startupFailed = true;
        throw error;
      }
    });
    this.#liveFacetNames.add(name);
    this.#materializedThisIncarnation.add(name);
    const openCapabilities = !facetStartupMemo
      ? undefined
      : async () => {
          const opener = facet as unknown as {
            open(itx: Fetcher, root?: Fetcher): Promise<void>;
          };
          await opener.open(
            this.#deps.itxEntrypoint(false, name),
            ...(sharedFacet ? [this.#deps.itxEntrypoint(true, name)] : []),
          );
        };
    const openAndCall = !facetStartupMemo
      ? undefined
      : async (
          cause: unknown,
          steps: ItxExpression,
          onBehalfOf?: OnBehalfOf,
          callerPath?: string,
        ) => {
          const opener = facet as unknown as {
            openAndCall?: (
              itx: Fetcher,
              root: Fetcher | undefined,
              cause: unknown,
              steps: ItxExpression,
              onBehalfOf?: OnBehalfOf,
              callerPath?: string,
            ) => Promise<unknown>;
          };
          if (typeof opener.openAndCall === "function") {
            return await opener.openAndCall(
              this.#deps.itxEntrypoint(false, name),
              sharedFacet ? this.#deps.itxEntrypoint(true, name) : undefined,
              cause,
              steps,
              onBehalfOf,
              callerPath,
            );
          }
          await openCapabilities!();
          return await (
            facet as unknown as {
              callWithCause(
                cause: unknown,
                steps: ItxExpression,
                onBehalfOf?: OnBehalfOf,
                callerPath?: string,
              ): Promise<unknown>;
            }
          ).callWithCause(cause, steps, onBehalfOf, callerPath);
        };
    return {
      facet,
      retireLoadedIdentity,
      startupFailed: () => startupFailed,
      generation: this.#facetGeneration(name),
      loaderId: materializedLoaderId,
      openCapabilities,
      openAndCall,
    };
  }

  async #workerOf(name: string, memo: FacetSpec): Promise<FacetWorker> {
    if (!namesAWorker(memo)) {
      const published = await keyScopeFor(memo, this.#deps.keyScopeOf);
      return {
        source: memo.source,
        cacheKey: memo.cacheKey,
        keyScope: published?.scope,
        isCurrent: published?.isCurrent,
        invoke: this.#deps.invoke,
      };
    }
    const named = await this.#deps.namedWorker(memo.source);
    const { source, cacheKey, moduleIdentity, publishedModule, generation } = namedWorkerLoad(
      named,
      memo.mainModule,
      `facet "${name}"`,
      memo.className,
    );
    const { vouched, invoke, isCurrent } = named;
    if (generation === undefined) return { source, cacheKey, vouched, invoke, isCurrent };
    const started = this.#namedWorkerStarted(name, memo);
    if (started && started.generation > generation)
      return { ...started, vouched: started.vouched ?? vouched, invoke, isCurrent };
    return {
      source,
      cacheKey,
      moduleIdentity,
      publishedModule,
      vouched,
      invoke,
      isCurrent,
      started: {
        name: memo.source,
        mainModule: memo.mainModule,
        generation,
        source,
        cacheKey,
        moduleIdentity,
        publishedModule,
        vouched: named.vouched,
      },
    };
  }

  #namedWorkerStarted(name: string, memo: FacetSpec): NamedWorkerStarted | undefined {
    const matches = (started: NamedWorkerStarted | undefined) =>
      started && jsonEqual(started.name, memo.source) && started.mainModule === memo.mainModule
        ? started
        : undefined;
    return (
      matches(this.#namedWorkerInstalled.get(name)) ??
      matches(this.#row<NamedWorkerStarted>(`facet:${name}:named-worker`))
    );
  }

  async #call(
    {
      facet,
      startupFailed,
      generation,
      loaderId,
      openCapabilities,
      openAndCall,
    }: MaterializedFacet,
    name: string,
    itxExpressionSteps: ItxExpression,
    { watchdogMs, onTimeout }: FacetCallWatchdog,
  ): Promise<unknown> {
    const wrapped =
      itxExpressionSteps.length === 1 && Array.isArray(itxExpressionSteps[0])
        ? itxExpressionSteps[0]
        : undefined;
    const callWithCauseArgs =
      wrapped?.[0] === "callWithCause"
        ? (wrapped as ["callWithCause", unknown, ItxExpression, OnBehalfOf?, string?])
        : undefined;
    const calledSteps: ItxExpression = callWithCauseArgs
      ? callWithCauseArgs[2]
      : itxExpressionSteps;
    const invokeOnce = async (): Promise<unknown> => {
      const rpcSessionsSteppedPast: unknown[] = [];
      const rawCall = (async () => {
        if (openCapabilities && !generation.opened) {
          if (openAndCall && callWithCauseArgs) {
            const [, cause, innerSteps, onBehalfOf, callerPath] = callWithCauseArgs;
            const value = await openAndCall(cause, innerSteps, onBehalfOf, callerPath);
            generation.opened = true;
            return { value };
          }
          await openCapabilities();
          generation.opened = true;
        }
        return await walkSteps(
          { value: facet, receiver: undefined },
          itxExpressionSteps,
          rpcSessionsSteppedPast,
        );
      })().then((walked) => awaitAnswerReleasedIfRejected(walked.value));
      const call = openCapabilities
        ? rawCall.catch(
            warnOnLoadedCallError({
              steps: calledSteps,
              callerPath: this.#deps.caller().path || this.#deps.path,
              where: `facet "${name}"`,
              loaderId,
            }),
          )
        : rawCall;
      try {
        return await withTimeout(
          call,
          watchdogMs,
          () =>
            name === "secret" ? 'facet "secret"' : `facet "${name}" ${print(itxExpressionSteps)}`,
        );
      } catch (error) {
        if (errorCode(error) === "TIMEOUT") {
          if (onTimeout === "leave")
            void call.then(
              (answer) => (answer as Partial<Disposable> | undefined)?.[Symbol.dispose]?.(),
              () => {},
            );
          else if (this.#facetGeneration(name) === generation)
            await this.#restart(name, "call timed out", () =>
              this.#abortForRestart(name, "call timed out", generation),
            );
        } else if (startupFailed())
          this.#abortFacetIfRunning(name, "startup failed", undefined, generation);
        const { endedBy } = generation;
        if (endedBy && isRejectionByEndOfRun(endedBy.code, error))
          throw codedError(endedBy.code, endedBy.message);
        throw error;
      } finally {
        releaseRpcSessions(rpcSessionsSteppedPast);
      }
    };
    const result = await invokeOnce();
    // A Workers-RPC result's disposer references the facet until disposed or GC'd, and GC is too
    // late: this actor could not be evicted. So the data is copied out and the result released.
    if (typeof result === "object" && result && Symbol.dispose in result) {
      let copy: unknown;
      try {
        copy = structuredClone(result);
      } catch {
        return result;
      }
      (result as Disposable)[Symbol.dispose]();
      return copy;
    }
    return result;
  }

  #facetStartupMemoFor(name: string, spec: FacetSpec | undefined): FacetSpec {
    let facetStartupMemo =
      this.#facetStartupMemoByName.get(name) ??
      (this.#deps.ctx.storage.kv.get(`facet:${name}`) as FacetSpec | undefined);
    if (spec) {
      assertFacetSourceWithinCeiling(spec, `facet "${name}"`);
      const storedSpec = facetSpecOf(spec);
      if (!facetStartupMemo || JSON.stringify(facetStartupMemo) !== JSON.stringify(storedSpec)) {
        this.#deps.ctx.storage.kv.put(`facet:${name}`, storedSpec);
        facetStartupMemo = storedSpec;
        this.#sayHosted(name);
      }
    }
    if (!facetStartupMemo) {
      const row = Object.values(this.#deps.stream.coreReducedState.subscriptions).find(
        (candidate) => candidate.hostedFacet?.name === name,
      );
      if (row?.hostedFacet) {
        const [configuredEvent] = this.#deps.stream.read(row.configuredAtOffset - 1, 1).events;
        const configuredTarget = (configuredEvent?.payload as SubscriptionConfiguredPayload | undefined)
          ?.target;
        const recoveredSpec = configuredTarget
          ? facetSpecFromHostingTarget(
              this.#deps.resolveItxExpression(normalizedItxExpression(configuredTarget)).at(-1)!,
            )
          : undefined;
        if (recoveredSpec) {
          const recovered = facetSpecOf(recoveredSpec as FacetSpec);
          this.#deps.ctx.storage.kv.put(`facet:${name}`, recovered);
          facetStartupMemo = recovered;
        }
      }
    }
    if (!facetStartupMemo)
      throw codedError("NO_FACET", `no facet "${name}" — load a class into it first`);
    this.#facetStartupMemoByName.set(name, facetStartupMemo);
    return facetStartupMemo;
  }

  #afterEarlierRecoveries<T>(name: string, recover: () => Promise<T>): Promise<T> {
    const recovery = (this.#facetRecoveryByName.get(name) ?? Promise.resolve()).then(recover);
    const settled = recovery.then(
      () => {},
      () => {},
    );
    this.#facetRecoveryByName.set(name, settled);
    void settled.then(() => {
      if (this.#facetRecoveryByName.get(name) === settled) this.#facetRecoveryByName.delete(name);
    });
    return recovery;
  }

  #abortFacetIfRunning(
    name: string,
    reason: string,
    endedBy?: FacetGeneration["endedBy"],
    expectedGeneration?: FacetGeneration,
  ): void {
    const generation = this.#facetGeneration(name);
    if (expectedGeneration && expectedGeneration !== generation) return;
    this.#guards.delete(name);
    this.#liveFacetNames.delete(name);
    this.#pinnedFacets.delete(name);
    try {
      this.#deps.ctx.facets.abort(name, reason);
    } catch {
      return;
    }
    generation.endedBy = endedBy;
    this.#facetGenerationByName.set(name, {});
  }
  #abortForRestart(name: string, reason: string, expectedGeneration?: FacetGeneration): void {
    this.#abortFacetIfRunning(
      name,
      reason,
      {
        code: "FACET_RESTARTED",
        message: `facet "${name}" was restarted (${reason}) — its next call runs on the new instance`,
      },
      expectedGeneration,
    );
  }
  #facetGeneration(name: string): FacetGeneration {
    let generation = this.#facetGenerationByName.get(name);
    if (!generation) this.#facetGenerationByName.set(name, (generation = {}));
    return generation;
  }

  #deleteFacet(name: string, className: string | undefined): void {
    if (name === CoreContract.slug)
      throw new Error(`"${name}" is the core reduce — always on, never a facet`);
    console.info({
      event: "facet.deleted",
      name,
      ...(className && { message: `${className}.jsrpc` }),
    });
    this.#deps.ctx.facets.delete(name);
    this.#facetGeneration(name).endedBy = {
      code: "NO_FACET",
      message: `facet "${name}" was deleted while this call was in flight`,
    };
    this.#facetGenerationByName.set(name, {});
    this.#claimFacetAlarm(name, null);
    this.#facetRevived(name);
    this.#deps.ctx.storage.kv.delete(`facet:${name}`);
    this.#deleteRow(`facet:${name}:loader-id`);
    this.#deleteRow(`facet:${name}:named-worker`);
    this.#deps.ctx.storage.kv.delete(`facet:${name}:modules`);
    this.#deps.ctx.storage.kv.delete(`facet:${name}:restarts`);
    this.#deps.ctx.storage.kv.delete(`facet-ran:${name}`);
    this.#facetStartupMemoByName.delete(name);
    this.#loaderIdByName.delete(name);
    this.#ranThisIncarnation.delete(name);
    this.#guards.delete(name);
    this.#liveFacetNames.delete(name);
    this.#pinnedFacets.delete(name);
  }
}

type SubscriptionConfiguredPayload = { name: string; target: ItxExpression | null };
