import { expect, test } from "vitest";
import { gatheredTree } from "./tree.ts";

test("gatheredTree reads the repos that the code imports at once, and keeps them in the order it names them", async () => {
  const started: string[] = [];
  const opened: Record<string, () => void> = {};
  const tree = gatheredTree({
    entry: { repo: "/repos/config", module: "worker.ts" },
    commitOf: async (repoPath) => `commit of ${repoPath}`,
    filesOf: async (repoPath) => {
      started.push(repoPath);
      if (repoPath !== "/repos/config") await new Promise<void>((open) => (opened[repoPath] = open));
      return { "index.ts": `export const at = ${JSON.stringify(repoPath)};` };
    },
    importedFolders: async (files) =>
      files["stdlib/index.ts"] ? [] : [{ folder: "stdlib", importedBy: "config" }, { folder: "ui", importedBy: "config" }],
  });
  await expect.poll(() => started).toEqual(["/repos/config", "/repos/stdlib", "/repos/ui"]);
  opened["/repos/ui"]!();
  opened["/repos/stdlib"]!();
  const { commits } = await tree;
  expect(Object.keys(commits)).toEqual(["/repos/config", "/repos/stdlib", "/repos/ui"]);
});
