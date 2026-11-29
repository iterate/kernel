// Cloudflare sometimes holds an alarm 19–58 s; any `setAlarm()` releases it (github.com/iterate/
// do-alarm-held-repro). Remove the overdue watch when fixed (scripts/ci/prd-fault-alarm.ts).
const ALARM_OVERDUE_AFTER_MS = 5_000;
export const ALARM_MAX_REARMS = 3;
// setTimeout overflows signed 32-bit int past 2^31 - 1 ms (~24.85 days) and fires immediately.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const ALARM_RETRY_MAX_MS = 5 * 60_000;

type OverdueAlarm = {
  armedAt: number;
  overdueMs: number;
  action: "rearm" | "give-up";
  rearms: number;
};

type AlarmCoordinatorDeps = {
  setAlarm: (at: number) => Promise<void>;
  deleteAlarm: () => Promise<void>;
  deadlines: () => (number | null)[];
  held: () => boolean;
  onOverdue: (overdue: OverdueAlarm) => void;
};

export class AlarmCoordinator {
  // What the sources want; after a re-arm, storage holds the re-arm's `now` instead.
  #armedAt: number | null = null;
  // A time written in the past is due when written (the runtime clamps it to now).
  #writtenAt: number | null = null;
  #rearms = 0;
  #passInProgress = false;
  #lastPassStartedAt: number | null = null;
  // An overdue alarm after a thrown pass is the runtime's retry; re-arming would defeat its backoff.
  #passThrew = false;
  #passFailures = 0;
  #retryNotBefore: number | null = null;
  #overdueTimer: ReturnType<typeof setTimeout> | undefined;
  #overdueTimerCheckAt: number | null = null;
  readonly #deps: AlarmCoordinatorDeps;

  constructor(deps: AlarmCoordinatorDeps) {
    this.#deps = deps;
  }

  snapshot(): {
    armedAt: number | null;
    passInProgress: boolean;
    lastPassStartedAt: number | null;
  } {
    return {
      armedAt: this.#armedAt,
      passInProgress: this.#passInProgress,
      lastPassStartedAt: this.#lastPassStartedAt,
    };
  }

  // Once, before the first commit can reconcile.
  restore(at: number | null) {
    this.#armedAt = at;
  }

  // Nothing is written while the work runs. If the pass throws, arm a fallback alarm directly:
  // workerd retries a throwing alarm() only a limited number of times and then drops it. Only let
  // the error reach workerd's retry if arming the fallback itself fails.
  async pass(
    work: () => Promise<void>,
  ): Promise<{ ok: true } | { ok: false; error: unknown; retryAt: number; failures: number }> {
    this.#passInProgress = true;
    this.#lastPassStartedAt = Date.now();
    this.#passThrew = false;
    this.#stopOverdueTimer();
    let failed: unknown;
    let hasError = false;
    try {
      await work();
    } catch (error) {
      failed = error;
      hasError = true;
    } finally {
      this.#passInProgress = false;
      this.#armedAt = null;
    }
    if (!hasError) {
      this.#passFailures = 0;
      this.#retryNotBefore = null;
      this.reconcile();
      return { ok: true };
    }
    const failures = (this.#passFailures += 1);
    const delay = Math.min(ALARM_RETRY_MAX_MS, 15_000 * 2 ** (failures - 1));
    const now = Date.now();
    const retryAt = now + delay;
    try {
      await this.#deps.setAlarm(retryAt);
    } catch {
      this.#passThrew = true;
      throw failed;
    }
    this.#armedAt = retryAt;
    this.#writtenAt = now;
    this.#retryNotBefore = retryAt;
    this.#rearms = 0;
    this.watch();
    return { ok: false, error: failed, retryAt, failures };
  }

  reconcile() {
    if (this.#passInProgress) return;
    const wanted = this.#wanted();
    if (wanted === this.#armedAt) return this.watch();
    this.#armedAt = wanted;
    this.#writtenAt = Date.now();
    this.#rearms = 0;
    // The output gate makes a failed storage write fail the invocation.
    void (wanted === null ? this.#deps.deleteAlarm() : this.#deps.setAlarm(wanted));
    this.watch();
  }

  rearmIfOverdue(now: number): void {
    const armedAt = this.#armedAt;
    if (armedAt === null || now - armedAt < ALARM_OVERDUE_AFTER_MS) return;
    if (this.#wanted() !== armedAt) return this.reconcile();
    this.#rearm(armedAt, now);
    this.watch();
  }

  // A pending timer holds off eviction, so none runs while the actor is idle.
  watch(): void {
    const checkAt = this.#overdueCheckAt();
    if (checkAt === null || !this.#deps.held()) return this.#stopOverdueTimer();
    if (this.#overdueTimer !== undefined && this.#overdueTimerCheckAt === checkAt) return;
    this.#stopOverdueTimer();
    this.#overdueTimerCheckAt = checkAt;
    this.#overdueTimer = setTimeout(
      () => {
        this.#overdueTimer = undefined;
        this.#rearmIfStillOverdue(Date.now());
      },
      Math.min(MAX_TIMEOUT_MS, Math.max(0, checkAt - Date.now())),
    );
  }

  #rearmIfStillOverdue(now: number): void {
    const checkAt = this.#overdueCheckAt();
    if (checkAt === null) return;
    if (now < checkAt) return this.watch();
    if (this.#wanted() !== this.#armedAt) return this.reconcile();
    const armedAt = this.#armedAt!;
    if (this.#rearms >= ALARM_MAX_REARMS) {
      this.#rearms += 1; // past the cap: no further check (`#overdueCheckAt`)
      this.#deps.onOverdue({
        armedAt,
        overdueMs: now - armedAt,
        action: "give-up",
        rearms: ALARM_MAX_REARMS,
      });
      return;
    }
    this.#rearm(armedAt, now);
    this.watch();
  }

  #rearm(armedAt: number, now: number): void {
    this.#rearms += 1;
    this.#writtenAt = now;
    // `now`, not the stored time: workerd's ActorSqlite ignores a write of the stored time.
    void this.#deps.setAlarm(now);
    this.#deps.onOverdue({
      armedAt,
      overdueMs: now - armedAt,
      action: "rearm",
      rearms: this.#rearms,
    });
  }

  #wanted(): number | null {
    let wanted: number | null = null;
    for (const at of this.#deps.deadlines())
      if (at !== null && (wanted === null || at < wanted)) wanted = at;
    if (wanted !== null && this.#retryNotBefore !== null && wanted < this.#retryNotBefore)
      return this.#retryNotBefore;
    return wanted;
  }

  #overdueCheckAt(): number | null {
    if (
      this.#armedAt === null ||
      this.#passInProgress ||
      this.#passThrew ||
      this.#rearms > ALARM_MAX_REARMS
    )
      return null;
    return Math.max(this.#armedAt, this.#writtenAt ?? 0) + ALARM_OVERDUE_AFTER_MS;
  }

  #stopOverdueTimer() {
    if (this.#overdueTimer === undefined) return;
    clearTimeout(this.#overdueTimer);
    this.#overdueTimer = undefined;
  }
}
