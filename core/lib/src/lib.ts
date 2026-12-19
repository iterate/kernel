import type { GadgetPresentation } from "./api.ts";
import { codedError, ITERATE_CAUSE_HEADER } from "./rpc.ts";
export * from "./rpc.ts";
export * from "./websocket-close.ts";

export const MAIL_HOPS_HEADER = "X-Iterate-Mail-Hops";

export function mailHopsOf(value: string | undefined): number | null {
  const digits = value?.trim() ?? "";
  return /^[1-9]\d{0,8}$/.test(digits) ? Number(digits) : null;
}

export function noSitePage(birthFailure?: string | null): string {
  const page =
    "This mind has no site yet: its config worker's fetch serves this page once the mind defines one\n";
  const cause = (birthFailure || "").replace(/\s+/g, " ").trim().slice(0, 500);
  return cause ? `${page}${BIRTH_FAILED}${cause}\n` : page;
}
const BIRTH_FAILED = "The mind's birth failed: ";

export function birthFailureOnPage(page: string): string | undefined {
  const line = page.split("\n").find((each) => each.startsWith(BIRTH_FAILED));
  return line?.slice(BIRTH_FAILED.length).trim() || undefined;
}

export const ITX_OWN_HEADER = "x-itx-own";
export function causeLeavingTheStack(mark: string | null | undefined): string | null {
  if (!mark) return null;
  let cause: unknown;
  try {
    cause = JSON.parse(mark);
  } catch {
    return null;
  }
  if (typeof cause !== "object" || !cause) return null;
  const { chain, depth, at, hops } = cause as Record<string, unknown>;
  const count = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (count(depth) === undefined) return null;
  const [, began, nonce] =
    (typeof chain === "string" && /^(\S+) with .* (~\S+)$/s.exec(chain)) || [];
  return JSON.stringify({
    chain: began ? `${began} with another stack ${nonce}` : "another stack",
    depth,
    at: count(at),
    hops: count(hops),
  });
}

export function leavingTheStack(request: Request): Request {
  const mark = request.headers.get(ITERATE_CAUSE_HEADER);
  if (!mark) return request;
  const headers = new Headers(request.headers);
  const outside = causeLeavingTheStack(mark);
  if (outside) headers.set(ITERATE_CAUSE_HEADER, outside);
  else headers.delete(ITERATE_CAUSE_HEADER);
  return new Request(request, { headers });
}

export type EgressGateway = { fetch(request: Request, init?: RequestInit): Promise<Response> };

export type EgressGatewayEnv = { EGRESS_GATEWAY?: EgressGateway };

export function fetchLeavingTheStack(
  env: EgressGatewayEnv,
  request: Request,
  init?: RequestInit,
): Promise<Response> {
  const leaving = leavingTheStack(request);
  return env.EGRESS_GATEWAY
    ? env.EGRESS_GATEWAY.fetch(leaving, { redirect: "manual" })
    : fetch(leaving, init);
}

export const STEP_FORGIVEN_EVERY_MS = 2 * 60_000;

export function oneStepDeeper<Cause extends { depth: number; at?: number }>(cause: Cause) {
  const now = Date.now();
  const since = cause.at ?? now;
  const forgiven = Math.max(0, Math.floor((now - since) / STEP_FORGIVEN_EVERY_MS));
  const depth = Math.max(0, cause.depth - forgiven);
  return {
    ...cause,
    depth: depth + 1,
    at: depth === 0 ? now : since + forgiven * STEP_FORGIVEN_EVERY_MS,
  };
}

export async function releasedAnswer<T>(call: PromiseLike<T>): Promise<T> {
  let held: T;
  try {
    held = await call;
  } catch (error) {
    (call as Partial<Disposable>)[Symbol.dispose]?.();
    throw error;
  }
  if (typeof held !== "object" || held === null) return held;
  let copy: T;
  try {
    copy = structuredClone(held);
  } catch {
    return held;
  }
  (held as Partial<Disposable>)[Symbol.dispose]?.();
  return copy;
}

export type PatchOp =
  | { op: "add"; path: string; value: unknown }
  | { op: "replace"; path: string; value: unknown }
  | { op: "remove"; path: string };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && !!v && !Array.isArray(v);

const escape = (seg: string | number): string =>
  String(seg).replaceAll("~", "~0").replaceAll("/", "~1");

export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    return (
      ka.length === Object.keys(b).length &&
      ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]))
    );
  }
  return false;
}

export function diff(a: unknown, b: unknown): PatchOp[] | undefined {
  if (Object.is(a, b)) return undefined;
  if (plain(a) && plain(b)) return walk(a, b, "");
  return walk(json(a), json(b), "");
}

const json = (v: unknown): unknown => {
  const s = JSON.stringify(v);
  return s ? (JSON.parse(s) as unknown) : undefined;
};

