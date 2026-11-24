// tree.ts — THE MIND'S CODE IS ONE TREE OF SEVERAL REPOS. `/repos` is the module root: the file
// `init.ts` of `/repos/stdlib` is the module `stdlib/init.ts`, so `../stdlib/init.ts` in a file of
// `/repos/config` names it, here and in a folder on a laptop where the repos are cloned side by
// side. A publication reads the entry repo, then each repo that the entry's imports reach, each at
// one commit. That set of commits is what the mind runs.
import { importedTopFolders, type SourceFiles } from "../context/module-resolution.ts";
import type { MindRepos } from "../config.ts";

/** The commit of each repo in a published tree, by the repo's path. */
export type TreeCommits = Record<string, string>;

const REPOS = "/repos/";
const folderOf = (repoPath: string) => repoPath.slice(REPOS.length);

/** The module that the entry is in the tree: `config/worker.ts`. */
export const entryModuleOf = (entry: MindRepos["entry"]) =>
  `${folderOf(entry.repo)}/${entry.module}`;

/** ONE TREE OUT OF EACH REPO'S FILES, each repo under its own folder, and a `package.json` at the
 *  root that names the entry module. The loader reads that file for the entry and for npm
 *  packages (context/module-resolution.ts `readPackage`): the packages and the compatibility
 *  flags are the entry repo's own, and no other repo's `package.json` counts. */
export function mergedTree(
  entry: MindRepos["entry"],
  filesByRepo: Record<string, SourceFiles>,
): SourceFiles {
  const tree: SourceFiles = {};
  for (const [repoPath, files] of Object.entries(filesByRepo))
    for (const [file, content] of Object.entries(files))
      tree[`${folderOf(repoPath)}/${file}`] = content;
  const own = filesByRepo[entry.repo]?.["package.json"];
  let manifest: { dependencies?: unknown; compatibilityFlags?: unknown } = {};
  if (typeof own === "string")
    try {
      manifest = JSON.parse(own);
    } catch (error) {
      throw new Error(`${entry.repo}'s package.json is not valid JSON: ${String(error)}`);
    }
  tree["package.json"] = JSON.stringify({
    main: entryModuleOf(entry),
    dependencies: manifest.dependencies,
    compatibilityFlags: manifest.compatibilityFlags,
  });
  return tree;
}

/** THE TREE A PUBLICATION LOADS: the entry repo, and every repo that the code reached from the
 *  entry module imports from, found by reading. `commitOf` answers the commit to read of a repo,
 *  or null for a repo that has none. A repo that the code imports from and that has no commit is
 *  an error that names the importing file. */
export async function gatheredTree(input: {
  entry: MindRepos["entry"];
  commitOf: (repoPath: string) => Promise<string | null>;
  filesOf: (repoPath: string, commitOid: string) => Promise<SourceFiles>;
}): Promise<{ files: SourceFiles; commits: TreeCommits }> {
  const { entry } = input;
  const commits: TreeCommits = {};
  const filesByRepo: Record<string, SourceFiles> = {};
  const read = async (repoPath: string, importedBy: string | null) => {
    const commitOid = await input.commitOf(repoPath);
    if (!commitOid)
      throw new Error(
        importedBy
          ? `${importedBy} imports from ${repoPath}, which has no commit on main`
          : `${repoPath} has no commit on main`,
      );
    commits[repoPath] = commitOid;
    filesByRepo[repoPath] = await input.filesOf(repoPath, commitOid);
  };
  await read(entry.repo, null);
  for (;;) {
    const files = mergedTree(entry, filesByRepo);
    const unread = importedTopFolders(files, entryModuleOf(entry), "the mind's code").filter(
      ({ folder }) => !commits[REPOS + folder],
    );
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
