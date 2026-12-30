import { importedTopFolders, isOwnPackage, type SourceFiles } from "./module-resolution.ts";
import * as v from "valibot";

export type TreeEntry = { repo: string; module: string };

export type TreeCommits = Record<string, string>;

const REPOS = "/repos/";
const REPOS_SCOPE = "@repos/";
const folderOf = (repoPath: string) => repoPath.slice(REPOS.length);

export const entryModuleOf = (entry: TreeEntry) =>
  `${folderOf(entry.repo)}/${entry.module}`;

export const isTestFile = (path: string) => /\.test\.[^./]+$/.test(path);

export function leftOutOfAnImporter(
  paths: string[],
  contentAt: (path: string) => unknown,
): (file: string) => boolean {
  const packages = paths
    .filter((file) => file.endsWith("/package.json") && isOwnPackage(contentAt(file)))
    .map((file) => file.slice(0, -"package.json".length));
  if (packages.length === 0) return () => false;
  return (file) => packages.some((dir) => file.startsWith(dir) && file !== `${dir}package.json`);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function parseManifest(
  raw: unknown,
  repoPath: string,
): { dependencies?: unknown; compatibilityFlags?: unknown } {
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : {};
  } catch (error) {
    throw new Error(`${repoPath}'s package.json is not valid JSON: ${String(error)}`);
  }
}

export function mergedTree(
  entry: TreeEntry,
  filesByRepo: Record<string, SourceFiles>,
): SourceFiles {
  const tree: SourceFiles = {};
  for (const [repoPath, files] of Object.entries(filesByRepo)) {
    const leftOut =
      repoPath === entry.repo
        ? () => false
        : leftOutOfAnImporter(Object.keys(files), (file) => files[file]);
    for (const [file, content] of Object.entries(files))
      if (!isTestFile(file) && !leftOut(file)) tree[`${folderOf(repoPath)}/${file}`] = content;
  }
  const manifest = parseManifest(filesByRepo[entry.repo]?.["package.json"], entry.repo);
  const ownDeps = isRecord(manifest.dependencies) ? manifest.dependencies : undefined;
  const merged = new Map<string, { version: unknown; repo: string }>();
  for (const repoPath of Object.keys(filesByRepo).sort()) {
    if (repoPath === entry.repo) continue;
    const deps = parseManifest(filesByRepo[repoPath]?.["package.json"], repoPath).dependencies;
    if (!isRecord(deps)) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (name.startsWith(REPOS_SCOPE)) continue;
      if (ownDeps && Object.hasOwn(ownDeps, name)) continue;
      const prior = merged.get(name);
      if (prior && prior.version !== version)
        throw new Error(
          `${prior.repo} lists ${name} as ${JSON.stringify(prior.version)} and ${repoPath} lists ${JSON.stringify(version)}; list ${name} in ${entry.repo}'s package.json to pick one`,
        );
      merged.set(name, { version, repo: repoPath });
    }
  }
  if (ownDeps)
    for (const [name, version] of Object.entries(ownDeps))
      if (!name.startsWith(REPOS_SCOPE)) merged.set(name, { version, repo: entry.repo });
  const dependencies =
    manifest.dependencies !== undefined && !ownDeps
      ? manifest.dependencies
      : ownDeps || merged.size > 0
        ? Object.fromEntries(
            [...merged.entries()]
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([name, { version }]) => [name, version]),
          )
        : undefined;
  tree["package.json"] = JSON.stringify({
    main: entryModuleOf(entry),
    dependencies,
    compatibilityFlags: manifest.compatibilityFlags,
  });
  return tree;
}

export function reposNamedIn(packageJson: string | null): { path: string; from: string }[] {
  let manifest: { dependencies?: unknown } = {};
  try {
    manifest = JSON.parse(packageJson || "{}") || {};
  } catch {
    return [];
  }
  const lines = v.safeParse(v.record(v.string(), v.string()), manifest.dependencies);
  if (!lines.success) return [];
  return Object.entries(lines.output)
    .filter(([name]) => /^@repos\/[a-z0-9][a-z0-9-]*$/.test(name))
    .map(([name, from]) => ({ path: REPOS + name.slice(REPOS_SCOPE.length), from }));
}

export function originBeside(entryOrigin: string | null, from: string): string | null {
  if (!entryOrigin || !/^(\.\.?\/|https:\/\/)/.test(from)) return null;
  return new URL(from, entryOrigin.replace(/\/?$/, "/")).href.replace(/\/$/, "");
}

export class MissingRepoError extends Error {
  readonly repoPath: string;
  readonly importedBy: string | null;

  constructor(repoPath: string, importedBy: string | null) {
    super(
      importedBy
        ? `${importedBy} imports from ${repoPath}, which has no commit on main`
        : `${repoPath} has no commit on main`,
    );
    this.name = "MissingRepoError";
    this.repoPath = repoPath;
    this.importedBy = importedBy;
  }
}

export async function gatheredTree(input: {
  entry: TreeEntry;
  commitOf: (repoPath: string) => Promise<string | null>;
  filesOf: (repoPath: string, commitOid: string, forImporter: boolean) => Promise<SourceFiles>;
  importedFolders?: (
    files: SourceFiles,
    entry: string,
    where: string,
  ) => Promise<{ folder: string; importedBy: string }[]>;
}): Promise<{ files: SourceFiles; commits: TreeCommits }> {
  const { entry } = input;
  const commits: TreeCommits = {};
  const filesByRepo: Record<string, SourceFiles> = {};
  const read = async (repoPath: string, importedBy: string | null) => {
    const commitOid = await input.commitOf(repoPath);
    if (!commitOid) throw new MissingRepoError(repoPath, importedBy);
    return { repoPath, commitOid, files: await input.filesOf(repoPath, commitOid, repoPath !== entry.repo) };
  };
  // the repos of one round are read at once, and kept in the order that the code names them
  const keep = (taken: { repoPath: string; commitOid: string; files: SourceFiles }[]) => {
    for (const { repoPath, commitOid, files } of taken) {
      commits[repoPath] = commitOid;
      filesByRepo[repoPath] = files;
    }
  };
  keep([await read(entry.repo, null)]);
  for (;;) {
    const files = mergedTree(entry, filesByRepo);
    const imported = await (input.importedFolders ?? importedTopFolders)(
      files,
      entryModuleOf(entry),
      "the mind's code",
    );
    const unread = imported.filter(({ folder }) => !commits[REPOS + folder]);
    if (unread.length === 0) return { files, commits };
    keep(await Promise.all(unread.map(({ folder, importedBy }) => read(REPOS + folder, importedBy))));
  }
}

export const BIRTH_SEED_KEY = "birth-seed";

export const treeKeyOf = (commits: TreeCommits) =>
  Object.keys(commits)
    .sort()
    .map((repoPath) => `${folderOf(repoPath)}@${commits[repoPath]}`)
    .join(",");

export const isSiblingRepo = (path: string) => /^\/repos\/[^/]+$/.test(path);

export function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let last: Promise<void> = Promise.resolve();
  return (work) => {
    const run = last.then(work);
    last = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}
