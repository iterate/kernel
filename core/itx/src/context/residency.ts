import { UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS, type FacetHost } from "./facet-host.ts";
import type { RpcStubDirectory } from "./rpc-stubs.ts";

// One object per mind serves the rule table for all callers. Quiet gaps of
// 10–50s between bursts otherwise repeatedly pay for a cold root. A pending
// timer inhibits idle hibernation. It makes no request and grants no lease.
const ROOT_SNAPSHOT_IDLE_MS = 60_000;

function decideQuietDeadline(input: {
  armedFor: number | null;
  now: number;
  lastCallEndedAt: number | null;
  workInFlight: number;
  windowMs: number;
}): { action: "none" } | { action: "rearm"; at: number } | { action: "due"; idleSince: number } {
  const { armedFor, now, lastCallEndedAt, workInFlight, windowMs } = input;
  if (armedFor === null || now < armedFor) return { action: "none" };
  if (workInFlight > 0) return { action: "rearm", at: now + windowMs };
  const idleSince = lastCallEndedAt ?? armedFor - windowMs;
  if (now - idleSince < windowMs) return { action: "rearm", at: idleSince + windowMs };
  return { action: "due", idleSince };
}

type ResidencyDeps = {
  name: string;
  facetHost: Pick<
    FacetHost,
    "snapshot" | "resetUnclaimedLoadedFacets" | "startFacetsTheLastIncarnationRan" | "hasPinnedFacet"
  >;
  rpcStubs: Pick<RpcStubDirectory, "hasBorrowedRpcStubs" | "returnBorrowedRpcStubs">;
  scriptRunsInFlight: () => number;
  reconcileAlarm: () => void;
  inboundCallsHeldChanged: () => void;
};

export class Residency {
  readonly #deps: ResidencyDeps;

  constructor(deps: ResidencyDeps) {
    this.#deps = deps;
  }

  #inboundCallsInFlight = 0;
  #lastOutsideActivityEndedAt: number | null = null;

  inboundCallStarted(): void {
    this.#inboundCallsInFlight += 1;
    if (this.#inboundCallsInFlight === 1) this.#deps.inboundCallsHeldChanged();
  }

  inboundCallEnded(fromLoadedCode: boolean): void {
    this.#inboundCallsInFlight -= 1;
    if (!fromLoadedCode) this.#lastOutsideActivityEndedAt = Date.now();
    if (this.#inboundCallsInFlight === 0) this.#deps.inboundCallsHeldChanged();
  }

  holdsResident(): boolean {
    return this.#inboundCallsInFlight > 0;
  }

  inboundCallInOneTurn(): void {
    this.#lastOutsideActivityEndedAt = Date.now();
  }

  #lastRootRead: number | undefined;

  snapshotRead(): void {
    this.inboundCallInOneTurn();
    if (this.#deps.name !== "/") return;
    // One timer even on a busy root. Stop after a quiet minute without
    // scheduling an alarm or affecting the object's work/quiet decisions.
    if (this.#lastRootRead === undefined)
      setTimeout(() => this.#releaseIdleRoot(), ROOT_SNAPSHOT_IDLE_MS);
    this.#lastRootRead = Date.now();
  }

  #releaseIdleRoot(): void {
    const left = this.#lastRootRead! + ROOT_SNAPSHOT_IDLE_MS - Date.now();
    if (left > 0) setTimeout(() => this.#releaseIdleRoot(), left);
    else this.#lastRootRead = undefined;
  }

  outsideActivityEnded(): void {
    this.#lastOutsideActivityEndedAt = Date.now();
  }

  // Borrowed stubs keep the DO resident (workerd#6800); release after 30 s idle.
  #pinReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  #pinCallsInFlight = 0;

  pinCallStarted(): void {
    this.#pinCallsInFlight += 1;
    clearTimeout(this.#pinReleaseTimer);
    this.#pinReleaseTimer = undefined;
  }

  pinCallEnded(): void {
    this.#pinCallsInFlight -= 1;
    if (this.#pinCallsInFlight > 0) return;
    if (!this.#deps.rpcStubs.hasBorrowedRpcStubs()) return;
    this.#pinReleaseTimer = setTimeout(() => {
      this.#pinReleaseTimer = undefined;
      this.#releasePins();
    }, 30_000);
  }

  #releasePins(): void {
    this.#deps.rpcStubs.returnBorrowedRpcStubs();
  }

  #unclaimedFacetSweepArmedFor: number | null = null;

  deadlines(): { unclaimedFacetSweep: number | null } {
    return { unclaimedFacetSweep: this.#unclaimedFacetSweepArmedFor };
  }

  armUnclaimedFacetSweep(): void {
    if (this.#unclaimedFacetSweepArmedFor !== null) return;
    this.#unclaimedFacetSweepArmedFor = Date.now() + UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS;
    this.#deps.reconcileAlarm();
  }

  #workInFlight(): number {
    return (
      this.#inboundCallsInFlight +
      this.#deps.facetHost.snapshot().facetWorkInFlight +
      this.#deps.scriptRunsInFlight() +
      this.#pinCallsInFlight
    );
  }

  busy(): boolean {
    return (
      this.#workInFlight() > 0 ||
      this.#pinReleaseTimer !== undefined ||
      this.#deps.facetHost.hasPinnedFacet()
    );
  }

  async alarmPassStarted(now: number): Promise<void> {
    const decision = decideQuietDeadline({
      armedFor: this.#unclaimedFacetSweepArmedFor,
      now,
      workInFlight: this.#workInFlight(),
      lastCallEndedAt: this.#lastOutsideActivityEndedAt,
      windowMs: UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS,
    });
    if (decision.action === "none") return;
    if (decision.action === "rearm") {
      this.#unclaimedFacetSweepArmedFor = decision.at;
      return;
    }
    this.#unclaimedFacetSweepArmedFor = null;
    const facets = await this.#deps.facetHost.resetUnclaimedLoadedFacets();
    if (facets.length > 0)
      console.log({
        event: "context.facets-reset-when-quiet",
        namespace: "iterate-context",
        name: this.#deps.name,
        facets,
      });
  }

  #facetsResetAtBirth: string[] = [];
  #facetStartMsAtBirth = new Map<string, number>();

  async resetUnclaimedFacetsAtBirth(): Promise<void> {
    const { reset, startMs } = await this.#deps.facetHost.startFacetsTheLastIncarnationRan();
    this.#facetsResetAtBirth = reset;
    this.#facetStartMsAtBirth = startMs;
    if (this.#facetsResetAtBirth.length > 0)
      console.log({
        event: "context.facets-reset-at-birth",
        namespace: "iterate-context",
        name: this.#deps.name,
        facets: this.#facetsResetAtBirth,
      });
  }

  wakeRecordDetail(): { facetsReset?: string[] } {
    return this.#facetsResetAtBirth.length > 0 ? { facetsReset: this.#facetsResetAtBirth } : {};
  }

  wakeLogDetail(): {
    facetsStarted?: string[];
    slowestFacet?: string;
    slowestFacetMs?: number;
    facetMs?: Record<string, number>;
  } {
    const starts = [...this.#facetStartMsAtBirth].sort(([, a], [, b]) => b - a);
    if (starts.length === 0) return {};
    const [slowestFacet, slowestFacetMs] = starts[0]!;
    return {
      facetsStarted: starts.map(([name]) => name),
      slowestFacet,
      slowestFacetMs,
      facetMs: Object.fromEntries(starts),
    };
  }
}
