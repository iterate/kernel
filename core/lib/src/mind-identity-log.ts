import * as v from "valibot";
import {
  IdentityHash,
  IdentityHostname,
  IdentityRecord,
  type IdentityState,
  identityStateFrom,
  nextIdentity,
} from "./mind-identity.ts";
import { STACK_KEY_PATH } from "./signed.ts";

export const MIND_IDENTITY_PATH = "/.well-known/iterate";

export const SIGNED_RECORD_MAX_BYTES = 256 * 1024;

export const LOG_PAGE_BYTES = 512 * 1024;

export const IdentityRecordAccepted = v.object({
  mind: IdentityHash,
  hash: IdentityHash,
  record: v.string(),
  signatures: v.array(v.object({ key: v.string(), sig: v.string() })),
  signedBy: v.array(
    v.object({
      key: v.string(),
      label: v.string(),
      algorithm: v.picklist(["ML-DSA-65", "Ed25519", "P-256"]),
      signs: v.picklist(["raw", "sshsig"]),
      userVerified: v.optional(v.boolean()),
    }),
  ),
});
export type IdentityRecordAccepted = v.InferOutput<typeof IdentityRecordAccepted>;

export const IdentityRecordRefused = v.object({
  mind: IdentityHash,
  hash: v.optional(IdentityHash),
  reason: v.string(),
  message: v.string(),
  record: v.optional(v.string()),
  signatures: v.optional(IdentityRecordAccepted.entries.signatures),
});
export type IdentityRecordRefused = v.InferOutput<typeof IdentityRecordRefused>;

export const ReducedIdentity = v.object({
  head: IdentityHash,
  position: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  current: IdentityRecord,
  refused: v.nullable(v.object({ offset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)), reason: v.string() })),
});
export type ReducedIdentity = v.InferOutput<typeof ReducedIdentity>;

export const ReducedIdentities = v.record(v.string(), ReducedIdentity);
export type ReducedIdentities = v.InferOutput<typeof ReducedIdentities>;

export const identityOfMind = (identities: ReducedIdentities, mind: string) =>
  (Object.hasOwn(identities, mind) && identities[mind]) || null;

export function identitiesAfterAccepted(
  identities: ReducedIdentities,
  accepted: IdentityRecordAccepted,
): ReducedIdentities | undefined {
  const record = recordOf(accepted.record);
  if (!record) return undefined;
  const log = identityOfMind(identities, accepted.mind);
  if (!log) {
    if (record.prev || accepted.hash !== accepted.mind) return undefined;
    return {
      ...identities,
      [accepted.mind]: { head: accepted.hash, position: 1, current: record, refused: null },
    };
  }
  if (record.prev !== log.head) return undefined;
  return {
    ...identities,
    [accepted.mind]: { ...log, head: accepted.hash, position: log.position + 1, current: record },
  };
}

export function identitiesAfterRefused(
  identities: ReducedIdentities,
  refused: IdentityRecordRefused,
  offset: number,
): ReducedIdentities | undefined {
  const log = identityOfMind(identities, refused.mind);
  if (!log) return undefined;
  return {
    ...identities,
    [refused.mind]: { ...log, refused: { offset, reason: refused.reason } },
  };
}

function recordOf(text: string): IdentityRecord | null {
  const read = v.safeParse(IdentityRecord, jsonOf(text));
  if (!read.success) return null;
  return read.output;
}

const PublishedLogAsRead = v.object({
  version: v.literal(1),
  mind: IdentityHash,
  head: v.nullable(IdentityHash),
  records: v.pipe(v.array(v.unknown()), v.maxLength(64)),
});
export type PublishedLog = {
  version: 1;
  mind: string;
  head: string | null;
  records: { record: string; signatures: { key: string; sig: string }[] }[];
};

export type PublishedMind = Extract<IdentityState, { head: string }>;

const LOG_MAX_PAGES = 64;

const published = new Map<string, { until: number; answer: PublishedMind | { why: string } }>();

