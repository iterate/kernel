// tree.ts — THE MIND'S CODE IS ONE TREE OF SEVERAL REPOS. `/repos` is the module root: the file
// `init.ts` of `/repos/stdlib` is the module `stdlib/init.ts`, and a file of any repo names it
// `@repos/stdlib/init.ts`. That name works on a laptop too: the importing repo's package.json lists
// `"@repos/stdlib": "../stdlib"`, the folder next door, and an install links it. A publication
// reads the entry repo, then each repo that the entry's imports reach, each at one commit. That
// set of commits is what the mind runs.
import { importedTopFolders, isOwnPackage, type SourceFiles } from "./module-resolution.ts";
import { z } from "zod";

export type TreeEntry = { repo: string; module: string };

/** The commit of each repo in a published tree, by the repo's path. */
export type TreeCommits = Record<string, string>;

const REPOS = "/repos/";
/** The scope under which a repo's package.json names another repo: `@repos/<repo>`. */
const REPOS_SCOPE = "@repos/";
const folderOf = (repoPath: string) => repoPath.slice(REPOS.length);

/** The module that the entry is in the tree: `config/worker.ts`. */
export const entryModuleOf = (entry: TreeEntry) =>
  `${folderOf(entry.repo)}/${entry.module}`;

/** A TEST FILE IS NO PART OF THE MIND'S CODE: a file whose name is `<name>.test.<extension>`
 *  (`size.test.mjs`, `tree.test.ts`), in any folder. The rule is fixed, and no setting changes it.
 *  A publication's tree is one value on the wire, and a value has a limit (32 MiB): a mind's
 *  tests were a fifth of its tree, and nothing loads them. A module that imports such a file does
 *  not resolve: what the code shares with its test goes in a file of another name. */
export const isTestFile = (path: string) => /\.test\.[^./]+$/.test(path);

/** A PACKAGE OF ITS OWN IS NO PART OF THE CODE OF A REPO THAT IMPORTS FROM ITS REPO: a folder
 *  below the repo's root whose package.json says `"iterate": { "importable": false }`
 *  (`isOwnPackage`). Every file under it, at any depth, is left out of the importer's tree, and
 *  its package.json alone stays: an import that names a file in it is refused at the
 *  publication, in words that say why (./module-resolution.ts). The line is the folder's
 *  own word. A package.json without it changes nothing, also when it does not parse: stdlib's
 *  `agent/` has one, and the mind's code imports its files. The repo's root package.json never
 *  counts, and the entry repo comes whole. This one function decides it, for the tree here and
 *  for a repo's own answer (`repo.files({ forImporter: true })`, which reads no such file out):
 *  `paths` are a repo's files from its root, and `contentAt` answers a file's content. Any
 *  other read of the repo (`readFile`, `files()`, `modules({ dir })`) has every file. */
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

/** ONE TREE OUT OF EACH REPO'S FILES, each repo under its own folder, and a `package.json` at the
 *  root that names the entry module. A test file (`isTestFile`) is left out, and so is a package
 *  of its own in a repo that is not the entry's (`leftOutOfAnImporter`). The loader reads that file for the entry and for npm
 *  packages (./module-resolution.ts `readPackage`): the packages and the compatibility
 *  flags are the entry repo's own, and no other repo's `package.json` counts. A line that names
 *  a repo (`reposNamedIn`) is left out: a repo is no npm package. */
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
  const own = filesByRepo[entry.repo]?.["package.json"];
  let manifest: { dependencies?: Record<string, unknown>; compatibilityFlags?: unknown } = {};
  if (typeof own === "string")
    try {
      manifest = JSON.parse(own);
    } catch (error) {
      throw new Error(`${entry.repo}'s package.json is not valid JSON: ${String(error)}`);
    }
  tree["package.json"] = JSON.stringify({
    main: entryModuleOf(entry),
    dependencies:
      manifest.dependencies &&
      Object.fromEntries(
        Object.entries(manifest.dependencies).filter(([name]) => !name.startsWith(REPOS_SCOPE)),
      ),
    compatibilityFlags: manifest.compatibilityFlags,
  });
  return tree;
}

/** THE REPOS THAT A REPO'S package.json NAMES: each line of "dependencies" whose name is
 *  `@repos/<repo>`, as the mind's path of that repo and what the line says of where the repo is
 *  (`../<repo>`, the folder next door). A file that is not there or is not JSON names none: the
 *  loader says what is wrong with it when it reads it. */
export function reposNamedIn(packageJson: string | null): { path: string; from: string }[] {
  let manifest: { dependencies?: unknown } = {};
  try {
    manifest = JSON.parse(packageJson || "{}") || {};
  } catch {
    return [];
  }
  const lines = z.record(z.string(), z.string()).safeParse(manifest.dependencies);
  if (!lines.success) return [];
  return Object.entries(lines.data)
    .filter(([name]) => /^@repos\/[a-z0-9][a-z0-9-]*$/.test(name))
    .map(([name, from]) => ({ path: REPOS + name.slice(REPOS_SCOPE.length), from }));
}

/** WHERE A NAMED REPO IS CLONED FROM AT A BIRTH: what its line says, read beside the entry repo's
 *  own origin as a path is read beside a folder. `../stdlib` beside
 *  `https://git.example.org/repos/config-template` is `https://git.example.org/repos/stdlib`. An
 *  https address is that address. Null for anything else, and for an entry repo that was cloned
 *  from nowhere: such a repo is made empty, and gets its code by a push. An address is worked out
 *  here and at a birth only. From then on each repo keeps its own origin, and `../stdlib` says
 *  no more than "the repo next door". */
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

/** THE TREE A PUBLICATION LOADS: the entry repo, and every repo that the code reached from the
 *  entry module imports from, found by reading. `commitOf` answers the commit to read of a repo,
 *  or null for a repo that has none. A repo that the code imports from and that has no commit is
 *  an error that names the importing file. */
export async function gatheredTree(input: {
  entry: TreeEntry;
  commitOf: (repoPath: string) => Promise<string | null>;
  /** `forImporter`: the repo is not the entry's, so the read may leave out what the tree leaves
   *  out of such a repo (`leftOutOfAnImporter`). A read that answers every file is as good. */
  filesOf: (repoPath: string, commitOid: string, forImporter: boolean) => Promise<SourceFiles>;
  /** `importedTopFolders`, for a caller that reads the tree's code elsewhere (resolution.ts). */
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
    commits[repoPath] = commitOid;
    filesByRepo[repoPath] = await input.filesOf(repoPath, commitOid, repoPath !== entry.repo);
  };
  await read(entry.repo, null);
  for (;;) {
    const files = mergedTree(entry, filesByRepo);
    const imported = await (input.importedFolders ?? importedTopFolders)(
      files,
      entryModuleOf(entry),
      "the mind's code",
    );
    const unread = imported.filter(({ folder }) => !commits[REPOS + folder]);
    if (unread.length === 0) return { files, commits };
    for (const { folder, importedBy } of unread) await read(REPOS + folder, importedBy);
  }
}

/** One name for a set of commits, the same for the same set: what a loaded worker is cached by. */
export const treeKeyOf = (commits: TreeCommits) =>
  Object.keys(commits)
    .sort()
    .map((repoPath) => `${folderOf(repoPath)}@${commits[repoPath]}`)
    .join(",");

/** A repo that sits directly under `/repos`: only such a repo can be part of the mind's code. */
export const isSiblingRepo = (path: string) => /^\/repos\/[^/]+$/.test(path);

/** A queue of one: each `work` starts when the one before it has settled, whatever it answered.
 *  The queue holds no answer: a tree would stay in memory until the next one. */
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
