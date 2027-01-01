import { UNCLAIMED_FACET_SWEEP_AFTER_QUIET_MS, type FacetHost } from "./facet-host.ts";
import type { RpcStubDirectory } from "./rpc-stubs.ts";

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
  rpcStubs: Pick<
    RpcStubDirectory,
    "hasBorrowedRpcStubs" | "onlySubscriptionStubsBorrowed" | "returnBorrowedRpcStubs"
  >;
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

  // Reads count toward the quiet window for an existing facet sweep, but
  // shouldn't keep a root with no pending work awake between requests.
  snapshotRead(): void {
    this.inboundCallInOneTurn();
  }

  outsideActivityEnded(): void {
    this.#lastOutsideActivityEndedAt = Date.now();
  }

  // Borrowed stubs keep the DO resident (workerd#6800). Only using a stub renews
  // the grace period. Other calls may hold a response open across expiry,
  // but a stream of unrelated requests must not keep a loan alive forever.
  #pinReleaseTimer: ReturnType<typeof setTimeout> | undefined;
  #pinReleaseDue = false;
  #pinCallsInFlight = 0;

  pinCallStarted(using?: "rpc-stub"): void {
    this.#pinCallsInFlight += 1;
    if (using === "rpc-stub") this.#cancelPinRelease();
  }

  #cancelPinRelease(): void {
    clearTimeout(this.#pinReleaseTimer);
    this.#pinReleaseTimer = undefined;
    this.#pinReleaseDue = false;
  }

  pinCallEnded(): void {
    this.#pinCallsInFlight -= 1;
    this.checkBorrowedRpcStubs();
  }

  // Also called for a late page reply after its caller has already left.
  checkBorrowedRpcStubs(): void {
    if (!this.#deps.rpcStubs.hasBorrowedRpcStubs()) {
      this.#cancelPinRelease();
      return;
    }
    if (this.#pinCallsInFlight > 0) return;
    if (this.#pinReleaseDue) {
      this.#pinReleaseDue = false;
      this.#deps.rpcStubs.returnBorrowedRpcStubs();
      return;
    }
    if (this.#pinReleaseTimer !== undefined) return;
    // Keep a burst of deliveries together. Between bursts the subscription
    // can page the same client over its hibernating socket. A direct loan,
    // even alongside subscriptions, keeps the usual grace for follow-up calls.
    const graceMs = this.#deps.rpcStubs.onlySubscriptionStubsBorrowed() ? 1_000 : 30_000;
    this.#pinReleaseTimer = setTimeout(() => {
      this.#pinReleaseTimer = undefined;
      this.#pinReleaseDue = true;
      this.checkBorrowedRpcStubs();
    }, graceMs);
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
