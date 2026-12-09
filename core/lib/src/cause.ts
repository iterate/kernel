// @ts-ignore -- without Node's types the import has none; it is typed right below
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import { ITERATE_CAUSE_HEADER, loopLimitOf } from "./lib.ts";

type Carrier = {
  run<T>(cause: unknown, code: () => T, newest?: "clear"): T;
  current(): unknown;
  carryOnFetch(): void;
};

const carrier = ((globalThis as Record<symbol, Carrier | undefined>)[
  Symbol.for("iterate.cause")
] ??= newCarrier());

function newCarrier(): Carrier {
  const AsyncLocalStorage = NodeAsyncLocalStorage as new <T>() => {
    run<R>(store: T, code: () => R): R;
    getStore(): T | undefined;
  };
  const running = new AsyncLocalStorage<{ cause: unknown }>();
  let loaded = false;
  let newest: unknown;
  const current = () => {
    const store = running.getStore();
    return store ? store.cause : newest;
  };
  return {
    run(cause, code, clear) {
      const { chain, depth, at, parent } = (cause ?? {}) as {
        chain?: unknown;
        depth?: unknown;
        at?: unknown;
        parent?: unknown;
      };
      if (loaded) newest = clear || chain === undefined ? undefined : { chain, depth, at, parent };
      return running.run({ cause }, code);
    },
    current,
    carryOnFetch() {
      if (loaded) return;
      loaded = true;
      const outbound = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const mark = causeMarkOf(current());
        if (mark) request.headers.set(ITERATE_CAUSE_HEADER, mark);
        const answer = await outbound(request);
        const refused = await loopLimitOf(answer);
        if (refused) throw refused;
        return answer;
      };
    },
  };
}

export function causeMarkOf(cause: unknown): string | undefined {
  const carried = cause as
    | { chain?: unknown; depth?: unknown; at?: unknown; hops?: unknown; parent?: unknown }
    | undefined;
  if (!carried) return undefined;
  const { chain, depth, at, hops, parent } = carried;
  const ascii = typeof parent === "string" && /^[\x20-\x7e]*$/.test(parent);
  return JSON.stringify({ chain, depth, at, hops, ...(ascii && { parent }) });
}

export const runCausedBy = <T>(cause: unknown, code: () => T, newest?: "clear"): T =>
  carrier.run(cause, code, newest);

export const currentCause = (): unknown => carrier.current();

/** Runs `work` as the start of a chain of its own. For what reaches loaded code from outside the
 *  stack on a line that the code holds open (a person's voice on a socket that it dialed): such a
 *  listener runs under no cause, and its work otherwise counts as a reaction to whatever ran last. */
export const beginChain = <T>(work: () => T): T => carrier.run(undefined, work);

export const carryCauseOnFetch = (): void => carrier.carryOnFetch();

export function causeOfRequest(request: Request): unknown {
  try {
    return JSON.parse(request.headers.get(ITERATE_CAUSE_HEADER) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}
