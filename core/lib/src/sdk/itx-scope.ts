import { arrivalsBeginChains, causeMarkOf, currentCause } from "../cause.ts";
import { ITERATE_CAUSE_HEADER, loopLimitOf, releaseRpcSessions } from "../rpc.ts";

type ItxEntrypointOf<Scope> = {
  get(): Scope;
  fetch?(request: Request): Promise<Response>;
};

export function itxScope<Scope>(entrypoint: ItxEntrypointOf<Scope>): Scope & Disposable {
  const steps: unknown[] = [];
  const cause = currentCause();
  let opened: { itx: Scope; scope: Scope } | undefined;
  const open = () => {
    if (!opened) {
      const itx = (entrypoint as { get(cause: unknown): Scope }).get(cause);
      opened = { itx, scope: recordPipelinedSteps(itx, steps) };
    }
    return opened.scope;
  };
  const root = new Proxy(() => {}, {
    get: (_, key) => {
      if (key === Symbol.dispose) return () => opened && releaseRpcSessions([opened.itx, ...steps]);
      const member = () => Reflect.get(open() as object, key);
      // These two verbs terminate at the entrypoint instead of the expression proxy.
      if (key !== "cd" && key !== "fetch") return member();
      const verb = key === "fetch" && entrypoint.fetch
        ? scopeFetch(entrypoint.fetch.bind(entrypoint), cause, member)
        : member();
      return new Proxy(verb, {
        get: (target, prop) => prop === "describe"
          ? () => Reflect.get(open() as object, "invoke")(["itx", key, ["describe"]])
          : Reflect.get(target, prop),
      });
    },
    apply: (_, thisArg, args) => Reflect.apply(open() as () => unknown, thisArg, args),
  });
  scopeRoots.set(root, () => {
    open();
    return opened!.itx;
  });
  return root as Scope & Disposable;
}

function scopeFetch(
  entrypointFetch: (request: Request) => Promise<Response>,
  cause: unknown,
  scopeFetchOf: () => (...args: unknown[]) => unknown,
) {
  const upgrade = async (request: Request) => {
    const headers = new Headers(request.headers);
    const mark = causeMarkOf(cause);
    if (mark) headers.set(ITERATE_CAUSE_HEADER, mark);
    const answer = await entrypointFetch(new Request(request, { headers }));
    const refused = await loopLimitOf(answer);
    if (refused) throw refused;
    if (answer.webSocket) arrivalsBeginChains(answer.webSocket);
    return answer;
  };
  return (...args: unknown[]) => {
    const [request] = args;
    return args.length === 1 &&
      request instanceof Request &&
      request.headers.get("upgrade")?.toLowerCase() === "websocket"
      ? upgrade(request)
      : scopeFetchOf()(...args);
  };
}

const scopeRoots = new WeakMap<object, () => unknown>();

export const isItxScope = (value: unknown): boolean =>
  typeof value === "function" && scopeRoots.has(value);

type WatchedStub = { onRpcBroken(callback: () => void): void };

// A Workers RPC proxy answers arbitrary property reads. Only register a disconnect
// callback if the transport actually implements it on the stub's prototype.
export function watchesDisconnect(value: unknown): value is WatchedStub {
  return typeof value === "function" && typeof Object.getPrototypeOf(value)?.onRpcBroken === "function";
}

type LiveLend = { answered: unknown[]; forget(): void };

const lendsOf = new WeakMap<object, Set<unknown[]>>();

function releaseWhenBroken(stub: WatchedStub, answered: unknown[]): () => void {
  const lends = lendsOf.get(stub) || new Set<unknown[]>();
  if (!lendsOf.has(stub)) {
    lendsOf.set(stub, lends);
    stub.onRpcBroken(() => {
      for (const each of [...lends]) releaseRpcSessions(each);
      lends.clear();
    });
  }
  lends.add(answered);
  return () => void lends.delete(answered);
}

export function recordPipelinedSteps<T>(stub: T, steps: unknown[]): T {
  const wrapped = new WeakMap<object, object>();
  const record = (value: unknown, receiver: unknown, name?: string, lend?: LiveLend): unknown => {
    // oxlint-disable-next-line iterate/simple-truthiness-check -- a Proxy target must be an object or a function: a call may answer any value, and only those two can be wrapped
    if (!value || (typeof value !== "object" && typeof value !== "function")) return value;
    const proxy = new Proxy(value, {
      get(target, key) {
        const member: unknown = Reflect.get(target, key);
        if (key === "then" && typeof member === "function")
          return (onFulfilled?: unknown, onRejected?: unknown) =>
            Reflect.apply(member, target, [
              typeof onFulfilled === "function"
                ? (answer: unknown) => {
                    if (typeof answer !== "function") return onFulfilled(answer);
                    steps.push(answer);
                    lend?.answered.push(answer);
                    return onFulfilled(record(answer, undefined, undefined, lend));
                  }
                : onFulfilled,
              onRejected,
            ]);
        if (key === Symbol.dispose && lend && typeof member === "function")
          return () => {
            lend.forget();
            return Reflect.apply(member, target, []);
          };
        // A duplicate belongs to its new owner. Wrapping it would both release
        // it with this scope and make Workers transmit it as a bare function.
        const duplicate = key === "dup" && typeof Object.getPrototypeOf(target)?.dup === "function";
        if (duplicate || typeof key === "symbol" || key === "then" || key === "catch" || key === "finally")
          return typeof member === "function" ? member.bind(target) : member;
        return record(member, target, key);
      },
      apply(target, _proxyReceiver, args: unknown[]) {
        const result: unknown = Reflect.apply(
          target as (...args: unknown[]) => unknown,
          receiver,
          args.map((arg) => wrapped.get(Object(arg)) ?? scopeRoots.get(Object(arg))?.() ?? arg),
        );
        steps.push(result);
        const lent =
          name === "lend"
            ? args.filter(watchesDisconnect)
            : [];
        if (lent.length === 0) return record(result, undefined);
        const answered = [result];
        const forgets = lent.map((stub) => releaseWhenBroken(stub, answered));
        const forget = () => forgets.forEach((each) => each());
        steps.push({ [Symbol.dispose]: forget });
        return record(result, undefined, undefined, { answered, forget });
      },
    });
    wrapped.set(proxy, value);
    return proxy;
  };
  return record(stub, undefined) as T;
}
