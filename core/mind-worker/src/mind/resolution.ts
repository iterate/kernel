// resolution.ts — A PUBLICATION'S MODULE RESOLUTION, OUTSIDE THE ROOT'S DURABLE OBJECT. Resolving
// the mind's tree transpiles and parses every file that its modules reach: seconds of CPU, which
// in the mind facet is CPU of `/`, where every hop reads its rules. The facet (durable-object.ts)
// hands the tree to this stateless entrypoint through `ctx.exports` instead, and keeps what only
// it can do: the reads of the repos, the probe's load and the append.
//
// A REFUSAL IS AN ANSWER, NEVER A THROW. A thrown error crosses Workers RPC without the stamp
// that says whose failure it is, so each method answers what it found, and the facet reads a
// throw of the call itself as the platform's.
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { unavailableError } from "core-itx";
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
import type { MindPublisher, ModuleIdentities, TreeResolver } from "./publication.ts";

/** Why a step did not answer: the code's own fault (a publication refuses the commit, or leaves
 *  the file out), or with `unavailable` the platform's (the publication is tried again). */
type Failure = { error: string; unavailable?: PlatformFailureKind };
type Folders = { folders: { folder: string; importedBy: string }[] };
type Identities = Record<string, { identity: string } | Failure>;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const failureOf = (error: unknown): Failure => {
  const kind = failureKind(error);
  return { error: messageOf(error), ...(isPlatformFailureKind(kind) && { unavailable: kind }) };
};

// One cache for every publication that this isolate serves. An entry is used only when the file's
// text is the text that it was made from, so a commit pays for the files that it changed. `forget`
// drops what the newest tree no longer holds, so the cache is never larger than one tree's.
const cache = createResolutionCache();
function forget(files: SourceFiles): void {
  for (const kept of [cache.parsed, cache.fileModules])
    for (const path of kept.keys()) if (!Object.hasOwn(files, path)) kept.delete(path);
}

/** One tree, handed over once for the steps that read it. */
export class TreeResolution extends RpcTarget {
  #files: SourceFiles = {};

  /** In the tree's own order: the probe's memo is keyed by the files as `/` holds them. */
  add(files: SourceFiles): void {
    Object.assign(this.#files, files);
  }

  /** `importedTopFolders` of the files added. */
  importedFolders(entry: string, where: string): Folders | Failure {
    try {
      return { folders: importedTopFolders(this.#files, entry, where, cache) };
    } catch (error) {
      return failureOf(error);
    }
  }

  /** The identity of each module, in the order asked. The files added are the whole tree. */
  async identitiesOf(modules: string[]): Promise<Identities> {
    forget(this.#files);
    const identities: Identities = {};
    for (const module of modules) {
      try {
        identities[module] = {
          identity: await moduleIdentityOf(this.#files, module, `the mind's ${module}`, cache),
        };
      } catch (error) {
        identities[module] = failureOf(error);
      }
      // A turn between modules, as e831128 has it: where Cloudflare runs this call on the
      // caller's own thread, the caller's other requests are answered in between.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return identities;
  }

  /** `module` with `code` is the publication's probe (worker-loader.ts `keepResolvedMemoOf`). */
  async keepProbeResolved(module: string, code: string): Promise<void> {
    await keepResolvedMemoOf({ ...this.#files, [module]: code }, module, "workers.get", cache);
  }

  async keepModules(mainModule: string): Promise<void> {
    await keepModulesOfIdentity(this.#files, mainModule, `the mind's ${mainModule}`, cache);
  }
}

export class ModuleResolution extends WorkerEntrypoint<Env> {
  tree(): TreeResolution {
    return new TreeResolution();
  }
}

type Answer<T> = T | Promise<T>;
/** `ctx.exports.ModuleResolution` as the mind facet calls it: a stub of each class above. */
export type ModuleResolutionService = {
  tree(): Answer<
    Partial<Disposable> & {
      add(files: SourceFiles): Answer<void>;
      importedFolders(entry: string, where: string): Answer<Folders | Failure>;
      identitiesOf(modules: string[]): Answer<Identities>;
      keepProbeResolved(module: string, code: string): Answer<void>;
      keepModules(mainModule: string): Answer<void>;
    }
  >;
};

// Workers RPC refuses a call above 32 MiB, and a string may cross as two bytes a character.
const PART_MAX_CHARS = 8_000_000;

/** THE FACET'S SIDE: the two things that a publisher asks of a tree's code, answered by the
 *  entrypoint. A failure that the entrypoint names as the platform's is thrown as one, and so is
 *  a call that did not answer at all: a publication is tried again, and no commit is refused for
 *  it. */
export function resolvedElsewhere(
  service: ModuleResolutionService,
  partMaxChars = PART_MAX_CHARS,
): Pick<MindPublisher, "importedFolders" | "resolution"> {
  const called = async <T>(call: () => Answer<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      const kind = failureKind(error);
      throw unavailableError(
        isPlatformFailureKind(kind) ? kind : "disconnected",
        `the publication's module resolution did not answer: ${messageOf(error)}`,
      );
    }
  };
  const refusal = ({ error, unavailable }: Failure) =>
    unavailable ? unavailableError(unavailable, error) : new Error(error);
  const handedOver = async (files: SourceFiles) => {
    const tree = await called(() => service.tree());
    try {
      let part: SourceFiles = {};
      let chars = 0;
      for (const [path, content] of Object.entries(files)) {
        const size = path.length + (typeof content === "string" ? content : content.base64).length;
        if (chars > 0 && chars + size > partMaxChars) {
          const full = part;
          await called(() => tree.add(full));
          part = {};
          chars = 0;
        }
        part[path] = content;
        chars += size;
      }
      const last = part;
      await called(() => tree.add(last));
      return tree;
    } catch (error) {
      tree[Symbol.dispose]?.();
      throw error;
    }
  };
  return {
    importedFolders: async (files, entry, where) => {
      // the scan reads code and nothing else
      const code = Object.fromEntries(
        Object.entries(files).filter(
          ([path, content]) =>
            typeof content === "string" && (path === entry || /\.(js|mjs|ts|mts)$/.test(path)),
        ),
      );
      const tree = await handedOver(code);
      try {
        const answer = await called(() => tree.importedFolders(entry, where));
        if ("error" in answer) throw refusal(answer);
        return answer.folders;
      } finally {
        tree[Symbol.dispose]?.();
      }
    },
    resolution: async (files): Promise<TreeResolver> => {
      const tree = await handedOver(files);
      return {
        identitiesOf: async (modules) => {
          const identities: ModuleIdentities = {};
          for (const [module, answer] of Object.entries(
            await called(() => tree.identitiesOf(modules)),
          )) {
            if ("error" in answer && answer.unavailable) throw refusal(answer);
            identities[module] = answer;
          }
          return identities;
        },
        // with no memo the probe's load resolves the graph itself
        keepProbeResolved: async (module, code) => {
          await Promise.resolve(tree.keepProbeResolved(module, code)).catch((error) =>
            console.info({
              event: "mind.probe-not-resolved-ahead",
              namespace: "mind",
              message: "the probe's graph was not resolved ahead of its load, so the load resolves it",
              error: messageOf(error),
            }),
          );
        },
        keepModules: (mainModule) => called(() => tree.keepModules(mainModule)),
        [Symbol.dispose]: () => tree[Symbol.dispose]?.(),
      };
    },
  };
}
