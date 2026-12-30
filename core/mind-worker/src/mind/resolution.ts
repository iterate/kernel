import * as v from "valibot";
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  DurableObjectNameCodec,
  runningCause,
  unavailableError,
  type ItxEntrypointScope,
} from "core-itx";
import type { ItxExpression } from "iterate/expression";
import { releaseRpcSessions } from "iterate/lib";
import {
  failureKind,
  isPlatformFailureKind,
  type PlatformFailureKind,
} from "iterate/platform-retry";
import {
  createResolutionCache,
  gatheredTree,
  importedTopFolders,
  originBeside,
  reposNamedIn,
  type SourceFiles,
  type TreeCommits,
} from "iterate/publication-check";
import type { MindRepos } from "../config.ts";
import {
  keepModulesOfIdentity,
  keepResolvedMemoOf,
  moduleIdentityOf,
} from "../context/worker-loader.ts";
import type { Env } from "../env.ts";
import { fetchGitFiles, fetchGitTip } from "./birth-git.ts";
import { filesDigest, keepBootstrapTree } from "./durable-object.ts";
import {
  admittedTree,
  assertConfigReposRow,
  BOOTSTRAP_COMMIT_PREFIX,
  probedConfig,
  PublicationAsked,
  repoCall,
  type AdmittedTree,
  type BootstrapFromOriginsResult,
  type MindPublisher,
  type ModuleIdentities,
  type TreeReader,
  type TreeResolver,
} from "./publication.ts";

type Failure = { error: string; unavailable?: PlatformFailureKind };
type Admitted = { admitted: AdmittedTree } | Failure;
export type AdmittedFromOriginsTree = AdmittedTree & BootstrapFromOriginsResult;
type AdmittedFromOrigins = { admitted: AdmittedFromOriginsTree } | Failure;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const cache = createResolutionCache();
function forget(files: SourceFiles): void {
  for (const kept of [cache.parsed, cache.fileModules])
    for (const path of kept.keys()) if (!Object.hasOwn(files, path)) kept.delete(path);
}

