import { env } from "cloudflare:workers";
import { StreamProcessorDurableObject } from "iterate/stream/target";
import type { ItxEntrypointService } from "iterate/sdk";
import {
  contextAt,
  runningCause,
  sha256Hex,
  signClaims,
  verifyClaims,
  type Caller,
  type ItxEntrypointScope,
} from "core-itx";
import { codedError, errorCode } from "iterate/lib";
import { isOwnerEmail, type MindConfig } from "iterate/mind-config";
import { MindRepos, mindWorkerConfigOf, RepoPath } from "../config.ts";
import {
  mergedTree,
  oneAtATime,
  treeKeyOf,
  type SourceFiles,
  type TreeCommits,
} from "iterate/publication-check";
import type { MindState } from "./contract.ts";
import { asksForPublication, MindProcessor } from "./processor.ts";
import {
  assertConfigReposRow,
  BOOTSTRAP_COMMIT_PREFIX,
  configPointer,
  repoCall,
  type AdmittedTree,
  type BootstrapFromOriginsResult,
  type MindPublisher,
} from "./publication.ts";
import {
  admittedElsewhere,
  admittedFilesElsewhere,
  admittedFromOriginsElsewhere,
  type ModuleResolutionService,
} from "./resolution.ts";
import * as v from "valibot";

const TreeAsked = v.object({
  commits: v.record(v.string(), v.pipe(v.string(), v.minLength(1))),
  entry: MindRepos.entries.entry,
});

const SourceFile = v.union([v.string(), v.object({ base64: v.string() })]);
export const BootstrapTreeAsked = v.object({
  commits: v.record(RepoPath, v.pipe(v.string(), v.minLength(1))),
  entry: MindRepos.entries.entry,
  files: v.record(v.pipe(v.string(), v.minLength(1)), SourceFile),
});
export type BootstrapTreeAsked = v.InferOutput<typeof BootstrapTreeAsked>;

const BOOTSTRAP_PURPOSE = "mind/publish-bootstrap-tree";
const BOOTSTRAP_AUTH_TTL_MS = 60_000;
const BootstrapAuthClaims = v.object({
  purpose: v.literal(BOOTSTRAP_PURPOSE),
  digest: v.pipe(v.string(), v.minLength(1)),
  exp: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
});
export const FORBIDDEN_BOOTSTRAP =
  "mind.publishBootstrapTree: only the platform or an authenticated owner may publish a bootstrap tree";

export function isPlatformOrOwner(
  caller: Pick<Caller, "platform" | "signer" | "principal" | "app" | "runsRow" | "grant" | "via" | "memberEndsAt" | "memberRequest">,
  config: Pick<MindConfig, "ownerEmails" | "ownerEmailPatterns">,
): boolean {
  if (caller.platform && !caller.signer && !caller.app && !caller.runsRow) return true;
  if (
    caller.signer ||
    caller.app ||
    caller.runsRow ||
    caller.via ||
    caller.memberEndsAt !== undefined ||
    caller.memberRequest ||
    caller.grant?.startsWith("key:")
  )
    return false;
  return Boolean(caller.principal?.email && isOwnerEmail(config, caller.principal.email));
}

export { BOOTSTRAP_COMMIT_PREFIX };

export const filesDigest = (files: SourceFiles) =>
  sha256Hex(
    JSON.stringify(
      Object.keys(files)
        .sort()
        .map((file) => [file, files[file]]),
    ),
  );

const bootstrapTreeDigest = (asked: BootstrapTreeAsked) =>
  sha256Hex(
    JSON.stringify([
      Object.keys(asked.commits)
        .sort()
        .map((repo) => [repo, asked.commits[repo]]),
      [asked.entry.repo, asked.entry.module],
      Object.keys(asked.files)
        .sort()
        .map((file) => [file, asked.files[file]]),
    ]),
  );

const BOOTSTRAP_RECENT_KEY = "bootstrap-tree-recent";
const KEEP_BOOTSTRAP_TREES = 3;

export const bootstrapTreeKey = async (commits: TreeCommits, entry: MindRepos["entry"]) =>
  `bootstrap-tree/${await sha256Hex(JSON.stringify([treeKeyOf(commits), entry]))}`;

