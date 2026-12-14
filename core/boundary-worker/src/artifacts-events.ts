import * as v from "valibot";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

const MAX_COMMITS = 50;
const ZERO_OID = "0".repeat(40);
const Text = v.fallback(v.nullable(v.string()), null);
const Person = v.fallback(v.nullable(v.object({ name: v.string(), email: v.string() })), null);
const Commit = v.object({
  id: v.string(),
  message: v.fallback(v.string(), ""),
  messageTruncated: v.fallback(v.boolean(), false),
  timestamp: Text,
  author: Person,
  committer: Person,
  parents: v.fallback(v.array(v.string()), () => []),
});

const EMPTY_PAYLOAD = {
  ref: null,
  before: null,
  after: null,
  commits: [] as unknown[],
  totalCommitsCount: null,
  commitsTruncated: null,
  tokenId: null,
  scope: null,
  expiresAt: null,
};

const RepoEvent = v.object({
  type: v.picklist([
    "cf.artifacts.repo.pushed",
    "cf.artifacts.repo.cloned",
    "cf.artifacts.repo.fetched",
    "cf.artifacts.repo.token.created",
    "cf.artifacts.repo.token.revoked",
  ]),
  source: v.object({ namespace: v.string(), repoName: v.string() }),
  payload: v.fallback(
    v.object({
      ref: Text,
      before: Text,
      after: Text,
      commits: v.fallback(v.array(v.unknown()), () => []),
      totalCommitsCount: v.fallback(v.nullable(v.pipe(v.number(), v.finite())), null),
      commitsTruncated: v.fallback(v.nullable(v.boolean()), null),
      tokenId: Text,
      scope: Text,
      expiresAt: Text,
    }),
    EMPTY_PAYLOAD,
  ),
  metadata: v.fallback(v.object({ eventTimestamp: Text }), () => ({ eventTimestamp: null })),
});

// Inverse of repoArtifactName (`--` joins segments): `---` is ambiguous (`/a-/b` vs `/a/-b`).
function repoPathOf(repoName: string): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repoName) || repoName.includes("---")) return null;
  const segments = repoName.split("--");
  if (segments.some((segment) => segment === "")) return null;
  return `/${segments.join("/")}`;
}

export const artifactsRows: Record<string, CloudflareEventRow> = Object.fromEntries(
  RepoEvent.entries.type.options.map((type) => [type, artifactsRow]),
);

function artifactsRow(body: unknown): ReturnType<CloudflareEventRow> {
  const parsed = v.safeParse(RepoEvent, body);
  if (!parsed.success) return null;
  const { type, source, payload, metadata } = parsed.output;
  // Ignore read tokens: the mind's own reads mint several per minute.
  if (type === "cf.artifacts.repo.token.created" && payload.scope !== "write") return null;
  const path = repoPathOf(source.repoName);
  if (!path) return null;
  const at = metadata.eventTimestamp;
  const { ref, before, after, tokenId } = payload;
  const fact = {
    "cf.artifacts.repo.pushed": {
      name: "repo/pushed",
      unique: at ? `${at}:${ref}:${after}` : after && `${ref}:${before}:${after}`,
      payload: pushedPayload(payload),
    },
    "cf.artifacts.repo.cloned": { name: "repo/cloned", unique: at, payload: {} },
    "cf.artifacts.repo.fetched": { name: "repo/fetched", unique: at, payload: {} },
    "cf.artifacts.repo.token.created": {
      name: "repo/token-created",
      unique: at || tokenId,
      payload: { tokenId, scope: payload.scope, expiresAt: payload.expiresAt },
    },
    "cf.artifacts.repo.token.revoked": {
      name: "repo/token-revoked",
      unique: at || tokenId,
      payload: { tokenId },
    },
  }[type];
  if (!fact.unique) return null;
  return {
    path,
    event: {
      type: `events.iterate.com/${fact.name}`,
      idempotencyKey: `${fact.name}:${source.namespace}/${source.repoName}:${fact.unique}`,
      payload: fact.payload,
    },
  };
}

function pushedPayload(payload: v.InferOutput<typeof RepoEvent>["payload"]) {
  const commits = payload.commits.flatMap((each) => {
    const parsed = v.safeParse(Commit, each);
    if (!parsed.success) return [];
    const { messageTruncated, ...commit } = parsed.output;
    return [messageTruncated ? { ...commit, messageTruncated } : commit];
  });
  const truncated = payload.commitsTruncated || commits.length > MAX_COMMITS;
  const forced = forcedOf(payload.before, payload.after, commits, truncated);
  return {
    ref: payload.ref,
    before: payload.before,
    after: payload.after,
    commits: commits.slice(0, MAX_COMMITS),
    totalCommitsCount: payload.totalCommitsCount,
    commitsTruncated: truncated,
    forced,
    ...(forced && { leftBehind: payload.before }),
  };
}

function forcedOf(
  before: string | null,
  after: string | null,
  commits: { parents: string[] }[],
  truncated: boolean,
): boolean | null {
  if (!before || !after || before === ZERO_OID || after === ZERO_OID || before === after)
    return false;
  if (commits.some((commit) => commit.parents.includes(before))) return false;
  return truncated ? null : true;
}
