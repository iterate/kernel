import { readPackage, type SourceFiles } from "./module-resolution.ts";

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
