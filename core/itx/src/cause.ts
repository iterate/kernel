import {
  codedError,
  errorCode,
  ITERATE_CAUSE_HEADER,
  ITX_OWN_HEADER,
  oneStepDeeper,
} from "iterate/lib";
import * as v from "valibot";

export type Cause = {
  chain: string;
  depth: number;
  at?: number;
  parent?: string;
  hops?: number;
  writeKey?: string;
  onBehalfOf?: string;
  trace?: string;
};

const LOOP_DEPTH_LIMIT = 16;
const MAX_CONTEXT_HOPS = 16;
export function newChain(origin: string): Cause {
  const nonce = Math.random().toString(36).slice(2, 7);
  return {
    chain: `${new Date().toISOString()} with ${origin.slice(0, 200).replace(/[^\x20-\x7e]/g, "?")} ~${nonce}`,
    depth: 0,
    at: Date.now(),
  };
}

export function causeOfOwnRequest(headers: Headers, host: string): Cause | undefined {
  if (headers.get(ITX_OWN_HEADER) !== "1") return undefined;
  const written = headers.get(ITERATE_CAUSE_HEADER);
  if (!written || written.length > OWN_MARK_LENGTH_LIMIT) return undefined;
  let fields: unknown;
  try {
    fields = JSON.parse(written);
  } catch {
    return undefined;
  }
  const mark = parseCause(fields);
  if (!mark?.chain) return undefined;
  const { to } = fields as { to?: unknown };
  if (typeof to !== "string" || sameHost(to) !== sameHost(host)) return undefined;
  const { chain, parent } = mark;
  const now = Date.now();
  return oneStepDeeper({
    chain,
    depth: Math.min(mark.depth, LOOP_DEPTH_LIMIT + 1),
    at: Math.min(mark.at ?? now, now),
    parent: parent && PRINTABLE_ASCII.test(parent) ? parent : undefined,
  });
}

const OWN_MARK_LENGTH_LIMIT = 4096;

export function deepestCause(causes: readonly (Cause | undefined)[]): Cause | undefined {
  let deepest: Cause | undefined;
  for (const cause of causes)
    if (cause && (!deepest || cause.depth > deepest.depth)) deepest = cause;
  return deepest;
}

export function causeOfDelivery(
  events: readonly {
    type?: string;
    path?: string;
    offset?: number;
    source?: { cause?: Cause };
  }[],
): Cause {
  const depthOf = (event?: (typeof events)[number]) => event?.source?.cause?.depth ?? -1;
  const kernelRecord = (event?: (typeof events)[number]) =>
    Boolean(event?.type?.startsWith("events.iterate.com/itx/"));
  let deepest = events[0];
  for (const event of events)
    if (
      depthOf(event) > depthOf(deepest) ||
      (depthOf(event) === depthOf(deepest) && kernelRecord(deepest) && !kernelRecord(event))
    )
      deepest = event;
  const cause = deepest?.source?.cause || newChain("an event that names no cause");
  const parent =
    deepest?.path && deepest.offset ? `${deepest.path}@${deepest.offset}` : cause.parent;
  const { depth, at } = oneStepDeeper(cause);
  return { chain: cause.chain, depth, at, parent };
}

export function causeOfFiring(
  row: { key: string; when: object; source?: { cause?: Cause } },
  path: string,
  eventAt: (offset: number) => { source?: { schedule?: { key?: unknown } } } | undefined,
): Cause | undefined {
  const cause = row.source?.cause;
  if (!("continues" in row.when)) return cause;
  const offset = offsetOn(path, cause?.parent);
  if (!cause || offset === undefined) return cause;
  if (eventAt(offset)?.source?.schedule?.key !== row.key) return cause;
  return { ...cause, depth: Math.max(0, cause.depth - 1) };
}

export function causeOfOwnReaction(
  cause: Cause,
  path: string,
  eventAt: (offset: number) => { source?: { cause?: Cause } } | undefined,
): Cause {
  const offset = offsetOn(path, cause.parent);
  if (offset === undefined) return cause;
  const arrived = eventAt(offset)?.source?.cause;
  if (!arrived || cause.depth <= arrived.depth || offsetOn(path, arrived.parent) !== undefined)
    return cause;
  return { ...cause, depth: cause.depth - 1 };
}

