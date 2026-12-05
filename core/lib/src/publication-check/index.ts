import {
  createResolutionCache,
  readPackage,
  resolveModules,
  type PlatformModules,
  type SourceFiles,
} from "./module-resolution.ts";
import { PLATFORM_ENTRIES } from "./platform-entries.ts";
import { gatheredTree, type TreeCommits, type TreeEntry } from "./tree.ts";

export { PLATFORM_ENTRIES } from "./platform-entries.ts";
export * from "./module-resolution.ts";
export * from "./tree.ts";

export const PROBE_MODULE = ".iterate-publication-probe.js";

const PUBLISHED_MODULE = /^[^/]+\/([^/]+|apps\/[^/]+\/backend\.[a-z]+)$/;

export function publishedModules(files: SourceFiles): string[] {
  return Object.keys(files)
    .filter((file) => /\.(ts|mts|js|mjs)$/.test(file) && !file.endsWith(".d.ts"))
    .filter((file) => !/\.test\.[a-z]+$/.test(file))
    .filter((file) => PUBLISHED_MODULE.test(file))
    .sort();
}

export type ModuleResolutionOutcome<T> = { value: T } | { error: string };

export async function resolvePublicationModules<T>(
  files: SourceFiles,
  resolve: (modules: string[]) => Promise<Record<string, ModuleResolutionOutcome<T>>>,
): Promise<{
  entry: string;
  entryValue: T;
  resolved: (readonly [string, T])[];
  skipped: { module: string; error: string }[];
}> {
  const { entry } = readPackage(files, "the mind's code");
  if (Object.hasOwn(files, PROBE_MODULE))
    throw new Error(`${PROBE_MODULE} is the platform's publication probe: rename that file`);
  const candidates = publishedModules(files).filter((module) => module !== entry);
  const found = await resolve([...candidates, entry]);
  const outcomeOf = (module: string): ModuleResolutionOutcome<T> =>
    found[module] ?? { error: "it was not resolved" };
  const ofEntry = outcomeOf(entry);
  if ("error" in ofEntry) throw new Error(ofEntry.error);
  const resolved: (readonly [string, T])[] = [];
  const skipped: { module: string; error: string }[] = [];
  for (const module of candidates) {
    const answer = outcomeOf(module);
    if ("value" in answer) resolved.push([module, answer.value]);
    else skipped.push({ module, error: answer.error });
  }
  return { entry, entryValue: ofEntry.value, resolved, skipped };
}

export function platformModulesOf(
  entries: readonly string[] = PLATFORM_ENTRIES,
): PlatformModules {
  return {
    modules: Object.fromEntries(entries.map((specifier) => [`node_modules/${specifier}.js`, ""])),
    imports: {},
  };
}

const offlineFetch: typeof fetch = async () =>
  new Response("export default {}; export {};\n", {
    status: 200,
    headers: { "content-type": "application/javascript" },
  });

function memoryStore() {
  const entries = new Map<string, string>();
  return {
    get: async (key: string) => entries.get(key) ?? null,
    put: async (key: string, value: string) => {
      entries.set(key, value);
    },
  };
}

export type PublicationCheckOptions = {
  entry: TreeEntry;
  commitOf: (repoPath: string) => Promise<string | null>;
  filesOf: (repoPath: string, commitOid: string, forImporter: boolean) => Promise<SourceFiles>;
  fetch?: typeof fetch;
  platformEntries?: readonly string[];
};

export type PublicationCheckResult = {
  commits: TreeCommits;
  entryModule: string;
  entryModules: string[];
  resolvedCandidates: string[];
  skippedCandidates: { module: string; error: string }[];
};

export type CheckTreeModulesOptions = {
  files: SourceFiles;
  modules: readonly string[];
  where?: (module: string) => string;
  nodejsCompat?: boolean;
  fetch?: typeof fetch;
  platformEntries?: readonly string[];
};

export async function checkTreeModules(
  options: CheckTreeModulesOptions,
): Promise<Record<string, ModuleResolutionOutcome<string[]>>> {
  const platform = platformModulesOf(options.platformEntries);
  const store = memoryStore();
  const fetchFn = options.fetch ?? offlineFetch;
  const cache = createResolutionCache();
  const whereOf = options.where ?? ((module: string) => `the mind's ${module}`);
  const outcomes: Record<string, ModuleResolutionOutcome<string[]>> = {};
  for (const module of options.modules) {
    try {
      const result = await resolveModules(options.files, {
        platform,
        store,
        fetch: fetchFn,
        where: whereOf(module),
        mainModule: module,
        nodejsCompat: options.nodejsCompat,
        cache,
      });
      outcomes[module] = { value: Object.keys(result.modules).sort() };
    } catch (error) {
      outcomes[module] = { error: error instanceof Error ? error.message : String(error) };
    }
  }
  return outcomes;
}

export async function checkPublicationTree(
  options: PublicationCheckOptions,
): Promise<PublicationCheckResult> {
  const tree = await gatheredTree({
    entry: options.entry,
    commitOf: options.commitOf,
    filesOf: options.filesOf,
  });

  const { entry, entryValue, resolved, skipped } = await resolvePublicationModules(
    tree.files,
    (modules) =>
      checkTreeModules({
        files: tree.files,
        modules,
        fetch: options.fetch,
        platformEntries: options.platformEntries,
      }),
  );

  return {
    commits: tree.commits,
    entryModule: entry,
    entryModules: entryValue,
    resolvedCandidates: resolved.map(([module]) => module),
    skippedCandidates: skipped,
  };
}

export type WorkerSourceCheckOptions = {
  files: SourceFiles;
  mainModule?: string;
  where: string;
  nodejsCompat?: boolean;
  fetch?: typeof fetch;
  platformEntries?: readonly string[];
};

export type WorkerSourceCheckResult = {
  mainModule: string;
  modules: string[];
};

export async function checkWorkerSource(
  options: WorkerSourceCheckOptions,
): Promise<WorkerSourceCheckResult> {
  const resolved = await resolveModules(options.files, {
    platform: platformModulesOf(options.platformEntries),
    store: memoryStore(),
    fetch: options.fetch ?? offlineFetch,
    where: options.where,
    mainModule: options.mainModule,
    nodejsCompat: options.nodejsCompat,
  });
  return {
    mainModule: resolved.mainModule,
    modules: Object.keys(resolved.modules).sort(),
  };
}
