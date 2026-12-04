// resolution.ts — A PUBLICATION'S TREE, OUTSIDE THE ROOT'S DURABLE OBJECT. A publication reads
// every file of every repo that the mind's code reaches, megabytes held as strings, and resolving
// them transpiles and parses each file that a module reaches: seconds of CPU. In the mind facet
// both are memory and CPU of `/`, where every hop reads its rules, and an isolate over its memory
// limit is reset with every request in it. So the facet (durable-object.ts) asks this stateless
// entrypoint through `ctx.exports` for the whole of it (publication.ts `admittedTree`): the reads
// of the repos, the resolution and the probe's load. The facet holds no file of the tree. It
// keeps the head read that says whether a commit is still the newest, and the append.
//
// A REFUSAL IS AN ANSWER, NEVER A THROW. A thrown error crosses Workers RPC without the stamp
// that says whose failure it is, so the entrypoint answers what it found, and the facet reads a
// throw of the call itself as the platform's.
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
} from "../context/module-resolution.ts";
import {
  keepModulesOfIdentity,
  keepResolvedMemoOf,
  moduleIdentityOf,
} from "../context/worker-loader.ts";
import type { Env } from "../env.ts";
import {
  admittedTree,
  PublicationAsked,
  repoCall,
  type AdmittedTree,
  type MindPublisher,
  type ModuleIdentities,
  type TreeReader,
  type TreeResolver,
} from "./publication.ts";

/** Why a tree was not admitted: the code's own fault (the publication refuses the commit), or
 *  with `unavailable` the platform's (the publication is tried again). */
type Failure = { error: string; unavailable?: PlatformFailureKind };
type Admitted = { admitted: AdmittedTree } | Failure;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// One cache for every publication that this isolate serves. An entry is used only when the file's
// text is the text that it was made from, so a commit pays for the files that it changed. `forget`
// drops what the newest tree no longer holds, so the cache is never larger than one tree's.
const cache = createResolutionCache();
function forget(files: SourceFiles): void {
  for (const kept of [cache.parsed, cache.fileModules])
    for (const path of kept.keys()) if (!Object.hasOwn(files, path)) kept.delete(path);
}

/** The module resolution of one tree, in the isolate that holds its files. */
function resolutionOf(files: SourceFiles): TreeResolver {
  return {
    // In the order asked. A module that does not resolve is answered as words: the code's fault.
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
        // A turn between modules, as e831128 has it: where Cloudflare runs this call on the
        // caller's own thread, the caller's other requests are answered in between.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      return identities;
    },
    // `module` with `code` is the publication's probe (worker-loader.ts `keepResolvedMemoOf`);
    // with no memo the probe's load resolves the graph itself
    keepProbeResolved: (module, code) =>
      keepResolvedMemoOf({ ...files, [module]: code }, module, "workers.get", cache),
    keepModules: (...mainModules) =>
      keepModulesOfIdentity(files, mainModules, (module) => `the mind's ${module}`, cache),
    [Symbol.dispose]: () => {},
  };
}

/** WHAT READS A TREE WHERE IT IS RESOLVED. `invoke` answers an itx expression at the fixed point
 *  of `/`, as the platform: a repo's tip and its files at a commit, and the probe's load. The
 *  files that it answers stay in the caller's isolate. */
export function treeReader(invoke: (call: ItxExpression) => Promise<unknown>): TreeReader {
  return {
    // the repo facet answers an itx expression, which is typed `unknown`
    head: async (repoPath) => (await invoke(repoCall(repoPath, "tip"))) as string | null,
    files: async (repoPath, commitOid, forImporter) =>
      (await invoke(repoCall(repoPath, "files", { commitOid, forImporter }))) as SourceFiles,
    importedFolders: async (files, entry, where) => importedTopFolders(files, entry, where, cache),
    resolution: async (files) => resolutionOf(files),
    probe: (files, mainModule) =>
      invoke(["itx", "builtins", "workers", ["get", { source: files, mainModule }], ["probe"]]),
  };
}

export class ModuleResolution extends WorkerEntrypoint<Env> {
  /** `admittedTree` of what the mind facet asks, under the cause that the publication runs
   *  under. */
  async admitted(asked: unknown, cause?: unknown): Promise<Admitted> {
    try {
      const reader = treeReader(this.#invokedOnRoot(cause));
      return {
        admitted: await admittedTree(PublicationAsked.parse(asked), reader),
      };
    } catch (error) {
      const kind = failureKind(error);
      return {
        error: messageOf(error),
        ...(isPlatformFailureKind(kind) && { unavailable: kind }),
      };
    }
  }

  // The loopback of `/`, as the mind facet mints its own (iterate/sdk `getItx`): `ctx.exports` is
  // typed from the main module, so the cast names the entrypoint. One scope a call, released with
  // the call: an answer is plain data, and a scope that is kept keeps `/` awake.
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
/** `ctx.exports.ModuleResolution` as the mind facet calls it. */
export type ModuleResolutionService = {
  admitted(asked: PublicationAsked, cause?: unknown): Answer<Admitted>;
};

/** THE FACET'S SIDE: a publication's tree, admitted by the entrypoint. What crosses is the
 *  question and the answer, a few kilobytes: never a file. A failure that the entrypoint names as
 *  the platform's is thrown as one, and so is a call that did not answer at all: a publication is
 *  tried again, and no commit is refused for it. */
export function admittedElsewhere(service: ModuleResolutionService): MindPublisher["admitted"] {
  return async (asked) => {
    let answer: Admitted;
    try {
      answer = await service.admitted(asked, runningCause());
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
  };
}
