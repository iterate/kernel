import type { StreamEvent, StreamEventInput } from "../stream/processor.ts";

export type DirectAppend = ((
  cause: unknown,
  events: StreamEventInput[],
) => Promise<StreamEvent[]>) &
  Partial<Disposable> & { dup?(): DirectAppend };

export const DIRECT_APPEND_IDLE_MS = 1_000;

export class DirectAppendHolder {
  #held?: { append: DirectAppend; inFlight: number };
  #usedAt = 0;
  #idleCheck?: ReturnType<typeof setTimeout>;

  hold(append: DirectAppend): void {
    const replaced = this.#held;
    this.#held = { append: typeof append.dup === "function" ? append.dup() : append, inFlight: 0 };
    if (replaced?.inFlight === 0) letGo(replaced.append);
    this.#usedAt = Date.now();
    this.#checkWhenIdle();
  }

  get held(): boolean {
    return this.#held !== undefined;
  }

  async append(cause: unknown, events: StreamEventInput[]): Promise<StreamEvent[] | undefined> {
    const held = this.#held;
    if (!held) return undefined;
    held.inFlight += 1;
    try {
      return await held.append(cause, events);
    } finally {
      held.inFlight -= 1;
      if (held !== this.#held && held.inFlight === 0) letGo(held.append);
      this.#usedAt = Date.now();
      this.#checkWhenIdle();
    }
  }

  #checkWhenIdle(): void {
    if (this.#idleCheck !== undefined) return;
    this.#idleCheck = setTimeout(
      () => {
        this.#idleCheck = undefined;
        const held = this.#held;
        if (!held || held.inFlight > 0) return;
        if (Date.now() - this.#usedAt < DIRECT_APPEND_IDLE_MS) return this.#checkWhenIdle();
        letGo(held.append);
        this.#held = undefined;
      },
      Math.max(0, this.#usedAt + DIRECT_APPEND_IDLE_MS - Date.now()),
    );
  }
}

const letGo = (append: DirectAppend): void => append[Symbol.dispose]?.();
