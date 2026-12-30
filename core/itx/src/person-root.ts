// ONE kernel hook for every person/guest/anonymous session (`Mind.api(who)` when `"person" in who`):
// prove who connected, build one `sessionContext(ctx, caller)` carrying their kernel stamp and
// `SessionTeardown`, call the mind config's ONE `narrowMind(caller, itx) -> RpcTarget | RpcStub`
// with the proofs of who connected, and hand the returned capability stub to the session with
// deterministic teardown on close.
import { RpcTarget } from "capnweb";
import { forwardedPathOnRpcStub, RESERVED_SEGMENT_NAMES } from "iterate/expression";
import { codedError } from "iterate/lib";
import type { Person, Principal } from "iterate/principal";
import { proofsFromCaller, type CallerView } from "iterate/proof";
import type { PersonApiCaller } from "iterate/workers";
import type { Caller } from "./caller.ts";
import { newChain } from "./cause.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { contextReach, statelessResolverFor } from "./context/stateless-context.ts";
import { contexts, itxHost } from "./host.ts";
import { sessionContext } from "./iterate-context.ts";
import { mintOnBehalfOf } from "./on-behalf-of.ts";

const principalOfPerson = (person: Person, member: boolean): Principal => ({
  actor: person.userId,
  ...(member && person.email ? { email: person.email } : {}),
  ...(person.name ? { name: person.name } : {}),
  ...(person.method === "guest" ? { kind: "guest" as const } : {}),
  ...(person.method === "anonymous" ? { kind: "anonymous" as const } : {}),
  ...(person.method === "mind" ? { kind: "mind" as const, hostname: person.mind.hostname } : {}),
});

/** Thin session wrapper living in mind-worker: forwards every name, as a path of any length
 *  (`mind.whoami()`, `mind.repos.list()`), to the attenuated stub returned by
 *  `config.narrowMind(caller, itx)`, so a session's top handle answers what `cd("/")` answers; answers
 *  `sessionLives()` for boundary lifetime registration, and tears down both the attenuated stub and the
 *  underlying `sessionContext` (`SessionTeardown`) immediately when the WebSocket closes. */
export class AttenuatedSessionTarget extends RpcTarget {
  readonly #narrowed: unknown;
  readonly #root: Disposable & { sessionDropped(): void; sessionLives?(lifetime?: { dup(): Disposable }): true | "watching" };

  constructor(narrowed: unknown, root: Disposable & { sessionDropped(): void; sessionLives?(lifetime?: { dup(): Disposable }): true | "watching" }) {
    super();
    this.#narrowed = narrowed;
    this.#root = root;
  }

  sessionLives(lifetime?: { dup(): Disposable }): true | "watching" {
    return this.#root.sessionLives?.(lifetime) ?? true;
  }

  sessionDropped(): void {
    this.#root.sessionDropped();
  }

  [Symbol.dispose](): void {
    if (this.#narrowed !== this.#root) {
      try {
        (this.#narrowed as Partial<Disposable> | null)?.[Symbol.dispose]?.();
      } catch {}
    }
    try {
      this.#root[Symbol.dispose]();
    } catch {}
  }

  static {
    const base: object = Object.getPrototypeOf(AttenuatedSessionTarget.prototype);
    Object.setPrototypeOf(
      AttenuatedSessionTarget.prototype,
      new Proxy(Object.create(base), {
        get(target, name, receiver) {
          if (
            typeof name === "symbol" ||
            name in target ||
            RESERVED_SEGMENT_NAMES.has(name) ||
            name === "sessionLives" ||
            name === "sessionDropped"
          ) {
            return Reflect.get(target, name, receiver);
          }
          if (!(#narrowed in receiver)) return undefined;
          return forwardedPathOnRpcStub(receiver.#narrowed, name);
        },
      }),
    );
  }
}

/** What a session's cause chains are named after. The session's own chain (callerForPerson) is
 *  that of its opening; each call that comes over it begins one of its own (sessionContext). */
function sessionChainOf(who: PersonApiCaller): string {
  if (who.member && who.person) return "a member's session";
  return who.person ? "a person's session" : "an anonymous session";
}

export async function callerForPerson(who: PersonApiCaller): Promise<Caller> {
  const via = who.via ? { appPage: who.via } : undefined;
  const proofs = who.proofs ?? proofsFromCaller(who);
  if (who.member && who.person) {
    return {
      principal: {
        actor: who.person.userId,
        ...(who.person.email && { email: who.person.email }),
        ...(who.person.name && { name: who.person.name }),
      },
      proofs,
      ...(via && { via }),
      cause: newChain(sessionChainOf(who)),
    };
  }
  if (who.person) {
    const principal = principalOfPerson(who.person, false);
    const { signingSecret } = itxHost();
    const token = signingSecret
      ? await mintOnBehalfOf({ principal, ...(via && { via }) }, await signingSecret(), Date.now())
      : undefined;
    return {
      principal: null,
      proofs,
      cause: { ...newChain(sessionChainOf(who)), ...(token && { onBehalfOf: token }) },
      onBehalfOf: { principal, ...(via && { via }) },
    };
  }
  return {
    principal: null,
    proofs,
    cause: newChain(sessionChainOf(who)),
  };
}

/** Open a person/guest/anonymous API session through the mind config's ONE `narrowMind(caller, itx)`. */
export async function personApi(
  ctx: ExecutionContext,
  who: PersonApiCaller,
): Promise<AttenuatedSessionTarget> {
  const namespace = contexts();
  const reach = contextReach({ namespace, ctx, rootReader: "session" });
  const { routing } = await reach.snapshotOf("/");
  if (!routing.ingressTarget) {
    throw codedError("UNAVAILABLE", "this mind's config is not published yet");
  }
  const caller = await callerForPerson(who);
  const fullItx = sessionContext(ctx, caller, sessionChainOf(who));
  try {
    const resolver = statelessResolverFor({
      namespace,
      address: DurableObjectNameCodec.address("/"),
      caller: { principal: null, platform: true, runsRow: true, cause: caller.cause },
      ctx,
    });
    const view: CallerView = {
      proofs: caller.proofs ?? [],
      via: who.via,
      ...(who.browserId !== undefined && { browserId: who.browserId }),
    };
    const narrowed = await resolver.invoke(
      [...routing.ingressTarget, "openPerson"],
      view,
      fullItx,
    );
    if (!narrowed || (typeof narrowed !== "object" && typeof narrowed !== "function")) {
      throw codedError("FORBIDDEN", "this mind's narrowMind() refused access");
    }
    return new AttenuatedSessionTarget(narrowed, fullItx);
  } catch (error) {
    fullItx[Symbol.dispose]();
    throw error;
  }
}
