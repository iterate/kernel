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
  importedTopFolders,
  type SourceFiles,
  type TreeCommits,
} from "iterate/publication-check";
import {
  keepModulesOfIdentity,
  keepResolvedMemoOf,
  moduleIdentityOf,
} from "../context/worker-loader.ts";
import type { Env } from "../env.ts";
import { keepBootstrapTree } from "./durable-object.ts";
import {
  admittedTree,
  assertConfigReposRow,
  probedConfig,
  PublicationAsked,
  repoCall,
  type AdmittedTree,
  type MindPublisher,
  type ModuleIdentities,
  type TreeReader,
  type TreeResolver,
} from "./publication.ts";

type Failure = { error: string; unavailable?: PlatformFailureKind };
type Admitted = { admitted: AdmittedTree } | Failure;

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
