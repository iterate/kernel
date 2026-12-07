import type { VaultAnswerKind } from "iterate/secret-placeholder";
import { z } from "zod";

export const ApprovalRule = z
  .object({
    methods: z
      .array(
        z.string().regex(/^[A-Za-z]+$/, "a method is a word, such as POST"),
      )
      .min(1, "name the methods that wait"),
    hosts: z
      .array(
        z
          .string()
          .regex(
            /^[A-Za-z0-9.-]+$/,
            "a host is a hostname, such as gmail.googleapis.com",
          ),
      )
      .min(1, "name the hosts that wait"),
    jsonStrings: z
      .array(
        z
          .string()
          .regex(
            /^[^\s,]{1,200}$/,
            "a string of the body is 1 to 200 characters with no space or comma, such as EmailSubmission/set",
          ),
      )
      .max(20, "name 20 strings of the body at most")
      .optional()
      .refine(
        (strings) => (strings || []).every((string) => comparable(string)),
        {
          error:
            "a string of the body has a letter, a digit or a sign that is seen",
        },
      ),
    freePaths: z
      .array(
        z
          .string()
          .regex(
            /^(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._~-]+)+\/?$/,
            "a path that never waits starts with /, in letters, digits and . _ ~ -: /jmap/upload/ for every path under it, /gmail/v1/users/me/drafts for that path alone",
          ),
      )
      .max(10, "name 10 paths that never wait at most")
      .optional(),
  })
  .strict()
  .transform(({ methods, hosts, jsonStrings, freePaths }) => ({
    methods: [...new Set(methods.map((method) => method.toUpperCase()))].sort(),
    hosts: [...new Set(hosts.map((host) => host.toLowerCase()))].sort(),
    ...(!!jsonStrings?.length && {
      jsonStrings: [...new Set(jsonStrings)].sort(),
    }),
    ...(!!freePaths?.length && { freePaths: [...new Set(freePaths)].sort() }),
  }));
export type ApprovalRule = z.infer<typeof ApprovalRule>;

export const METHOD_HEADERS = [
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
];

export function methodsOf(request: {
  method: string;
  headers: Headers;
}): string[] {
  const named = METHOD_HEADERS.flatMap(
    (header) => request.headers.get(header) || [],
  );
  return [request.method, ...named].map((method) =>
    method.trim().toUpperCase(),
  );
}

export function ruleNames(
  rule: ApprovalRule,
  method: string | string[],
  url: string,
): boolean {
  return (
    [method].flat().some((one) => rule.methods.includes(one.toUpperCase())) &&
    rule.hosts.includes(new URL(url).hostname) &&
    !pathIsFree(rule.freePaths, url)
  );
}

const frees = (free: string, pathname: string) =>
  free.endsWith("/") ? pathname.startsWith(free) : pathname === free;

// Only plain unescaped paths with no query can be freed; `%` could be decoded differently upstream.
function pathIsFree(
  freePaths: readonly string[] | undefined,
  url: string,
): boolean {
  if (!freePaths) return false;
  const { pathname, search } = new URL(url);
  if (search || !/^(?:\/[A-Za-z0-9._~-]+)+\/?$/.test(pathname)) return false;
  return freePaths.some((free) => frees(free, pathname));
}

export function ruleMatches(
  rule: ApprovalRule,
  method: string | string[],
  url: string,
  body: string | null,
): boolean {
  if (!ruleNames(rule, method, url)) return false;
  if (!rule.jsonStrings) return true;
  if (!body || !isJson(body)) return true;
  const named = rule.jsonStrings.map(comparable);
  // Scan raw JSON string literals rather than parsed object so duplicate keys cannot bypass the rule.
  for (const [written] of body.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    const string = comparable(String(JSON.parse(written)));
    if (named.some((name) => string.includes(name))) return true;
  }
  return false;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

const comparable = (string: string) =>
  string
    .replace(
      /\\u\{0*([0-9a-f]{1,6})\}|\\u([0-9a-f]{4})/gi,
      (written, braced, plain) => {
        const code = Number.parseInt(braced || plain, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : written;
      },
    )
    .normalize("NFKC")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .toLowerCase();

export async function bodyTextOf(request: {
  headers: Headers;
  clone(): { arrayBuffer(): Promise<ArrayBuffer> };
}): Promise<string | null> {
  if (Number(request.headers.get("content-length") || 0) > HELD_BODY_LIMIT)
    return null;
  const bytes = new Uint8Array(await request.clone().arrayBuffer());
  if (bytes.length > HELD_BODY_LIMIT) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

export function isTightening(
  before: ApprovalRule | null,
  after: ApprovalRule | null,
): boolean {
  if (!after) return false;
  if (!before) return true;
  const strings =
    !after.jsonStrings ||
    Boolean(
      before.jsonStrings?.every((was) =>
        after.jsonStrings?.some((now) =>
          comparable(was).includes(comparable(now)),
        ),
      ),
    );
  const paths = (after.freePaths || []).every((now) =>
    before.freePaths?.some((was) => frees(was, now)),
  );
  return (
    before.methods.every((method) => after.methods.includes(method)) &&
    before.hosts.every((host) => after.hosts.includes(host)) &&
    strings &&
    paths
  );
}

export const HELD_BODY_LIMIT = 1024 * 1024;

const HOP_HEADER =
  /^(?:cf-|x-iterate-|x-itx-)|^(?:traceparent|tracestate|content-length)$/;

export type HeldRequest = {
  method: string;
  url: string;
  headers: [string, string][];
  body: string;
  fills?: HeldFills;
};
export type HeldFills = { fields: string[]; version: number };

export function requestText(request: {
  method: string;
  url: string;
  headers: Headers;
  body: string;
  fills?: HeldFills;
}): string {
  const headers = [...request.headers]
    .filter(([name]) => !HOP_HEADER.test(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify({
    method: request.method.toUpperCase(),
    url: request.url,
    headers,
    body: request.body,
    fills: request.fills,
  } satisfies HeldRequest);
}

export function heldOfText(text: string) {
  const { headers, ...held } = HeldText.parse(JSON.parse(text));
  return { ...held, headers: new Headers(headers) };
}

export const fillsOfText = (text: string): HeldFills | undefined =>
  heldOfText(text).fills;

const HeldText = z.object({
  method: z.string(),
  url: z.string(),
  headers: z.array(z.tuple([z.string(), z.string()])),
  fills: z
    .object({ fields: z.array(z.string()), version: z.number() })
    .optional(),
});

export function requestOfText(text: string): Request {
  const held = JSON.parse(text) as HeldRequest;
  const bodyless = held.method === "GET" || held.method === "HEAD";
  return new Request(held.url, {
    method: held.method,
    headers: held.headers,
    ...(!bodyless && held.body && { body: held.body }),
  });
}

export class HeldAnswer extends Error {
  readonly status: number;
  readonly kind: VaultAnswerKind;
  constructor(status: number, kind: VaultAnswerKind, message: string) {
    super(message);
    this.status = status;
    this.kind = kind;
  }
}