function plain(v: unknown): boolean {
  if (typeof v !== "object") {
    return typeof v === "string" || typeof v === "boolean" || Number.isFinite(v);
  }
  if (!v) return true;
  if (typeof (v as { toJSON?: unknown }).toJSON === "function") return false;
  if (Array.isArray(v)) return true;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || !proto;
}

function items(v: unknown[], other: unknown[]): unknown[] {
  const asIs = (m: unknown, i: number) => (i < other.length && Object.is(m, other[i])) || plain(m);
  let at = 0;
  while (at < v.length && asIs(v[at], at)) at++;
  if (at === v.length) return v;
  return Array.from(v, (m, i) => (asIs(m, i) ? m : (json(m) ?? null)));
}

function fields(
  v: Record<string, unknown>,
  other: Record<string, unknown>,
): [Record<string, unknown>, string[]] {
  const asIs = (m: unknown, k: string) =>
    (Object.is(m, other[k]) && Object.hasOwn(other, k)) || plain(m);
  const keys = Object.keys(v);
  if (keys.every((k) => asIs(v[k], k))) return [v, keys];
  const copy = Object.fromEntries(
    keys.flatMap((k) => {
      const kept = asIs(v[k], k);
      const m = kept ? v[k] : json(v[k]);
      return !kept && m === undefined ? [] : [[k, m]];
    }),
  );
  return [copy, Object.keys(copy)];
}

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    const [xs, ys] = [items(a, b), items(b, a)];
    return xs.length === ys.length && xs.every((v, i) => same(v, ys[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const [[ra, ka], [rb, kb]] = [fields(a, b), fields(b, a)];
    return ka.length === kb.length && ka.every((k) => Object.hasOwn(rb, k) && same(ra[k], rb[k]));
  }
  return a === b;
}

function walk(a: unknown, b: unknown, path: string): PatchOp[] | undefined {
  if (Object.is(a, b)) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    const [xs, ys] = [items(a, b), items(b, a)];
    const shared = Math.min(xs.length, ys.length);
    let p = 0;
    while (p < shared && same(xs[p], ys[p])) p++;
    if (p === xs.length)
      return p === ys.length
        ? undefined
        : ys.slice(p).map((value) => ({ op: "add", path: `${path}/-`, value: json(value) }));
    if (p === ys.length)
      return xs
        .slice(p)
        .map((_, i) => ({ op: "remove", path: `${path}/${xs.length - 1 - i}` }) as const);
    return [{ op: "replace", path, value: json(ys) }];
  }
  if (isRecord(a) && isRecord(b)) {
    const [[ra, ka], [rb, kb]] = [fields(a, b), fields(b, a)];
    const ops: PatchOp[] = [];
    for (const k of ka)
      if (!Object.hasOwn(rb, k)) ops.push({ op: "remove", path: `${path}/${escape(k)}` });
    for (const k of kb) {
      if (!Object.hasOwn(ra, k))
        ops.push({ op: "add", path: `${path}/${escape(k)}`, value: json(rb[k]) });
      else if (!Object.is(ra[k], rb[k]))
        ops.push(...(walk(ra[k], rb[k], `${path}/${escape(k)}`) ?? []));
    }
    return ops.length ? ops : undefined;
  }
  return a === b ? undefined : [{ op: "replace", path, value: json(b) }];
}

export function applyPatch<T>(doc: T, ops: PatchOp[]): T {
  let root: unknown = structuredClone(doc);
  for (const op of ops) {
    if (op.path === "") {
      if (op.op === "remove") throw new Error("applyPatch: cannot remove the document root");
      root = op.value;
      continue;
    }
    const segs = op.path
      .slice(1)
      .split("/")
      .map((s) => s.replaceAll("~1", "/").replaceAll("~0", "~"));
    for (const s of segs)
      if (s === "__proto__") throw new Error(`applyPatch: refusing __proto__ in path ${op.path}`);
    const last = segs.pop()!;
    let parent = root;
    for (const s of segs) {
      parent = Array.isArray(parent)
        ? parent[Number(s)]
        : isRecord(parent) && Object.hasOwn(parent, s)
          ? parent[s]
          : undefined;
      if (parent === undefined) throw new Error(`applyPatch: missing path ${op.path}`);
    }
    if (Array.isArray(parent)) {
      if (op.op === "add") {
        if (last === "-") parent.push(op.value);
        else parent.splice(Number(last), 0, op.value);
      } else if (op.op === "replace") parent[Number(last)] = op.value;
      else parent.splice(Number(last), 1);
    } else if (isRecord(parent)) {
      if (op.op === "remove") delete parent[last];
      else parent[last] = op.value;
    } else throw new Error(`applyPatch: path ${op.path} traverses a non-container`);
  }
  return root as T;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  what: string | (() => string),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              codedError(
                "TIMEOUT",
                `${typeof what === "function" ? what() : what}: no answer in ${ms / 1000}s`,
              ),
            ),
          ms,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function isSameOriginBrowserRequest(request: Pick<Request, "url" | "headers">): boolean {
  const origin = request.headers.get("origin");
  // oxlint-disable-next-line iterate/simple-truthiness-check -- security: only a truly absent Origin (non-browser client) is trusted; an empty "" Origin header must stay foreign, which a truthiness check would wrongly accept
  if (origin === null) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export const cookieTrimmed = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");

export function cookieValueOf(cookieHeader: string | null, name: string): string | null {
  for (const part of (cookieHeader || "").split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (cookieTrimmed(part.slice(0, separator)) === name)
      return cookieTrimmed(part.slice(separator + 1));
  }
  return null;
}

export function sameOriginPath(next: string, origin: string): string {
  try {
    const url = new URL(next, origin);
    return url.origin === origin && !url.pathname.startsWith("//")
      ? url.pathname + url.search
      : "/";
  } catch {
    return "/";
  }
}

export function isLocalOrigin(origin: string) {
  const url = new URL(origin);
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname.endsWith(".localhost") ||
      url.hostname === "127.0.0.1")
  );
}

