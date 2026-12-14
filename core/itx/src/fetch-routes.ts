import * as v from "valibot";
import { normalizedItxExpression, type ItxExpression } from "iterate/expression";

const FetchRouteName = v.pipe(
  v.string(),
  v.regex(
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/,
    "a fetch route name is a DNS label: lowercase letters, digits and inner hyphens, at most 63",
  ),
);

const UrlPatternInit = v.pipe(
  v.strictObject({
    protocol: v.optional(v.string()),
    username: v.optional(v.string()),
    password: v.optional(v.string()),
    hostname: v.optional(v.string()),
    port: v.optional(v.string()),
    pathname: v.optional(v.string()),
    search: v.optional(v.string()),
    hash: v.optional(v.string()),
    baseURL: v.optional(v.string()),
  }),
  v.check((init) => {
    try {
      new URLPattern(init);
      return true;
    } catch {
      return false;
    }
  }, "url is not a URLPattern"),
);

function namesACondition({ url, headers }: { url?: object; headers?: object }): boolean {
  return Object.keys(url || {}).length > 0 || Object.keys(headers || {}).length > 0;
}

const FetchRouteRequestMatcher = v.pipe(
  v.strictObject({
    url: v.optional(UrlPatternInit),
    headers: v.optional(v.record(v.pipe(v.string(), v.minLength(1)), v.string())),
  }),
  v.check(
    (request) => namesACondition(request),
    "a requestMatcher names a url field or a header: an empty one is no route",
  ),
);
type FetchRouteRequestMatcher = v.InferOutput<typeof FetchRouteRequestMatcher>;

const FetchRouteAuthRequirement = v.strictObject({
  visitors: v.literal("mind-members"),
});

const FetchRouteTarget = v.pipe(
  v.custom<ItxExpression>((value) => {
    try {
      normalizedItxExpression(value as ItxExpression);
      return Array.isArray(value);
    } catch {
      return false;
    }
  }, "target is an itx expression (the array half)"),
  v.check(
    (target) => target.every((step) => (Array.isArray(step) ? step[0] : step) !== "builtins"),
    "target has no builtins step: it runs as the config worker's call",
  ),
  v.check(
    (target) => /^[\x20-\x7e]*$/.test(JSON.stringify(target)),
    "target is ASCII: it travels in the x-itx-expression header",
  ),
  v.check((target) => {
    const lastStep = target.at(-1);
    return !Array.isArray(lastStep) || lastStep[0] !== "fetch" || lastStep.length === 1;
  }, "target's fetch takes no args: the request is its one"),
);

export const FetchRouteConfiguredPayload = v.pipe(
  v.strictObject({
    fetchRouteName: FetchRouteName,
    requestMatcher: v.nullable(FetchRouteRequestMatcher),
    target: v.optional(FetchRouteTarget),
    authRequirement: v.optional(v.nullable(FetchRouteAuthRequirement)),
    priority: v.optional(v.pipe(v.number(), v.safeInteger())),
  }),
  v.check(
    (payload) => !payload.requestMatcher || Boolean(payload.target),
    "a route with a requestMatcher names its target",
  ),
);

export type FetchRouteTable = Record<
  string,
  {
    requestMatcher: FetchRouteRequestMatcher;
    target: ItxExpression;
    authRequirement: v.InferOutput<typeof FetchRouteAuthRequirement> | null;
    priority: number;
    configuredOffset: number;
  }
>;

export type FetchRoute = FetchRouteTable[string] & { fetchRouteName: string };

export function reduceFetchRouteConfigured(
  table: FetchRouteTable,
  event: { offset: number; payload?: unknown },
  writable: (table: FetchRouteTable) => FetchRouteTable = (table) => ({ ...table }),
): FetchRouteTable | undefined {
  const parsed = v.safeParse(FetchRouteConfiguredPayload, event.payload);
  if (!parsed.success) return undefined;
  const { fetchRouteName, requestMatcher, target, authRequirement, priority } = parsed.output;
  if (!requestMatcher && !Object.hasOwn(table, fetchRouteName)) return undefined;
  const next = writable(table);
  // A DNS label is never `__proto__`: an assignment makes an own key, `constructor` included.
  if (!requestMatcher) delete next[fetchRouteName];
  else
    next[fetchRouteName] = {
      requestMatcher,
      target: target!,
      authRequirement: authRequirement || null,
      priority: priority || 0,
      configuredOffset: event.offset,
    };
  return next;
}

export function matchFetchRoute(
  table: FetchRouteTable,
  request: { url: string; headers: Headers },
): FetchRoute | null {
  const ordered = Object.entries(table).sort(
    ([nameA, routeA], [nameB, routeB]) =>
      routeB.priority - routeA.priority || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0),
  );
  for (const [fetchRouteName, route] of ordered)
    if (requestMatcherHolds(route.requestMatcher, request)) return { fetchRouteName, ...route };
  return null;
}

function requestMatcherHolds(
  requestMatcher: FetchRouteRequestMatcher,
  request: { url: string; headers: Headers },
): boolean {
  // Fails closed on a table that this reduce did not write (a checkpoint of another version).
  if (!namesACondition(requestMatcher)) return false;
  const { url, headers } = requestMatcher;
  if (url && !new URLPattern(url).test(request.url)) return false;
  for (const [name, value] of Object.entries(headers || {}))
    if (request.headers.get(name) !== value) return false;
  return true;
}
