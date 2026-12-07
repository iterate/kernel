export type TookOver = { why: "late" | "failed"; waitedMs: number; error?: string };

export const CODE_PRODUCTIONS = {
  waitMs: 30_000,
  keepMs: 15 * 60_000,
  keepSize: 8 * 1024 * 1024,
};

export class SharedProductions<Value> {
  readonly #underWay = new Map<string, { made: Promise<Value>; startedAt: number }>();
  readonly #kept = new Map<string, { value: Value; size: number; until: number }>();
  readonly #options: { waitMs: number; keepMs: number; keepSize: number };

  constructor(options: { waitMs: number; keepMs: number; keepSize: number }) {
    this.#options = options;
  }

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
    made.catch(() => undefined);
    const entry = { made, startedAt: Date.now() };
    this.#underWay.set(key, entry);
    try {
      const { value, size } = await produced;
      const weighs = await size();
      if (weighs !== undefined) this.#keep(key, value, weighs);
      const waitedMs = Date.now() - asked;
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