export async function keepBootstrapTree(
  kv: KVNamespace,
  commits: TreeCommits,
  entry: MindRepos["entry"],
  files: SourceFiles,
): Promise<void> {
  const key = await bootstrapTreeKey(commits, entry);
  const [, prevRaw] = await Promise.all([
    kv.put(key, JSON.stringify(files)),
    kv.get<string[]>(BOOTSTRAP_RECENT_KEY, "json").catch(() => null),
  ]);
  try {
    const prev = prevRaw ?? [];
    const next = [key, ...prev.filter((k) => k !== key)];
    const drop = next.slice(KEEP_BOOTSTRAP_TREES);
    await Promise.all([
      kv.put(BOOTSTRAP_RECENT_KEY, JSON.stringify(next.slice(0, KEEP_BOOTSTRAP_TREES))),
      ...drop.map((stale) => kv.delete(stale)),
    ]);
  } catch {
    // Best-effort pruning of older bootstrap snapshots
  }
}

export async function authorizeBootstrapTree(
  asked: BootstrapTreeAsked,
  secret: string,
  now = Date.now(),
): Promise<string> {
  return signClaims(
    {
      purpose: BOOTSTRAP_PURPOSE,
      digest: await bootstrapTreeDigest(asked),
      exp: now + BOOTSTRAP_AUTH_TTL_MS,
    },
    secret,
  );
}

const CommitLanded = v.object({
  path: v.pipe(v.string(), v.minLength(1)),
  commitOid: v.pipe(v.string(), v.minLength(1)),
  key: v.pipe(v.string(), v.minLength(1)),
});

export class MindFacet extends StreamProcessorDurableObject<
  MindState,
  { ITX?: ItxEntrypointService },
  ItxEntrypointScope
