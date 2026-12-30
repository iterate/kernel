// Workers RPC cannot return a `Response` holding a WebSocket except through a `fetch` method,
// so `provide` passes a `LentFetch` holder and `fetch` routes upgrades through `mind.fetch`.
import { RpcStub, RpcTarget } from "capnweb";
import {
  dialRpcStubFetch,
  fetchUpgradeLegRequest,
  type LentFetchHolder,
} from "core-itx/fetch-upgrade";
import {
  canonicalItxExpressionPrefix,
  type ItxExpressionInput,
  RESERVED_SEGMENT_NAMES,
  walkStepsOnRpcStub,
} from "iterate/expression";
import { codedError, loopLimitOf } from "iterate/lib";
import { isWebSocketUpgrade } from "./stamp.ts";

export type MindApiStub = Partial<Disposable> & {
  provide(match: unknown, target: unknown, options: unknown, lentFetch?: object): unknown;
  cd(path: unknown): MindApiStub;
  fetch(...args: unknown[]): Promise<unknown>;
  fetchUpgradeDial(request: Request): Promise<Request>;
  sessionLives(lifetime: Disposable): unknown;
  sessionDropped(): unknown;
};

const neverForwarded = (name: string) =>
  RESERVED_SEGMENT_NAMES.has(name) || name === "sessionLives" || name === "sessionDropped" || name === "fetchUpgradeDial";

type FetchInMind = (request: Request) => Promise<Response>;

export type SessionMindMode = "member" | "key" | "person";

export class SessionMind extends RpcTarget {
  readonly #mind: MindApiStub;
  readonly #fetchInMind: FetchInMind;
  readonly #mode: SessionMindMode;
  readonly #ownsStub: boolean;
  readonly #lent?: (key: string, gadget: boolean) => void;

  constructor(
    mind: MindApiStub,
    fetchInMind: FetchInMind,
    mode: SessionMindMode,
    ownsStub = false,
    lent?: (key: string, gadget: boolean) => void,
  ) {
    super();
    this.#mind = mind;
    this.#fetchInMind = fetchInMind;
    this.#mode = mode;
    this.#ownsStub = ownsStub;
    this.#lent = lent;
  }

  provide(match: ItxExpressionInput, target: unknown, options?: unknown) {
    if (!(target instanceof RpcStub)) return this.#mind.provide(match, target, options || {});
    const answer = this.#mind.provide(
      match,
      target,
      options || {},
      new LentFetch(target.dup(), this.#fetchInMind),
    );
    // An unaccepted lend or a subcontext cannot name the root connection.
    if (!this.#lent) return answer;
    const metadata = options as { gadget?: unknown } | undefined;
    const gadget = typeof metadata?.gadget === "string";
    return Promise.resolve(answer).then((result) => {
      this.#lent?.(canonicalItxExpressionPrefix(match), gadget);
      return result;
    });
  }

  async fetch(...args: unknown[]) {
    if (this.#mode === "key") throw keysNames("fetch");
    const [request] = args;
    if (!(args.length === 1 && request instanceof Request && isWebSocketUpgrade(request)))
      return this.#mind.fetch(...args);
    const answer = await this.#fetchInMind(await this.#mind.fetchUpgradeDial(request));
    const refused = await loopLimitOf(answer);
    if (refused) throw refused;
    return answer;
  }

  cd(path: unknown): SessionMind | Promise<SessionMind> {
    if (this.#mode === "key") throw keysNames("cd");
    const lent = path === "/" ? this.#lent : undefined;
    if (this.#mode === "person") {
      return Promise.resolve(this.#mind.cd(path)).then(
        (sub) => new SessionMind(sub, this.#fetchInMind, "person", true, lent),
      );
    }
    return new SessionMind(this.#mind.cd(path), this.#fetchInMind, "member", true, lent);
  }

  [Symbol.dispose]() {
    if (this.#ownsStub) this.#mind[Symbol.dispose]?.();
  }

  static {
    // Sit above RpcTarget.prototype so `instanceof RpcTarget` holds and unknown properties pipeline on `#mind`.
    const base: object = Object.getPrototypeOf(SessionMind.prototype);
    Object.setPrototypeOf(
      SessionMind.prototype,
      new Proxy(Object.create(base), {
        get(target, name, receiver) {
          if (typeof name === "symbol" || name in target || neverForwarded(name))
            return Reflect.get(target, name, receiver);
          if (!(#mind in receiver)) return undefined;
          if (receiver.#mode === "key" && name !== "whoami")
            return () => {
              throw keysNames(name);
            };
          return (receiver.#mind as unknown as Record<string, unknown>)[name];
        },
      }),
    );
  }
}

const keysNames = (name: string) =>
  codedError(
    "FORBIDDEN",
    `a key's session has whoami and provide, and nothing else of the mind: no ${name}`,
  );

class LentFetch extends RpcTarget implements Omit<LentFetchHolder, "dup"> {
  readonly #lent: Disposable;
  readonly #fetchInMind: FetchInMind;

  constructor(lent: Disposable, fetchInMind: FetchInMind) {
    super();
    this.#lent = lent;
    this.#fetchInMind = fetchInMind;
  }

  async fetch(
    ...[upgradeId, itxExpressionSteps, request, context]: Parameters<LentFetchHolder["fetch"]>
  ) {
    const receiver = (await walkStepsOnRpcStub(this.#lent, itxExpressionSteps)) as {
      fetch(request: Request): Promise<unknown>;
    };
    return dialRpcStubFetch(
      (lentRequest) => receiver.fetch(lentRequest),
      request,
      upgradeId,
      () => ({
        fetch: (url, leg) => this.#fetchInMind(fetchUpgradeLegRequest(context, url, leg)),
      }),
    );
  }

  [Symbol.dispose]() {
    this.#lent[Symbol.dispose]();
  }
}
