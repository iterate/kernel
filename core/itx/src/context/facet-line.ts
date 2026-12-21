// A facet calls a sibling facet of its own room through a line that the sibling lends, and the room
// relays nothing. What a room sends waits in its output gate until all that it wrote before is
// confirmed (~45 ms a write, and SQL has no unconfirmed write), so a relayed call waits on each
// event the room commits meanwhile: 50 frames of a call's audio a second would. The room lends a
// line for as long as it leases its rules, so a rule that takes the facet away holds for a line
// when it holds for a snapshot; the next call after half of that asks the room for a new line, and
// a room that lent none is asked again a lease later.
import { InvokeHandle, itxExpressionStepName, type ItxExpression } from "iterate/expression";
import type { StreamProcessorDurableObject } from "iterate/stream/target";
import { unavailable } from "../unavailable.ts";

export const FACET_LINE_KEY = "$itxFacetLine";

export const PROCESSOR_READS: ReadonlySet<string> = new Set([
  "snapshot",
  "liveSnapshot",
  "liveChangesSince",
] satisfies (keyof StreamProcessorDurableObject)[]);

/** What a line carries: a call of a method. A fetch, and a read of a processor's state (which
 *  first waits for the deliveries queued for it), go through the room. */
const ridesALine = (steps: ItxExpression): boolean => {
  const first = itxExpressionStepName(steps[0]) ?? "";
  return Array.isArray(steps[0]) && first !== "fetch" && !PROCESSOR_READS.has(first);
};

type FacetLine = { call(cause: unknown, steps: ItxExpression): Promise<unknown> };

export type FacetLineLease = { line: FacetLine; ttlMs: number };

/** The lease that a room's answer to `facets.get(name)` carries, and the release of its hold. */
export function facetLineOf(
  answer: unknown,
): { lease: FacetLineLease; release: () => void } | undefined {
  const lease = (answer as Record<string, FacetLineLease | undefined> | null | undefined)?.[
    FACET_LINE_KEY
  ];
  if (!lease) return undefined;
  return { lease, release: () => (answer as Partial<Disposable>)[Symbol.dispose]?.() };
}

type Lent = NonNullable<ReturnType<typeof facetLineOf>>;
type Held = Lent & { expiry: ReturnType<typeof setTimeout> };

// A line holds its room's answer, and so the room, resident: it is let go when its lease ends.
class HeldLine {
  #lent: Held | undefined;
  #ttlMs = 0;
  #askAt = 0;
  #asking = false;
  #disposed = false;
  readonly #renew: () => Promise<Lent | undefined>;

  constructor(lent: Lent, renew: () => Promise<Lent | undefined>) {
    this.#renew = renew;
    this.#hold(lent);
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  #hold(lent: Lent): void {
    if (this.#disposed) {
      lent.release();
      return;
    }
    this.drop();
    this.#ttlMs = lent.lease.ttlMs;
    this.#askAt = Date.now() + this.#ttlMs / 2;
    const held: Held = { ...lent, expiry: setTimeout(() => this.drop(held), this.#ttlMs) };
    this.#lent = held;
  }

  current(): Held | undefined {
    if (!this.#asking && Date.now() >= this.#askAt) {
      this.#asking = true;
      this.#askAt = Date.now() + this.#ttlMs;
      void this.#renew()
        .then((renewed) => renewed && this.#hold(renewed))
        .catch(() => {})
        .finally(() => (this.#asking = false));
    }
    return this.#lent;
  }

  drop(expected = this.#lent): void {
    if (!expected || this.#lent !== expected) return;
    this.#lent = undefined;
    clearTimeout(expected.expiry);
    expected.release();
  }

  dispose(): void {
    this.#disposed = true;
    this.drop();
  }
}

class LinedFacetHandle extends InvokeHandle {
  readonly #held: HeldLine;
  constructor(dispatch: (steps: ItxExpression) => unknown, held: HeldLine) {
    super(dispatch);
    this.#held = held;
  }
  [Symbol.dispose](): void {
    this.#held.dispose();
  }
}

/** The handle of `facets.get(name)` whose answer lent a line: a call of a method goes on the line
 *  while it holds, and any other step, or a call once the line failed, through the room. */
export function linedFacetHandle(
  lent: Lent,
  {
    viaRoom,
    viaLine,
    renew,
  }: {
    viaRoom: (steps: ItxExpression) => unknown;
    viaLine: (line: FacetLine, steps: ItxExpression) => Promise<unknown>;
    renew: () => Promise<Lent | undefined>;
  },
): InvokeHandle & Disposable {
  const held = new HeldLine(lent, renew);
  return new LinedFacetHandle((steps) => {
    if (held.disposed) return Promise.reject(new Error("Facet handle is disposed"));
    const active = typeof steps !== "string" && ridesALine(steps) ? held.current() : undefined;
    if (!active) return viaRoom(steps);
    return viaLine(active.lease.line, steps).catch((error: unknown) => {
      held.drop(active);
      throw unavailable(error);
    });
  }, held);
}
