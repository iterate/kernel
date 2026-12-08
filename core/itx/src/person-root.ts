// Narrow API root for an anonymous or app-scoped person (`Mind.api(who)` when `"person" in who`):
// exposes ONLY `whoami()` and `cd(path)` -> `{ facets: { get(name) } }`, checking the snapshot
// before waking any facet and delegating strictly through `callAsPerson` / `forPerson(asked)`.
import { RpcStub, RpcTarget } from "capnweb";
import type { PersonsPolicy } from "iterate/api";
import { InvokeHandle, type ItxExpression } from "iterate/expression";
import { codedError, PERSON_METHOD_MAX_CHARS, resolveContextPath } from "iterate/lib";
import type { Person, Principal } from "iterate/principal";
import type { PersonApiCaller } from "iterate/workers";
import type { Caller } from "./caller.ts";
import { newChain } from "./cause.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { contextReach } from "./context/stateless-context.ts";
import { firstPartyFacetClassOf } from "./first-party-facets.ts";
import { contexts, itxHost } from "./host.ts";
import { IterateContextRpcTarget } from "./iterate-context.ts";
import { mintOnBehalfOf } from "./on-behalf-of.ts";
import { SessionTeardown } from "./session.ts";

const FACET_NAME = /^[A-Za-z0-9_.-]+$/;

export type PersonRootSnapshot = { personFacets?: Record<string, PersonsPolicy> };
export type PersonSubscribeInput = {
  consumes: string[];
  afterOffset?: number;
  ordered?: false;
  target: unknown;
};
export type PersonRootDeps = {
  snapshotOf: (path: string) => Promise<PersonRootSnapshot>;
  callFacet: (path: string, facet: string, method: string, args: unknown[], who: PersonApiCaller) => Promise<unknown>;
  subscribe?: (path: string, input: PersonSubscribeInput, who: PersonApiCaller) => Promise<unknown>;
};

function personSubscribeGrantOf(
  answer: unknown,
): { path?: string; consumes: string[]; afterOffset?: number; ordered?: false } | null {
  if (!answer || typeof answer !== "object" || Array.isArray(answer)) return null;
  const raw = (answer as Record<string, unknown>).__itxPersonSubscribe;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const spec = raw as Record<string, unknown>;
  if (!Array.isArray(spec.consumes) || spec.consumes.length === 0) return null;
  const consumes = spec.consumes.filter((t): t is string => typeof t === "string" && t.length > 0);
  if (consumes.length !== spec.consumes.length) return null;
  const rawPath = typeof spec.path === "string" ? spec.path.trim() : "";
  const path = rawPath ? resolveContextPath("/", rawPath) : undefined;
  return {
    ...(path ? { path } : {}),
    consumes,
    ...(typeof spec.afterOffset === "number" && Number.isFinite(spec.afterOffset) && spec.afterOffset >= 0
      ? { afterOffset: spec.afterOffset }
      : {}),
    ...(spec.ordered === false ? { ordered: false as const } : {}),
  };
}

export function policyOfFacet(snapshot: PersonRootSnapshot, name: string): PersonsPolicy | undefined {
  if (firstPartyFacetClassOf(name)) return undefined;
  const facets = snapshot.personFacets;
  return facets && Object.hasOwn(facets, name) ? facets[name] : undefined;
}

export function viaExplicitlyAdmitted(policy: PersonsPolicy | undefined, who: PersonApiCaller): boolean {
  if (!policy?.via?.length || !who.via) return false;
  const callerVia = who.via.toLowerCase();
  return policy.via.some((allowed) => allowed.toLowerCase() === callerVia);
}

export function personAdmitted(
  policy: PersonsPolicy | undefined,
  who: PersonApiCaller,
  path?: string,
  facetName?: string,
): boolean {
  if (!policy || (facetName && firstPartyFacetClassOf(facetName))) return false;
  if (who.ticket) {
    if (path !== who.ticket.path) return false;
    if (who.ticket.facets?.length && facetName && !who.ticket.facets.includes(facetName)) return false;
    if (policy.who === "members") return false;
    return !policy.via?.length || viaExplicitlyAdmitted(policy, who);
  }
  if (policy.who === "ticket") return false;
  if (!who.person) return policy.who === "anyone";
  if (policy.who === "members" && !who.member) return false;
  return !policy.via?.length || viaExplicitlyAdmitted(policy, who);
}

export function effectiveCallerForFacet(policy: PersonsPolicy, who: PersonApiCaller): PersonApiCaller {
  if (!who.person && !who.ticket) {
    return who.member || who.via !== null ? { ...who, member: false, via: null } : who;
  }
  const member = !who.ticket && who.member && viaExplicitlyAdmitted(policy, who);
  return member === who.member ? who : { ...who, member };
}