function offsetOn(path: string, parent: string | undefined): number | undefined {
  if (!parent) return undefined;
  const split = parent.lastIndexOf("@");
  const offset = Number(parent.slice(split + 1));
  return parent.slice(0, split) === path && Number.isSafeInteger(offset) && offset >= 1
    ? offset
    : undefined;
}

// No `parent` key without one, so an event reads the same live as stored.
export function storedCause({ chain, depth, at, parent }: Cause): Cause {
  const stored: Cause = { chain, depth };
  if (at !== undefined) stored.at = at;
  if (parent) stored.parent = parent;
  return stored;
}

export function refuseActPastLimit(cause: Cause | undefined, act: string): void {
  if (cause && cause.depth > LOOP_DEPTH_LIMIT)
    throw codedError(
      "LOOP_LIMIT",
      `${act} refused: it is ${cause.depth} steps into a chain of reactions that began ${cause.chain}${cause.writeKey ? `, handed on by the row "${cause.writeKey.split(":")[0]}"` : ""}. Past ${LOOP_DEPTH_LIMIT} steps, code that reacts to other code may read but not act — something here reacts to its own output`,
      { chain: cause.chain, depth: cause.depth } satisfies Refusal,
    );
}

type Refusal = { chain: string; depth: number; recorded?: true };

export function recordRefusal(
  error: unknown,
  record: (cause: Cause, message: string) => void,
): void {
  if (errorCode(error) !== "LOOP_LIMIT") return;
  const refusal = (error as { data?: Refusal }).data;
  if (!refusal?.chain || refusal.recorded) return;
  record(
    { chain: refusal.chain, depth: refusal.depth },
    error instanceof Error ? error.message : String(error),
  );
  refusal.recorded = true;
}

export function crossingOneMore(cause: Cause, into: string, contexts = 1): Cause {
  const hops = (cause.hops ?? 0) + contexts;
  if (hops > MAX_CONTEXT_HOPS)
    throw new Error(
      `${into} refused: one call crossed more than ${MAX_CONTEXT_HOPS} contexts in the chain that began ${cause.chain} — rules, rows or requests that lead back into each other`,
    );
  return { ...cause, hops };
}

export function causeHeader({ chain, depth, at, hops, parent, trace }: Cause, to?: string): string {
  return JSON.stringify({
    chain,
    depth,
    at,
    hops: hops ?? 0,
    ...(parent && PRINTABLE_ASCII.test(parent) && { parent }),
    ...(trace && { trace }),
    to,
  });
}

const sameHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

export function requestCausedBy(request: Request, cause: Cause): Request {
  const headers = new Headers(request.headers);
  headers.set(ITERATE_CAUSE_HEADER, causeHeader(cause));
  return new Request(request, { headers });
}

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const CauseCount = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(Number.MAX_SAFE_INTEGER));
const WrittenCause = v.object({
  chain: v.pipe(v.string(), v.maxLength(512), v.regex(PRINTABLE_ASCII)),
  depth: CauseCount,
  at: v.fallback(v.optional(CauseCount), undefined),
  parent: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(512))), undefined),
  hops: v.nullish(CauseCount),
  writeKey: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(512))), undefined),
  onBehalfOf: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(4096))), undefined),
  trace: v.fallback(v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/))), undefined),
});

export function parseCause(value: unknown): Cause | undefined {
  const mark = typeof value === "string";
  let fields = value;
  if (mark)
    try {
      fields = JSON.parse(value);
    } catch {
      return undefined;
    }
  const written = v.safeParse(WrittenCause, fields);
  if (!written.success) return undefined;
  const { chain, depth, at, parent, hops, writeKey, onBehalfOf, trace } = written.output;
  return {
    chain,
    depth,
    at,
    parent,
    hops: hops || 0,
    ...(trace && { trace }),
    ...(!mark && writeKey && { writeKey }),
    ...(!mark && onBehalfOf && { onBehalfOf }),
  };
}

const sdkCarrier = () =>
  (globalThis as Record<symbol, SdkCarrier | undefined>)[Symbol.for("iterate.cause")];
type SdkCarrier = { run<T>(cause: unknown, code: () => T): T; current(): unknown };

export function runningCause(): Cause | undefined {
  return parseCause(sdkCarrier()?.current());
}

export function runningUnder<T>(cause: Cause | undefined, work: () => T): T {
  const carrier = sdkCarrier();
  return carrier ? carrier.run(cause, work) : work();
}