export function resolveContextPath(basePath: string, contextPath: string): string {
  const segments: string[] = [];
  for (const seg of `${contextPath.startsWith("/") ? "" : basePath}/${contextPath}`.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") segments.pop();
    else segments.push(seg);
  }
  return `/${segments.join("/")}`;
}

export function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  const opaque = etag.replace(/^W\//, "");
  for (const [tag] of header.matchAll(/(?:W\/)?"[^"]*"/g))
    if (tag.replace(/^W\//, "") === opaque) return true;
  return false;
}

export function mindNamesOf(who: { mindId?: string; mindSlug?: string }): {
  mindId?: string;
  mindSlug?: string;
} {
  return {
    // oxlint-disable-next-line iterate/simple-truthiness-check -- a missing name must be a missing key, as the docstring says
    ...(who.mindId && { mindId: who.mindId }),
    // oxlint-disable-next-line iterate/simple-truthiness-check -- as the line above
    ...(who.mindSlug && { mindSlug: who.mindSlug }),
  };
}

export const LEND_CONNECTED = "events.iterate.com/gadgets/lend-connected";
export const LEND_ENDED = "events.iterate.com/gadgets/lend-ended";

export function gadgetKind(options: { gadget?: unknown } = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw codedError("INVALID_INPUT", "Expected registration options to be an object.");
  if (Object.hasOwn(options, "device"))
    throw codedError("INVALID_INPUT", "Unsupported registration. Supply a gadget kind.");
  return registrationKind(options.gadget);
}

export function registrationKind(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value))
    throw codedError("INVALID_INPUT", "Expected a lowercase registration kind of 1 to 32 characters");
  return value;
}

const PRESENTATION_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function gadgetPresentation(value: unknown, kind?: string): GadgetPresentation | undefined {
  if (value === undefined) return;
  if (!registrationKind(kind))
    throw codedError("INVALID_INPUT", "Presentation requires a gadget kind.");
  if (!isRecord(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw codedError("INVALID_INPUT", "Expected a plain gadget presentation object.");
  const copy: GadgetPresentation = {};
  for (const [key, field] of Object.entries(value)) {
    if (typeof field !== "string" || !field.trim() || /\p{Cc}/u.test(field))
      throw codedError("INVALID_INPUT", "Expected nonblank presentation text without control characters.");
    if (key === "title" || key === "icon") {
      if (field.length > (key === "title" ? 80 : 32))
        throw codedError("INVALID_INPUT", "Presentation title or icon too long.");
      copy[key] = field.trim();
    } else if (key === "detail") {
      if (field.length > 80 || !PRESENTATION_SEGMENT.test(field))
        throw codedError("INVALID_INPUT", "Expected a presentation detail view name.");
      copy.detail = field;
    } else if (key === "room") {
      if (field.length > 256 || !field.startsWith("/") ||
          (field !== "/" && !field.slice(1).split("/").every(segment => PRESENTATION_SEGMENT.test(segment))))
        throw codedError("INVALID_INPUT", "Expected an absolute presentation room path.");
      copy.room = field;
    } else throw codedError("INVALID_INPUT", "Unknown presentation field.");
  }
  return copy;
}

export function gadgetOfLend(path: string, rpcStubKey: string): string | null {
  if (path !== "/" || !/^itx(\.[a-zA-Z][a-zA-Z0-9]*)+$/.test(rpcStubKey)) return null;
  return `/gadgets/live/${rpcStubKey.slice("itx.".length)}`;
}

export const ITX_SILENCE = { checkEveryMs: 10_000, silentMs: 20_000, answerWithinMs: 10_000 } as const;

/** The close codes by which a page gives up a line it found dead, to dial another at once. The kernel ends that
 *  session as a dropped one: what it lent keeps its name for a dropped pager's grace, so the new line can lend it again. */
export const ITX_LINE_GIVEN_UP = { handshakeTimeout: 4001, probeUnanswered: 4003, rpcBroken: 4004 } as const;
export const isLineGivenUp = (code: number): boolean =>
  (Object.values(ITX_LINE_GIVEN_UP) as number[]).includes(code);
