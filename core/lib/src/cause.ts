// @ts-ignore -- without Node's types the import has none; it is typed right below
import { AsyncLocalStorage as NodeAsyncLocalStorage } from "node:async_hooks";
import { ITERATE_CAUSE_HEADER, loopLimitOf } from "./lib.ts";

type Carrier = {
  run<T>(cause: unknown, code: () => T, newest?: "clear"): T;
  current(): unknown;
  carryOnFetch(): void;
};

const shared = globalThis as Record<symbol, Carrier | undefined>;
const SHARED_AS = Symbol.for("iterate.cause");
const carrier = (shared[SHARED_AS] ??= newCarrier());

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
      // A mind's code shares this isolate: with the carrier off the global it has no way to run
      // its work under a cause it picked, or under none.
      delete shared[SHARED_AS];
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

/** What arrives on a socket is no reaction of the code that hears it: its listeners run under no
 *  cause, so the context begins a chain for what they do. */
export function arrivalsBeginChains(socket: EventTarget): void {
  const heardBy = new WeakMap<object, (event: Event) => void>();
  const { addEventListener, removeEventListener } = socket;
  socket.addEventListener = (type: string, listener: Listener | null, options?: never) => {
    if (!listener) return;
    let heard = heardBy.get(listener);
    if (!heard) {
      heard = (event) =>
        carrier.run(undefined, () =>
          typeof listener === "function" ? listener(event) : listener.handleEvent(event),
        );
      heardBy.set(listener, heard);
    }
    addEventListener.call(socket, type, heard, options);
  };
  socket.removeEventListener = (type: string, listener: Listener | null, options?: never) => {
    if (listener) removeEventListener.call(socket, type, heardBy.get(listener) || listener, options);
  };
}

type Listener = ((event: Event) => void) | { handleEvent(event: Event): void };

export const currentCause = (): unknown => carrier.current();

export const carryCauseOnFetch = (): void => carrier.carryOnFetch();

export function causeOfRequest(request: Request): unknown {
  try {
    return JSON.parse(request.headers.get(ITERATE_CAUSE_HEADER) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}