const principalOfPerson = (person: Person, member: boolean): Principal => ({
  actor: person.userId,
  ...(member && person.email ? { email: person.email } : {}),
  ...(person.name ? { name: person.name } : {}),
  ...(person.method === "guest" ? { kind: "guest" as const } : {}),
});

const whoamiOf = (path: string, who: PersonApiCaller) => ({
  path, person: who.person, member: who.member, via: who.via, ticket: who.ticket ?? null,
});

const isRpcCap = (v: unknown): boolean =>
  typeof v === "function" ||
  v instanceof RpcStub ||
  v instanceof RpcTarget ||
  (typeof v === "object" && v !== null && typeof (v as { dup?: unknown }).dup === "function");

function validateArgs(rawArgs: unknown[], call: string, allowCaps: boolean): unknown[] {
  let bytes = 2;
  const check = (v: unknown, depth: number): unknown => {
    if (depth > 16) throw codedError("INVALID_INPUT", `${call}: arguments nested too deeply`);
    if (allowCaps && isRpcCap(v)) return v;
    if (v === null || v === undefined || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
      bytes += JSON.stringify(v ?? null).length + 1;
      return !allowCaps && v === undefined ? null : v;
    }
    if (Array.isArray(v)) { bytes += 2; return v.map((item) => check(item, depth + 1)); }
    if (typeof v === "object") {
      const proto = Object.getPrototypeOf(v);
      if (proto === Object.prototype || proto === null) {
        bytes += 2;
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (!allowCaps && val === undefined) continue;
          bytes += k.length + 4;
          out[k] = check(val, depth + 1);
        }
        return out;
      }
    }
    throw codedError("INVALID_INPUT", `${call}: arguments must be plain JSON values${allowCaps ? " or RPC capabilities" : ""}`);
  };
  const checked = rawArgs.map((arg) => check(arg, 0));
  if (bytes > PERSON_METHOD_MAX_CHARS) {
    throw codedError("INVALID_INPUT", `${call}: arguments exceed ${PERSON_METHOD_MAX_CHARS} characters of JSON`);
  }
  return checked;
}

class PersonFacetsTarget extends RpcTarget {
  readonly #path: string;
  readonly #who: PersonApiCaller;
  readonly #deps: PersonRootDeps;

  constructor(path: string, who: PersonApiCaller, deps: PersonRootDeps) {
    super();
    this.#path = path;
    this.#who = who;
    this.#deps = deps;
  }