> {
  processor = new MindProcessor(
    () => this.getItx(),
    () => this.#publisher(),
  );

  #oneTreeAtATime = oneAtATime();

  async tree(asked: unknown): Promise<SourceFiles> {
    const { commits, entry } = v.parse(TreeAsked, asked);
    const stored = await env.MIND_KV.get<SourceFiles>(
      await bootstrapTreeKey(commits, entry),
      "json",
    );
    if (stored) return stored;
    if (Object.values(commits).some((oid) => oid.startsWith(BOOTSTRAP_COMMIT_PREFIX)))
      throw new Error("bootstrap tree is no longer in MIND_KV");
    return await this.#oneTreeAtATime(async () => {
      using itx = this.getItx();
      await assertConfigReposRow((call) => itx.invoke(call));
      const read: Record<string, SourceFiles> = {};
      await Promise.all(Object.entries(commits).map(async ([repoPath, commitOid]) => {
        read[repoPath] = await itx.invoke(
          repoCall(repoPath, "files", { commitOid, forImporter: repoPath !== entry.repo }),
        ) as SourceFiles;
      }));
      return mergedTree(entry, read);
    });
  }

  async publishBootstrapTree(asked: unknown, authorization: unknown) {
    if (typeof authorization !== "string") throw codedError("FORBIDDEN", FORBIDDEN_BOOTSTRAP);
    const claims = v.safeParse(BootstrapAuthClaims, await verifyClaims(authorization, mindWorkerConfigOf(env).signingKey.exposeSecret()));
    if (!claims.success || claims.output.exp <= Date.now())
      throw codedError("FORBIDDEN", FORBIDDEN_BOOTSTRAP);
    const parsed = v.parse(BootstrapTreeAsked, asked);
    if (claims.output.digest !== (await bootstrapTreeDigest(parsed)))
      throw codedError("FORBIDDEN", FORBIDDEN_BOOTSTRAP);
    const { entry, files } = parsed;
    if (!Object.hasOwn(parsed.commits, entry.repo))
      throw codedError(
        "INVALID_INPUT",
        `publishBootstrapTree: commits must name entry repo ${entry.repo}`,
      );
    const syntheticOid = `${BOOTSTRAP_COMMIT_PREFIX}${await filesDigest(files)}`;
    const commits: TreeCommits = Object.fromEntries(
      Object.keys(parsed.commits).map((repo) => [repo, syntheticOid]),
    );
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    const admitted = await admittedFilesElsewhere(ModuleResolution)(files, commits);
    await keepBootstrapTree(env.MIND_KV, commits, entry, files);
    return await this.#landBootstrap(entry, admitted, { markCreated: true });
  }

  async #bootstrapFromOrigins(configured: MindRepos): Promise<BootstrapFromOriginsResult | null> {
    const entryRepo = configured.repos.find((r) => r.path === configured.entry.repo);
    if (!entryRepo?.origin) return null;
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    const { originTips, entryPackageJson, ...admitted } =
      await admittedFromOriginsElsewhere(ModuleResolution)(configured);
    await this.#landBootstrap(configured.entry, admitted, { markCreated: false });
    return { originTips, entryPackageJson };
  }

  async #landBootstrap(
    entry: MindRepos["entry"],
    admitted: AdmittedTree,
    options: { markCreated: boolean },
  ) {
    const { commits, mainModule, modules, missing } = admitted;
    await this.catchUpFromLog();
    const { offset, state } = await this.snapshot();
    const generation = Math.max(offset, state.lastPublicationFactOffset ?? 0) + 1;
    const key = await sha256Hex(treeKeyOf(commits));
    const pointer = configPointer({ commits, key, entry }, mainModule, { generation, modules });
    const publisher = this.#publisher();
    const outcome = {
      type: "events.iterate.com/mind/worker-updated",
      idempotencyKey: `mind/publication:${generation}`,
      payload: {
        trigger: { path: entry.repo, commitOid: commits[entry.repo]! },
        commits,
        generation,
        modules,
        ...(missing.length > 0 && { missing }),
      },
    };
    if (!state.published)
      try {
        await publisher.appendAsPlatform(...pointer, {
          type: "events.iterate.com/itx/ingress-configured",
          idempotencyKey: "itx/ingress-configured",
          payload: { target: ["itx", "config"] },
        });
      } catch (error) {
        if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
        await publisher.appendAsPlatform(...pointer);
      }
    else await publisher.appendAsPlatform(...pointer);
    await publisher.appendAsPlatform(outcome);
    if (options.markCreated && state.creation?.status !== "created")
      try {
        await publisher.appendAsPlatform({
          type: "events.iterate.com/mind/created",
          idempotencyKey: "mind/created",
          payload: {},
        });
      } catch (error) {
        if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
      }
    await this.catchUpFromLog();
    return { generation, commits, mainModule, modules, missing };
  }

  #publisher(): MindPublisher {
    const root = contextAt("/");
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    return {
      admitted: admittedElsewhere(ModuleResolution),
      bootstrapFromOrigins: (configured) => this.#bootstrapFromOrigins(configured),
      egressFetch: async (request) => await env.DOOR.fetch(request),
      head: async (repoPath) => {
        using itx = this.getItx();
        await assertConfigReposRow((call) => itx.invoke(call));
        return (await itx.invoke(repoCall(repoPath, "tip"))) as string | null;
      },
      appendAsPlatform: (...events) =>
        root.invoke(["itx", "builtins", ["append", ...events]], [], {
          principal: null,
          platform: true,
          cause: runningCause(),
        }),
    };
  }

  async birthFailure(): Promise<string | null> {
    const { creation } = (await this.snapshot()).state;
    return (creation?.status !== "created" && creation?.error) || null;
  }

  async creation(): Promise<MindState["creation"]> {
    return (await this.snapshot()).state.creation;
  }

  async uiReady(): Promise<boolean> {
    await this.catchUpFromLog();
    const { repos, published } = (await this.snapshot()).state;
    if (!repos["/repos/ui"] && !/^[0-9a-f]{40}$/.test(published?.commits["/repos/ui"] ?? "")) return true;
    // ESM writes this pointer last. Reading a missing value can cache the miss
    // through the first page load, so check for the key before reading it.
    using itx = this.getItx();
    const key = "esm/ui@main";
    const { keys } = await itx.invoke(["itx", "builtins", "kv", ["list", key]]) as { keys: string[] };
    if (!keys.includes(key)) return false;
    const commit = await itx.invoke(["itx", "builtins", "kv", ["get", key]]);
    return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit);
  }

  async commitLanded(told: unknown): Promise<{ asked: boolean }> {
    const { path, commitOid, key } = v.parse(CommitLanded, told);
    await this.catchUpFromLog();
    const { state } = await this.snapshot();
    if (!asksForPublication(state, path)) return { asked: false };
    {
      using itx = this.getItx();
      await itx.append({
        type: "events.iterate.com/mind/publication-requested",
        payload: { path, commitOid },
        idempotencyKey: `mind/publication-requested:${key}`,
      });
    }
    await this.catchUpFromLog();
    return { asked: true };
  }
}
