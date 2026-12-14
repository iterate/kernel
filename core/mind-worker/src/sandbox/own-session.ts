import { RpcTarget } from "capnweb";
import * as v from "valibot";
import { mindApiUrlOf } from "iterate/mind-api";
import type { Caller, IterateContextRpcTarget } from "core-itx";

export function asksForOwnSession(request: Request, controlPlaneHostname: string): boolean {
  return (
    request.url === mindApiUrlOf(controlPlaneHostname) && !request.headers.has("authorization")
  );
}

export const ownSessionRoot = (context: IterateContextRpcTarget) =>
  new OwnSessionRoot(new OwnSession(context));

class OwnSessionRoot extends RpcTarget {
  readonly #session: OwnSession;
  constructor(session: OwnSession) {
    super();
    this.#session = session;
  }
  /** A client's probe of its line, as the boundary's root answers it (ControlPlaneApi). */
  itxLivenessProbe(): true {
    return true;
  }
  authenticate() {
    return this.#session;
  }
}

class OwnSession extends RpcTarget {
  readonly #context: IterateContextRpcTarget;
  constructor(context: IterateContextRpcTarget) {
    super();
    this.#context = context;
  }
  get mind() {
    return this.#context;
  }
}

export function ownSessionOf(sandboxPath: string): { path: string; caller: Caller } {
  return { path: sandboxPath, caller: { principal: null, app: true } };
}

const Rows = v.array(v.looseObject({
    match: v.unknown(),
    target: v.unknown(),
    context: v.optional(v.string()),
  }));

export function egressFilterOf(rows: unknown): string | null {
  const filter = requestFilterOf(rows);
  if (filter) return filter;
  const mask = v.parse(Rows, rows).find(
    (candidate) => candidate.target === null && candidate.context !== "/",
  );
  if (mask)
    return `a context above it masks ${String(mask.match)} (at ${mask.context || "its context"})`;
  return null;
}

export function requestFilterOf(rows: unknown): string | null {
  const parsed = v.safeParse(Rows, rows);
  if (!parsed.success) return "its context's rules could not be read";
  const row = parsed.output.find((candidate) => candidate.match === "itx.fetch");
  if (!row) return "itx.fetch is masked for it";
  if (row.target !== "itx.builtins.fetch" || row.context !== "/")
    return `the mind filters what it sends (the rule for itx.fetch at ${row.context || "its context"})`;
  return null;
}

export function sessionWatch(deps: {
  now: () => number;
  used: () => Promise<void>;
  filter: () => Promise<string | null>;
  ended: (reason: string) => void;
}): () => Promise<string | undefined> {
  let stampedAt = deps.now();
  let checkedAt = deps.now();
  return async () => {
    const now = deps.now();
    if (now - stampedAt >= 10_000) {
      stampedAt = now;
      void deps.used().catch(() => undefined);
    }
    if (now - checkedAt < 5_000) return undefined;
    checkedAt = now;
    const filter = await deps
      .filter()
      .catch((error: unknown) => `its context's rules could not be read (${String(error)})`);
    if (!filter) return undefined;
    deps.ended(filter);
    return `this sandbox's session ended: ${filter}`;
  };
}

export const asHeaderValue = (text: string) => text.replace(/[^\x20-\x7e]/g, "?");
