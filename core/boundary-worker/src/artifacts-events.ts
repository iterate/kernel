import { z } from "zod";
import type { CloudflareEventRow } from "./cloudflare-events.ts";

const MAX_COMMITS = 50;
const ZERO_OID = "0".repeat(40);
const Text = z.string().nullable().catch(null);
const Person = z.object({ name: z.string(), email: z.string() }).nullable().catch(null);
const Commit = z.object({
  id: z.string(),
  message: z.string().catch(""),
  messageTruncated: z.boolean().catch(false),
  timestamp: Text,
  author: Person,
  committer: Person,
  parents: z.array(z.string()).catch([]),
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

const RepoEvent = z.object({
  type: z.enum([
    "cf.artifacts.repo.pushed",
    "cf.artifacts.repo.cloned",
    "cf.artifacts.repo.fetched",
    "cf.artifacts.repo.token.created",
    "cf.artifacts.repo.token.revoked",
  ]),
  source: z.object({ namespace: z.string(), repoName: z.string() }),
  payload: z
    .object({
      ref: Text,
      before: Text,
      after: Text,
      commits: z.array(z.unknown()).catch([]),
      totalCommitsCount: z.number().nullable().catch(null),
      commitsTruncated: z.boolean().nullable().catch(null),
      tokenId: Text,
      scope: Text,
      expiresAt: Text,
    })
    .catch(EMPTY_PAYLOAD),
  metadata: z.object({ eventTimestamp: Text }).catch({ eventTimestamp: null }),
});

// Inverse of repoArtifactName (`--` joins segments): `---` is ambiguous (`/a-/b` vs `/a/-b`).
function repoPathOf(repoName: string): string | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repoName) || repoName.includes("---")) return null;
  const segments = repoName.split("--");
  if (segments.some((segment) => segment === "")) return null;
  return `/${segments.join("/")}`;
}

export const artifactsRows: Record<string, CloudflareEventRow> = Object.fromEntries(
  RepoEvent.shape.type.options.map((type) => [type, artifactsRow]),
);

function artifactsRow(body: unknown): ReturnType<CloudflareEventRow> {
  const parsed = RepoEvent.safeParse(body);
  if (!parsed.success) return null;
  const { type, source, payload, metadata } = parsed.data;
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

function pushedPayload(payload: z.infer<typeof RepoEvent>["payload"]) {
  const commits = payload.commits.flatMap((each) => {
    const parsed = Commit.safeParse(each);
    if (!parsed.success) return [];
    const { messageTruncated, ...commit } = parsed.data;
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
