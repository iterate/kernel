import type { StreamPage, WaitForEventFilter } from "iterate/api";
import { errorCode } from "iterate/lib";
import { env } from "cloudflare:workers";
import { StreamProcessorDurableObject } from "iterate/stream/target";
import type { ItxEntrypointService } from "iterate/sdk";
import {
  contextAt,
  runningCause,
  sha256Hex,
  type ItxEntrypointScope,
} from "core-itx";
import { MindRepos, RepoPath } from "../config.ts";
import {
  BIRTH_SEED_KEY,
  mergedTree,
  oneAtATime,
  treeKeyOf,
  type SourceFiles,
  type TreeCommits,
} from "iterate/publication-check";
import type { MindState } from "./contract.ts";
import { asksForPublication, MindProcessor, publishConfig } from "./processor.ts";
import {
  assertConfigReposRow,
  repoCall,
  type BootstrapSeedResult,
  type MindPublisher,
} from "./publication.ts";
import {
  admittedElsewhere,
  admittedFilesElsewhere,
  type ModuleResolutionService,
} from "./resolution.ts";
import * as v from "valibot";

const TreeAsked = v.object({
  commits: v.record(v.string(), v.pipe(v.string(), v.minLength(1))),
  entry: MindRepos.entries.entry,
});

const SourceFile = v.union([v.string(), v.object({ base64: v.string() })]);
const BirthSeed = v.object({
  commits: v.record(RepoPath, v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/))),
  entry: MindRepos.entries.entry,
  files: v.record(v.pipe(v.string(), v.minLength(1)), SourceFile),
});

export const bootstrapTreeKey = async (commits: TreeCommits, entry: MindRepos["entry"]) =>
  `bootstrap-tree/${await sha256Hex(JSON.stringify([treeKeyOf(commits), entry]))}`;

const BOOTSTRAP_RECENT_KEY = "bootstrap-tree-recent";
const KEEP_BOOTSTRAP_TREES = 3;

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

  async #bootstrapFromSeed(configured: MindRepos): Promise<BootstrapSeedResult> {
    const seed = v.parse(BirthSeed, await env.MIND_KV.get(BIRTH_SEED_KEY, "json"));
    const { entry, files, commits } = seed;
    if (entry.repo !== configured.entry.repo || entry.module !== configured.entry.module || !commits[entry.repo])
      throw new Error("Initial config does not match the deployed entry");
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    const admitted = await admittedFilesElsewhere(ModuleResolution)(files, commits);
    await keepBootstrapTree(env.MIND_KV, commits, entry, files);
    await this.catchUpFromLog();
    const { offset, state } = await this.snapshot();
    const generation = Math.max(offset, state.lastPublicationFactOffset ?? 0) + 1;
    await publishConfig(this.#publisher(), entry, admitted, generation,
      { path: entry.repo, commitOid: commits[entry.repo]! }, true);
    await this.catchUpFromLog();
    await env.MIND_KV.delete(BIRTH_SEED_KEY);
    const entryPkg = files[`${entry.repo.slice("/repos/".length)}/package.json`];
    return {
      commits,
      entryPackageJson: typeof entryPkg === "string" ? entryPkg : null,
    };
  }

  #publisher(): MindPublisher {
    const root = contextAt("/");
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    return {
      admitted: admittedElsewhere(ModuleResolution),
      bootstrapFromSeed: (configured) => this.#bootstrapFromSeed(configured),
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

  async birthStatus(wait = false) {
    const until = Date.now() + (wait ? 90_000 : 0);
    const waitFor = async (path: string, filter: WaitForEventFilter) => {
      const timeoutMs = until - Date.now();
      if (timeoutMs <= 0) return;
      using itx = this.getItx();
      try {
        await itx.invoke(["itx", "builtins", ["cd", path], "builtins", ["waitForEvent", { ...filter, timeoutMs }]]);
      } catch (error) {
        if (errorCode(error) !== "WAIT_TIMEOUT") throw error;
      }
    };

    await this.catchUpFromLog();
    let snapshot = await this.snapshot();
    if (wait && (!snapshot.state.creation || snapshot.state.creation.status === "requested")) {
      await waitFor("/", {
        type: ["events.iterate.com/mind/created", "events.iterate.com/mind/create-failed"],
        afterOffset: snapshot.offset,
      });
      await this.catchUpFromLog();
      snapshot = await this.snapshot();
    }
    const { creation, repos, published } = snapshot.state;
    if (creation?.status !== "created") return creation?.status ?? "unborn";
    if (!repos["/repos/ui"] && !/^[0-9a-f]{40}$/.test(published?.commits["/repos/ui"] ?? "")) return "created";

    using itx = this.getItx();
    const uiReady = async () => {
      // ESM writes this pointer last. List first to avoid caching a miss through the first page load.
      const key = "esm/ui@main";
      const { keys } = await itx.invoke(["itx", "builtins", "kv", ["list", key]]) as { keys: string[] };
      if (!keys.includes(key)) return false;
      const commit = await itx.invoke(["itx", "builtins", "kv", ["get", key]]);
      return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit);
    };
    if (wait && Date.now() < until) {
      // Capture the ESM cursor before checking KV so a concurrent finish is replayed.
      const { events } = await itx.invoke([
        "itx", "builtins", ["cd", "/apps/esm"], "builtins", ["readEvents", 0, 1, { before: true }],
      ]) as StreamPage;
      if (await uiReady()) return "created";
      await waitFor("/apps/esm", {
        // A cached build publishes the same pointer when dequeued.
        type: ["events.iterate.com/esm/build-finished", "events.iterate.com/esm/build-dequeued"],
        payload: { name: "ui", newest: true },
        afterOffset: events[0]?.offset ?? 0,
      });
    }
    return (await uiReady()) ? "created" : "building";
  }

  async commitLanded(told: unknown): Promise<{ asked: boolean }> {
    const { path, commitOid, key } = v.parse(CommitLanded, told);
    await this.catchUpFromLog();
    const { state } = await this.snapshot();
    if (!asksForPublication(state, path, commitOid)) return { asked: false };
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
