// The mind's code as one tree of several repos (tree.ts): which repos a publication reads, what
// the tree looks like to the loader, and what it says when a repo it needs is not there.
import { expect, test } from "vitest";
import { importedTopFolders, readPackage } from "../context/module-resolution.ts";
import { gatheredTree, mergedTree, treeKeyOf } from "./tree.ts";

test("a publication reads the entry repo and every repo that its imports reach, each at one commit, and no other repo", async () => {
  const mind = mindWith({
    "/repos/config": {
      "worker.ts": `import { init } from "../stdlib/init.ts"; import { dashApp } from "../dash/app.ts"; init(dashApp());`,
    },
    // stdlib's own import reaches a third repo, which the entry never names
    "/repos/stdlib": { "init.ts": `import { say } from "../words/say.ts"; export const init = say;` },
    "/repos/dash": { "app.ts": `export const dashApp = () => {};`, "index.html": "<p>the Dash</p>" },
    "/repos/words": { "say.ts": `export const say = () => "hello";` },
    // nothing imports from the kernel's repo: it is never read
    "/repos/kernel": { "README.md": "what only a deploy can change" },
  });

  const tree = await gatheredTree({ entry: CONFIG_WORKER, ...mind.reads });

  expect(tree).toMatchObject({
    commits: {
      "/repos/config": "config@1",
      "/repos/stdlib": "stdlib@1",
      "/repos/dash": "dash@1",
      "/repos/words": "words@1",
    },
    files: {
      "config/worker.ts": expect.stringContaining("../stdlib/init.ts"),
      "stdlib/init.ts": expect.any(String),
      "dash/app.ts": expect.any(String),
      // a repo comes whole: a page is one of its files
      "dash/index.html": "<p>the Dash</p>",
      "words/say.ts": expect.any(String),
    },
  });
  expect(Object.keys(tree.commits)).not.toContain("/repos/kernel");
  expect(mind.read).not.toContain("/repos/kernel");
});

test("the tree's root names the entry module, and takes its npm packages from the entry repo's package.json alone", () => {
  const tree = mergedTree(CONFIG_WORKER, {
    "/repos/config": {
      "worker.ts": "export default class {}",
      "package.json": JSON.stringify({ dependencies: { yjs: "13.6.33" } }),
    },
    "/repos/stdlib": {
      "init.ts": "export const init = () => {};",
      "package.json": JSON.stringify({ dependencies: { diff: "8.0.4" } }),
    },
  });

  expect(readPackage(tree, "the mind's code")).toMatchObject({
    entry: "config/worker.ts",
    dependencies: { yjs: "13.6.33" },
  });
  expect(readPackage(tree, "the mind's code").dependencies).not.toHaveProperty("diff");
});

test("a repo that the code imports from and that has no commit is refused in words that name the file that imports it", async () => {
  const mind = mindWith({
    "/repos/config": { "worker.ts": `import { init } from "../stdlib/init.ts"; init();` },
  });

  await expect(gatheredTree({ entry: CONFIG_WORKER, ...mind.reads })).rejects.toThrow(
    "config/worker.ts imports from /repos/stdlib, which has no commit on main",
  );
});

test("an entry repo with no commit is refused as itself", async () => {
  const mind = mindWith({});

  await expect(gatheredTree({ entry: CONFIG_WORKER, ...mind.reads })).rejects.toThrow(
    "/repos/config has no commit on main",
  );
});

test("the folders that a module's graph imports from are found by reading: code and files, static and dynamic, but no import that is only a type", () => {
  const folders = importedTopFolders(
    {
      "config/worker.ts": [
        `import type { Thing } from "../types-only/thing.ts";`,
        `import page from "../dash/index.html";`,
        `import { helper } from "./helper.ts";`,
        `export const answer = (thing: Thing) => [page, helper(), thing];`,
      ].join("\n"),
      "config/helper.ts": `export const helper = async () => import("../tasks/app.ts");`,
      // not reached from the entry: what it imports is nobody's business
      "config/unused.ts": `import "../elsewhere/x.ts";`,
    },
    "config/worker.ts",
    "the mind's code",
  );

  expect(folders.map(({ folder }) => folder).sort()).toEqual(["config", "dash", "tasks"]);
  expect(folders).toContainEqual({ folder: "tasks", importedBy: "config/helper.ts" });
});

test("the same commits have the same key whatever order they are named in, and another commit has another", () => {
  const key = treeKeyOf({ "/repos/config": "c1", "/repos/stdlib": "s1" });

  expect(treeKeyOf({ "/repos/stdlib": "s1", "/repos/config": "c1" })).toBe(key);
  expect(treeKeyOf({ "/repos/config": "c1", "/repos/stdlib": "s2" })).not.toBe(key);
});

const CONFIG_WORKER = { repo: "/repos/config", module: "worker.ts" };

/** A mind's repos, each with one commit named `<name>@1`, and what a publication read of them. */
function mindWith(repos: Record<string, Record<string, string>>) {
  const read: string[] = [];
  const commitOf = (repoPath: string) => `${repoPath.slice("/repos/".length)}@1`;
  return {
    read,
    reads: {
      commitOf: async (repoPath: string) => (repos[repoPath] ? commitOf(repoPath) : null),
      filesOf: async (repoPath: string, commitOid: string) => {
        expect(commitOid).toBe(commitOf(repoPath));
        read.push(repoPath);
        return repos[repoPath]!;
      },
    },
  };
}