function resolutionOf(files: SourceFiles): TreeResolver {
  return {
    identitiesOf: async (modules) => {
      forget(files);
      const identities: ModuleIdentities = {};
      for (const module of modules) {
        try {
          identities[module] = {
            identity: await moduleIdentityOf(files, module, `the mind's ${module}`, cache),
          };
        } catch (error) {
          if (isPlatformFailureKind(failureKind(error))) throw error;
          identities[module] = { error: messageOf(error) };
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return identities;
    },
    keepProbeResolved: (module, code) =>
      keepResolvedMemoOf({ ...files, [module]: code }, module, "workers.get", cache),
    keepModules: (...mainModules) =>
      keepModulesOfIdentity(files, mainModules, (module) => `the mind's ${module}`, cache),
    [Symbol.dispose]: () => {},
  };
}

export function treeReader(
  invoke: (call: ItxExpression) => Promise<unknown>,
  keepTree?: TreeReader["keepTree"],
): TreeReader {
  let verifiedRepos: Promise<void> | undefined;
  const verifyRepos = () => (verifiedRepos ??= assertConfigReposRow(invoke));
  return {
    head: async (repoPath) => {
      await verifyRepos();
      return (await invoke(repoCall(repoPath, "tip"))) as string | null;
    },
    files: async (repoPath, commitOid, forImporter) => {
      await verifyRepos();
      return (await invoke(repoCall(repoPath, "files", { commitOid, forImporter }))) as SourceFiles;
    },
    importedFolders: async (files, entry, where) => importedTopFolders(files, entry, where, cache),
    resolution: async (files) => resolutionOf(files),
    probe: (files, mainModule) =>
      invoke(["itx", "builtins", "workers", ["get", { source: files, mainModule }], ["probe"]]),
    ...(keepTree && { keepTree }),
  };
}

export class ModuleResolution extends WorkerEntrypoint<Env> {
  async admitted(asked: unknown, cause?: unknown): Promise<Admitted> {
    return this.#runAdmitted(cause, (reader) => admittedTree(v.parse(PublicationAsked, asked), reader));
  }

  async admittedFiles(files: SourceFiles, commits: TreeCommits, cause?: unknown): Promise<Admitted> {
    return this.#runAdmitted(cause, async (reader) => ({
      commits,
      ...(await probedConfig(files, reader)),
    }));
  }

  async admittedFromOrigins(configured: MindRepos, cause?: unknown): Promise<AdmittedFromOrigins> {
    return this.#runAdmitted(cause, async (reader) => {
      const doFetch = (request: Request) => this.env.DOOR.fetch(request);
      const byPath = new Map(configured.repos.map((r) => [r.path, r]));
      const entryOrigin = byPath.get(configured.entry.repo)?.origin ?? null;
      let pkgJson: string | null = null;
      const originOf = (repoPath: string): { origin: string; ref?: string } | null => {
        const direct = byPath.get(repoPath);
        if (direct) return direct.origin ? { origin: direct.origin, ref: direct.ref } : null;
        const dep = reposNamedIn(pkgJson).find((d) => d.path === repoPath);
        const derived = dep ? originBeside(entryOrigin, dep.from) : null;
        return derived ? { origin: derived } : null;
      };
      const { files, commits: raw } = await gatheredTree({
        entry: configured.entry,
        commitOf: async (repoPath) => {
          const found = originOf(repoPath);
          return found ? await fetchGitTip(found.origin, found.ref, doFetch) : null;
        },
        filesOf: async (repoPath, commitOid, forImporter) => {
          const found = originOf(repoPath);
          if (!found) throw new Error(`birth: no origin for ${repoPath}`);
          const repoFiles = await fetchGitFiles(found.origin, commitOid, forImporter, doFetch);
          if (repoPath === configured.entry.repo && typeof repoFiles["package.json"] === "string")
            pkgJson = repoFiles["package.json"];
          return repoFiles;
        },
        importedFolders: reader.importedFolders,
      });
      const syntheticOid = `${BOOTSTRAP_COMMIT_PREFIX}${await filesDigest(files)}`;
      const commits: TreeCommits = Object.fromEntries(
        Object.keys(raw).map((repo) => [repo, syntheticOid]),
      );
      const probed = await probedConfig(files, reader);
      await reader.keepTree?.(commits, configured.entry, files);
      return { commits, ...probed, originTips: raw, entryPackageJson: pkgJson };
    });
  }

  async #runAdmitted<T extends AdmittedTree>(
    cause: unknown,
    run: (reader: TreeReader) => Promise<T>,
  ): Promise<{ admitted: T } | Failure> {
    try {
      const keepTree: TreeReader["keepTree"] = this.env.MIND_KV
        ? (commits, entry, files) => keepBootstrapTree(this.env.MIND_KV, commits, entry, files)
        : undefined;
      return { admitted: await run(treeReader(this.#invokedOnRoot(cause), keepTree)) };
    } catch (error) {
      const kind = failureKind(error);
      return {
        error: messageOf(error),
        ...(isPlatformFailureKind(kind) && { unavailable: kind }),
      };
    }
  }

  #invokedOnRoot(cause: unknown): (call: ItxExpression) => Promise<unknown> {
    const { ItxEntrypoint } = this.ctx.exports as unknown as {
      ItxEntrypoint: (options: { props: object }) => {
        get(cause?: unknown): ItxEntrypointScope;
      };
    };
    const root = ItxEntrypoint({
      props: {
        iterateContextName: DurableObjectNameCodec.address("/").name,
        platform: true,
      },
    });
    return async (call) => {
      const itx = root.get(cause);
      const answer = itx.invoke(call);
      try {
        return await answer;
      } finally {
        releaseRpcSessions([itx, answer]);
      }
    };
  }
}

type Answer<T> = T | Promise<T>;
export type ModuleResolutionService = {
  admitted(asked: PublicationAsked, cause?: unknown): Answer<Admitted>;
  admittedFiles(files: SourceFiles, commits: TreeCommits, cause?: unknown): Answer<Admitted>;
  admittedFromOrigins(configured: MindRepos, cause?: unknown): Answer<AdmittedFromOrigins>;
};

async function unwrapAdmitted<T extends AdmittedTree>(
  run: () => Answer<{ admitted: T } | Failure>,
): Promise<T> {
  let answer: { admitted: T } | Failure;
  try {
    answer = await run();
  } catch (error) {
    const kind = failureKind(error);
    throw unavailableError(
      isPlatformFailureKind(kind) ? kind : "disconnected",
      `the publication's tree was not read: ${messageOf(error)}`,
    );
  }
  if ("error" in answer)
    throw answer.unavailable
      ? unavailableError(answer.unavailable, answer.error)
      : new Error(answer.error);
  return answer.admitted;
}

export function admittedElsewhere(service: ModuleResolutionService): MindPublisher["admitted"] {
  return (asked) => unwrapAdmitted(() => service.admitted(asked, runningCause()));
}

export function admittedFilesElsewhere(
  service: ModuleResolutionService,
): (files: SourceFiles, commits: TreeCommits) => Promise<AdmittedTree> {
  return (files, commits) =>
    unwrapAdmitted(() => service.admittedFiles(files, commits, runningCause()));
}

export function admittedFromOriginsElsewhere(
  service: ModuleResolutionService,
): (configured: MindRepos) => Promise<AdmittedFromOriginsTree> {
  return (configured) =>
    unwrapAdmitted(() => service.admittedFromOrigins(configured, runningCause()));
}