export function publishedMindOf(
  hostname: string,
  fetcher: (request: Request) => Promise<Response>,
  from?: PublishedMind,
): Promise<PublishedMind | { why: string }> {
  if (!v.safeParse(IdentityHostname, hostname).success)
    return Promise.resolve({ why: "a mind is read at a lowercase DNS hostname, and nothing more" });
  const start = from && identityStateFrom(from);
  if (from && !start?.head)
    return Promise.resolve({ why: "the state to read on from is no state of a log with a record" });
  const name = `${hostname} ${start?.expected || ""} ${start?.head || ""}`;
  const kept = published.get(name);
  if (kept && kept.until > Date.now()) return Promise.resolve(kept.answer);
  const url = `https://${hostname}${MIND_IDENTITY_PATH}`;
  const deadline = deadlineIn(5_000);
  let fetcherFailed = false;
  return readLog({
    url,
    hostname,
    from: start?.head ? start : undefined,
    deadline,
    fetcher: (request) =>
      fetcher(request).catch((error: unknown) => {
        fetcherFailed = true;
        throw error;
      }),
  })
    .then(frozen, (error: unknown) => ({ why: `${url}: ${String(error).slice(0, 200)}` }))
    .then((answer) => {
      const now = Date.now();
      const first = published.get(name);
      if (fetcherFailed || (first && first.until > now)) return answer;
      const oldest = published.size >= 1_000 ? published.keys().next().value : undefined;
      if (oldest) published.delete(oldest);
      published.set(name, { until: now + 60_000, answer });
      return answer;
    })
    .finally(deadline.clear);
}

async function readLog({
  url,
  hostname,
  from,
  deadline,
  fetcher,
}: {
  url: string;
  hostname: string;
  from: PublishedMind | undefined;
  deadline: Deadline;
  fetcher: (request: Request) => Promise<Response>;
}): Promise<PublishedMind | { why: string }> {
  const late = { why: `${url} was not read in five seconds` };
  let state: IdentityState | undefined = from;
  for (let page = 0; page < LOG_MAX_PAGES; page++) {
    if (deadline.passed()) return late;
    const pageUrl = state?.head ? `${url}?after=${state.head}` : url;
    const asked = fetcher(new Request(pageUrl, { redirect: "manual" }));
    const answer = await Promise.race([asked, deadline.expiry]);
    if (!answer) {
      void asked.then((unread) => unread.body?.cancel()).catch(() => {});
      return late;
    }
    const text = answer.ok
      ? await textWithin(answer, LOG_PAGE_BYTES + SIGNED_RECORD_MAX_BYTES, deadline.expiry)
      : null;
    await answer.body?.cancel().catch(() => {});
    if (deadline.passed()) return late;
    const log = v.safeParse(PublishedLogAsRead, text ? jsonOf(text) : null);
    if (!log.success) return { why: `${pageUrl} answered ${answer.status} with no identity log` };
    const { mind, head, records } = log.output;
    state ||= { expected: mind, head: null, position: 0, current: null };
    if (mind !== state.expected) return { why: `${pageUrl} is the log of another mind` };
    if (!head) return { why: `${url} has no record yet` };
    if (records.length === 0 && state.head !== head)
      return { why: `${pageUrl} ends before the head that it names` };
    for (const signed of records) {
      if (deadline.passed()) return late;
      const next = await nextIdentity(state, signed);
      if ("reason" in next)
        return { why: `${pageUrl} has a record that does not continue its log: ${next.reason}` };
      if ("known" in next) return { why: `${pageUrl} repeats a record that the reader has` };
      state = next.state;
    }
    if (state.head && state.head === head) {
      if (!state.current.hostnames.includes(hostname))
        return { why: `the log at ${url} does not list ${hostname}` };
      return state;
    }
  }
  return { why: `${url} has more than ${LOG_MAX_PAGES} pages` };
}

function frozen<Value>(value: Value): Value {
  if (typeof value !== "object" || !value || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const part of Object.values(value)) frozen(part);
  return value;
}

export type Deadline = { passed: () => boolean; expiry: Promise<undefined>; clear: () => void };

export function deadlineIn(ms: number): Deadline {
  let passed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      passed = true;
      resolve(undefined);
    }, ms);
  });
  return {
    passed: () => passed,
    expiry,
    clear: () => {
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

export async function textWithin(
  sent: Pick<Response, "headers" | "body">,
  limit: number,
  expiry: Promise<undefined>,
): Promise<string | null> {
  if (Number(sent.headers.get("content-length") || 0) > limit) return null;
  if (!sent.body) return "";
  const reader = sent.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), expiry]);
      if (!next) return null;
      if (next.done) break;
      const chunk = next.value as Uint8Array;
      size += chunk.byteLength;
      if (size > limit) return null;
      chunks.push(chunk);
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function reservedPathOf(
  pathname: string,
): { path: typeof MIND_IDENTITY_PATH | typeof STACK_KEY_PATH; exact: boolean } | null {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
  }
  const plain = decoded.toLowerCase().replace(/\/+/g, "/").replace(/\/$/, "");
  for (const path of [MIND_IDENTITY_PATH, STACK_KEY_PATH] as const)
    if (plain === path) return { path, exact: pathname === path };
  return null;
}