  async get(rawName: unknown): Promise<InvokeHandle> {
    if (typeof rawName !== "string" || !FACET_NAME.test(rawName)) {
      throw codedError("INVALID_INPUT", "facets.get(name): name must be a valid facet identifier");
    }
    const policy = policyOfFacet(await this.#deps.snapshotOf(this.#path), rawName);
    if (!personAdmitted(policy, this.#who, this.#path, rawName)) {
      throw codedError("FORBIDDEN", `facet ${JSON.stringify(rawName)} on ${JSON.stringify(this.#path)} does not admit this caller`);
    }
    return new InvokeHandle((steps) => this.#call(rawName, steps));
  }

  async #call(name: string, steps: ItxExpression): Promise<unknown> {
    const policy = policyOfFacet(await this.#deps.snapshotOf(this.#path), name);
    if (!policy || !personAdmitted(policy, this.#who, this.#path, name)) {
      throw codedError("FORBIDDEN", `facet ${JSON.stringify(name)} on ${JSON.stringify(this.#path)} does not admit this caller`);
    }
    const [step] = steps;
    const method = Array.isArray(step) ? step[0] : "";
    if (steps.length !== 1 || !Array.isArray(step) || !method || method === "fetch") {
      throw codedError("FORBIDDEN", `facet ${JSON.stringify(name)}: a person's call may invoke one method call alone (never fetch)`);
    }
    const effectiveWho = effectiveCallerForFacet(policy, this.#who);
    const allowCaps = effectiveWho.member || Boolean(effectiveWho.ticket);
    const args = validateArgs(step.slice(1), `${this.#path}#${name}.${method}`, allowCaps);
    const lastArg = args.length > 0 ? args[args.length - 1] : undefined;
    const cbCap =
      allowCaps && isRpcCap(lastArg)
        ? typeof (lastArg as { dup?: () => unknown }).dup === "function"
          ? (lastArg as { dup(): unknown }).dup()
          : lastArg
        : null;
    try {
      const answer = await this.#deps.callFacet(this.#path, name, method, args, effectiveWho);
      const grant = personSubscribeGrantOf(answer);
      if (grant) {
        if (!cbCap) {
          throw codedError("INVALID_INPUT", `${this.#path}#${name}.${method}: subscribe requires a live callback`);
        }
        if (!this.#deps.subscribe) {
          throw codedError("UNAVAILABLE", `${this.#path}#${name}.${method}: live subscriptions are unavailable here`);
        }
        const { path: targetPath, ...subscribeOpts } = grant;
        return await this.#deps.subscribe(
          targetPath ?? this.#path,
          { ...subscribeOpts, target: cbCap },
          effectiveWho,
        );
      }
      return answer;
    } finally {
      if (cbCap && cbCap !== lastArg) {
        try {
          (cbCap as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
        } catch {}
      }
    }
  }
}

class PersonPathTarget extends RpcTarget {
  readonly #path: string;
  readonly #who: PersonApiCaller;
  readonly #deps: PersonRootDeps;

  constructor(path: string, who: PersonApiCaller, deps: PersonRootDeps) {
    super();
    this.#path = path;
    this.#who = who;
    this.#deps = deps;
  }

  whoami() { return whoamiOf(this.#path, this.#who); }
  async cd(rawPath: unknown): Promise<PersonPathTarget> { return await enterAdmittedPath(this.#path, rawPath, this.#who, this.#deps); }
  get facets(): PersonFacetsTarget { return new PersonFacetsTarget(this.#path, this.#who, this.#deps); }
  sessionLives() { return true as const; }
  [Symbol.dispose]() {}
}

async function enterAdmittedPath(basePath: string, rawPath: unknown, who: PersonApiCaller, deps: PersonRootDeps): Promise<PersonPathTarget> {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw codedError("INVALID_INPUT", "cd(path): path must be a non-empty string");
  }
  const path = resolveContextPath(basePath, rawPath);
  if (who.ticket && path !== who.ticket.path) {
    throw codedError("FORBIDDEN", `no facet on ${JSON.stringify(path)} admits this caller`);
  }
  const snapshot = await deps.snapshotOf(path);
  if (!Object.entries(snapshot.personFacets ?? {}).some(([name, policy]) => personAdmitted(policy, who, path, name))) {
    throw codedError("FORBIDDEN", `no facet on ${JSON.stringify(path)} admits this caller`);
  }
  return new PersonPathTarget(path, who, deps);
}

/** Narrow root for a person or anonymous visitor (`Mind.api(who)`): ONLY `whoami()` and `cd(path)`. */
export class PersonRoot extends RpcTarget {
  readonly #who: PersonApiCaller;
  readonly #deps: PersonRootDeps;
  readonly #onDispose?: () => void;

  constructor(who: PersonApiCaller, deps: PersonRootDeps, onDispose?: () => void) {
    super();
    this.#who = who;
    this.#deps = deps;
    this.#onDispose = onDispose;
  }

  whoami() { return whoamiOf("/", this.#who); }
  async cd(rawPath: unknown): Promise<PersonPathTarget> { return await enterAdmittedPath("/", rawPath, this.#who, this.#deps); }
  sessionLives() { return true as const; }
  [Symbol.dispose]() { this.#onDispose?.(); }
}

/** Production factory for `Mind.api(who)` when `"person" in who`. */
export function personRoot(ctx: ExecutionContext, who: PersonApiCaller): PersonRoot {
  const namespace = contexts();
  const reach = contextReach({ namespace, ctx });
  const teardown = new SessionTeardown();
  const callerFor = async (callId: string, callerWho: PersonApiCaller): Promise<Caller> => {
    const principal = callerWho.person ? principalOfPerson(callerWho.person, callerWho.member) : null;
    const via = callerWho.via ? { appPage: callerWho.via } : undefined;
    const { signingSecret } = itxHost();
    const token = principal && signingSecret
      ? await mintOnBehalfOf({ principal, ...(via && { via }), call: callId }, await signingSecret(), Date.now())
      : undefined;
    return {
      principal: null,
      cause: { ...newChain(principal ? "a person's session" : "an anonymous session"), ...(token && { onBehalfOf: token }) },
      ...(principal && { onBehalfOf: { principal, ...(via && { via }), call: callId, ...(callerWho.member && { member: true as const }) } }),
      personCall: { principal, member: callerWho.member, via: callerWho.via, ...(callerWho.ticket && { ticket: callerWho.ticket }) },
    };
  };
  return new PersonRoot(
    who,
    {
      snapshotOf: (path) => reach.snapshotOf(path),
      callFacet: async (path, facet, method, args, callerWho) => {
        const caller = await callerFor(`${path}#${facet}.${method}`, callerWho);
        return await new IterateContextRpcTarget(
          namespace, DurableObjectNameCodec.address(path), teardown, (p) => ctx.waitUntil(p), caller,
        ).invoke(["itx", "builtins", "facets", ["get", facet], [method, ...args]]);
      },
      subscribe: async (path, input, callerWho) => {
        const caller = await callerFor(`${path}#subscribe`, callerWho);
        return await new IterateContextRpcTarget(
          namespace, DurableObjectNameCodec.address(path), teardown, (p) => ctx.waitUntil(p), caller,
        ).subscribe(input as Parameters<IterateContextRpcTarget["subscribe"]>[0]);
      },
    },
    () => teardown.disposeAll(),
  );
}
