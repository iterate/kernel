// ONE PRODUCTION UNDER WAY FOR A KEY IN AN ISOLATE, shared by every caller that asks meanwhile. The
// callers are other Durable Objects of the isolate: a context that starts cold asks for its
// facets' code, and a burst of such starts asked the same producer once each, each holding its own
// copy of a tree, until the isolate passed its memory limit (3 and 4 Dec 2026).
//
// What is made is kept for a short while after it is made (`keepMs`): KV answers "not there" from
// its cache for up to a minute after the first write, so the callers of that minute would each
// produce again.
//
// A caller here waits on a promise of another request, of another Durable Object. The runtime
// wakes each waiter in its own request (shared-productions-workerd.test.ts proves it on this
// compatibility date, with I/O after the wait). But the producing request may end before its
// promise settles: the runtime then rejects the wait ("created by a request that has since ended,
// so it can never settle"), or the promise stays as it is. So a caller that another's production
// failed, whatever the failure, goes on as if none had been under way: the first such caller
// produces in its place and the rest share that. It does so once: a second failure is its own.
// And it waits no longer than `waitMs` from a production's start.
//
// A caller that produces in another's place is told so (`tookOver`), and its caller logs it: a
// production that never settles is then a count, and not `waitMs` of silence.
export type TookOver = { why: "late" | "failed"; waitedMs: number; error?: string };

// A facet's code. A production is the producer's call (under a second) and a resolve (under two):
// a caller that has waited half a minute waits on a request that ended. KEPT 15 MINUTES, not the
// minute that KV needs: a start whose code is not kept reads its resolved memo from KV and checks
// and parses all of it, some 40 ms of the context's CPU, under the hold of its birth (6 Dec 2026:
// 97% of 2,169 starts in 20 minutes on iterate.com, with 90 s). The key is the code's content, so a
// kept production is never stale; the size, in characters of code, bounds the isolate's memory.
export const CODE_PRODUCTIONS = {
  waitMs: 30_000,
  keepMs: 15 * 60_000,
  keepSize: 8 * 1024 * 1024,
};

export class SharedProductions<Value> {
  readonly #underWay = new Map<string, { made: Promise<Value>; startedAt: number }>();
  // in the order of their making: the first is the oldest
  readonly #kept = new Map<string, { value: Value; size: number; until: number }>();
  readonly #options: { waitMs: number; keepMs: number; keepSize: number };

  constructor(options: { waitMs: number; keepMs: number; keepSize: number }) {
    this.#options = options;
  }

  // `size`: what the value weighs against `keepSize`, or undefined for one that is not kept.
  async get(
    key: string,
    produce: () => Promise<{ value: Value; size: () => Promise<number | undefined> }>,
  ): Promise<{ value: Value; shared: boolean; tookOver?: TookOver }> {
    let failed: { error: unknown } | undefined;
    let wasLate = false;
    const asked = Date.now();
    for (;;) {
      const kept = this.#kept.get(key);
      if (kept && Date.now() < kept.until) return { value: kept.value, shared: true };
      if (kept) this.#kept.delete(key);
      const underWay = this.#underWay.get(key);
      const waitMs = underWay ? underWay.startedAt + this.#options.waitMs - Date.now() : 0;
      if (underWay && waitMs <= 0) wasLate = true;
      if (!underWay || waitMs <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(() => resolve(LATE), waitMs);
      });
      try {
        const value = await Promise.race([underWay.made, late]).finally(() => clearTimeout(timer));
        if (value !== LATE) return { value, shared: true };
      } catch (error) {
        if (failed) throw error;
        failed = { error };
        if (this.#underWay.get(key) === underWay) this.#underWay.delete(key);
      }
    }
    const produced = produce();
    const made = produced.then(({ value }) => value);
    // a waiter has its own handler; this one keeps a rejection with no waiter from being unhandled
    made.catch(() => undefined);
    const entry = { made, startedAt: Date.now() };
    this.#underWay.set(key, entry);
    try {
      const { value, size } = await produced;
      const weighs = await size();
      if (weighs !== undefined) this.#keep(key, value, weighs);
      const waitedMs = Date.now() - asked;
      // the first failure is the one that names the fault: a production that was late after it is the second
      const tookOver: TookOver | undefined = failed
        ? { why: "failed", waitedMs, error: messageOf(failed.error) }
        : wasLate
          ? { why: "late", waitedMs }
          : undefined;
      return { value, shared: false, ...(tookOver ? { tookOver } : {}) };
    } finally {
      if (this.#underWay.get(key) === entry) this.#underWay.delete(key);
    }
  }

  #keep(key: string, value: Value, size: number): void {
    const now = Date.now();
    this.#kept.delete(key);
    // one that is over the bound alone is not kept, and nothing goes for it
    if (size > this.#options.keepSize) return;
    let total = size;
    for (const [other, kept] of this.#kept)
      if (now >= kept.until) this.#kept.delete(other);
      else total += kept.size;
    for (const [other, kept] of this.#kept) {
      if (total <= this.#options.keepSize) break;
      this.#kept.delete(other);
      total -= kept.size;
    }
    this.#kept.set(key, { value, size, until: now + this.#options.keepMs });
  }
}

const LATE = Symbol("late");

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
