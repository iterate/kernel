// The mind's code as one tree of several repos (./tree.ts): which repos a publication reads, what
// the tree looks like to the loader, and what it says when a repo it needs is not there.
import { expect, test } from "vitest";
import { failureKind } from "../platform-retry.ts";
import {
  gatheredTree,
  importedTopFolders,
  isTestFile,
  legacyModuleIdentityOfResolved,
  mergedTree,
  MissingRepoError,
  moduleIdentityOfResolved,
  oneAtATime,
  originBeside,
  readPackage,
  reposNamedIn,
  resolveModules,
  treeKeyOf,
} from "./index.ts";

test("a publication reads the entry repo and every repo that its imports reach, each at one commit, and no other repo", async () => {
  const mind = mindWith({
    "/repos/config": {
      "worker.ts": `import { init } from "@repos/stdlib/init.ts"; import { dashApp } from "@repos/dash/app.ts"; init(dashApp());`,
    },
    // stdlib's own import reaches a third repo, which the entry never names
    "/repos/stdlib": {
      "init.ts": `import { say } from "@repos/words/say.ts"; export const init = say;`,
    },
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
      "config/worker.ts": expect.stringContaining("@repos/stdlib/init.ts"),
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

test("the tree's root names the entry module and merges non-@repos npm packages from imported repos, with the entry repo winning conflicts", () => {
  const tree = mergedTree(CONFIG_WORKER, {
    "/repos/config": {
      "worker.ts": "export default class {}",
      "package.json": JSON.stringify({
        dependencies: { yjs: "13.6.33", "es-module-lexer": "2.1.0", "@repos/stdlib": "../stdlib" },
      }),
    },
    "/repos/stdlib": {
      "init.ts": "export const init = () => {};",
      "package.json": JSON.stringify({
        dependencies: {
          "es-module-lexer": "^2.1.0",
          "postal-mime": "4.0.0",
          diff: "8.0.4",
          "@repos/other": "../other",
        },
      }),
    },
    "/repos/docs": {
      "doc.ts": "export const doc = 1;",
      "package.json": JSON.stringify({
        dependencies: { diff: "8.0.4", "es-module-lexer": "2.0.0" },
      }),
    },
  });

  expect(readPackage(tree, "the mind's code")).toMatchObject({
    entry: "config/worker.ts",
    dependencies: {
      diff: "8.0.4",
      "es-module-lexer": "2.1.0",
      "postal-mime": "4.0.0",
      yjs: "13.6.33",
    },
  });

  const withoutEntryManifest = mergedTree(CONFIG_WORKER, {
    "/repos/config": { "worker.ts": "export default class {}" },
    "/repos/stdlib": {
      "email.ts": "export const email = 1;",
      "package.json": JSON.stringify({ dependencies: { "postal-mime": "4.0.0" } }),
    },
  });
  expect(readPackage(withoutEntryManifest, "the mind's code").dependencies).toEqual({
    "postal-mime": "4.0.0",
  });
});

test("conflicting dependency versions across imported repos are refused loudly unless the entry repo picks one, and invalid imported package.json throws", () => {
  const repos = {
    "/repos/config": { "worker.ts": "export default class {}" },
    "/repos/b": {
      "b.ts": "export const b = 1;",
      "package.json": JSON.stringify({ dependencies: { diff: "8.0.4" } }),
    },
    "/repos/a": {
      "a.ts": "export const a = 1;",
      "package.json": JSON.stringify({ dependencies: { diff: "7.0.0" } }),
    },
  };
  expect(() => mergedTree(CONFIG_WORKER, repos)).toThrow(
    `/repos/a lists diff as "7.0.0" and /repos/b lists "8.0.4"; list diff in /repos/config's package.json to pick one`,
  );
  expect(() =>
    mergedTree(CONFIG_WORKER, {
      "/repos/config": { "worker.ts": "export default class {}" },
      "/repos/stdlib": { "init.ts": "export const x = 1;", "package.json": "{not json" },
    }),
  ).toThrow("/repos/stdlib's package.json is not valid JSON");
});

test("an imported repo's npm package resolves via esm.sh for its module while existing entry modules keep their own: and legacy identities", async () => {
  const fetched: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    fetched.push(url);
    return new Response("export default class {};\n", {
      headers: { "content-type": "application/javascript" },
    });
  };
  const platform = { modules: {}, imports: {} };
  const baseOpts = {
    platform,
    store: { get: async () => null, put: async () => {} },
    fetch: fakeFetch,
    where: "the mind's code",
  };
  const configRepo = {
    "worker.ts": `import lex from "es-module-lexer"; export default lex;`,
    "package.json": JSON.stringify({
      dependencies: { "es-module-lexer": "2.1.0", "@repos/stdlib": "../stdlib" },
    }),
  };
  const before = mergedTree(CONFIG_WORKER, {
    "/repos/config": configRepo,
    "/repos/stdlib": { "email.ts": `import PostalMime from "postal-mime"; export default PostalMime;` },
  });
  const after = mergedTree(CONFIG_WORKER, {
    "/repos/config": configRepo,
    "/repos/stdlib": {
      "email.ts": `import PostalMime from "postal-mime"; export default PostalMime;`,
      "package.json": JSON.stringify({
        dependencies: { "es-module-lexer": "^2.1.0", "postal-mime": "4.0.0" },
      }),
    },
  });

  const workerBefore = await resolveModules(before, baseOpts);
  const workerAfter = await resolveModules(after, baseOpts);
  expect(await moduleIdentityOfResolved(workerAfter)).toBe(
    await moduleIdentityOfResolved(workerBefore),
  );
  expect(await legacyModuleIdentityOfResolved(workerAfter, platform)).toBe(
    await legacyModuleIdentityOfResolved(workerBefore, platform),
  );
  expect(fetched.every((url) => url.startsWith("https://esm.sh/es-module-lexer@2.1.0?"))).toBe(
    true,
  );

  fetched.length = 0;
  const email = await resolveModules(after, { ...baseOpts, mainModule: "stdlib/email.ts" });
  expect(email.dependencies).toEqual({ "postal-mime": "4.0.0" });
  expect(fetched).toEqual([
    "https://esm.sh/postal-mime@4.0.0?target=es2022&external=cloudflare%3Aemail%2Ccloudflare%3Asockets%2Ccloudflare%3Aworkers",
  ]);
});

test("a test file is no part of the tree, in the entry repo and in a repo that it imports from: `<name>.test.<extension>` in any folder, and no other file", async () => {
  const mind = mindWith({
    "/repos/config": {
      "worker.ts": `import { init } from "@repos/stdlib/init.ts"; init();`,
      "worker.test.ts": "test of the worker",
      "apps/tasks/board.test.mjs": "test of the board",
      "apps/tasks/board.ts": "export const board = [];",
      // none of these is named as a test is: each stays
      "apps/tasks/test/register.mjs": "a helper of the tests",
      "apps/tasks/latest.ts": "export const latest = 1;",
      "apps/tasks/contest.test-data.json": "{}",
      "test.ts": "export const test = 1;",
    },
    "/repos/stdlib": {
      "init.ts": "export const init = () => {};",
      "init.test.tsx": "test of init",
    },
  });

  const tree = await gatheredTree({ entry: CONFIG_WORKER, ...mind.reads });

  expect(Object.keys(tree.files).sort()).toEqual([
    "config/apps/tasks/board.ts",
    "config/apps/tasks/contest.test-data.json",
    "config/apps/tasks/latest.ts",
    "config/apps/tasks/test/register.mjs",
    "config/test.ts",
    "config/worker.ts",
    "package.json",
    "stdlib/init.ts",
  ]);
  // a folder whose name ends as a test file's does is a folder: the rule reads the file's name
  expect(isTestFile("apps/x.test.d/page.ts")).toBe(false);
  expect(isTestFile("apps/x.test.d/page.test.js")).toBe(true);
});

test("a folder that says it is a package of its own stays out of the tree of a repo that imports from its repo, but for its package.json; any other folder with a package.json comes whole, and so does the entry repo", async () => {
  const ownPackage = JSON.stringify({ name: "ui-react", iterate: { importable: false } });
  const mind = mindWith({
    "/repos/config": {
      "worker.ts": `import { init } from "@repos/stdlib/init.ts"; import { live } from "@repos/stdlib/ui/live.js"; init(live);`,
      // the entry repo's own package of its own: the rule is for a repo that is imported from
      "tools/bridge/package.json": ownPackage,
      "tools/bridge/main.ts": "export const bridge = 1;",
    },
    "/repos/stdlib": {
      // the repo's root package.json is the repo's: it never makes the repo a package of its own
      "package.json": JSON.stringify({ name: "@repos/stdlib", iterate: { importable: false } }),
      "init.ts": `import { start } from "./agent/start.ts"; export const init = start;`,
      // a package.json that does not say it: a source of its own that the mind's code imports
      "agent/package.json": JSON.stringify({ name: "agent", main: "facets.ts" }),
      "agent/start.ts": "export const start = () => {};",
      "ui/live.js": "export const live = 1;",
      "ui/react/package.json": ownPackage,
      "ui/react/src/app.tsx": "export const App = () => null;",
      // deeper down, a package.json without the line brings no file back
      "ui/react/src/deep/package.json": JSON.stringify({ name: "deep" }),
      "ui/react/src/deep/button.tsx": "export const Button = () => null;",
      // a folder whose name only begins as the package's does
      "ui/reactions.ts": "export const reactions = [];",
      // no line that the rule reads: each folder stays, and nothing throws
      "odd/a/package.json": "not JSON, though it says \"importable\"",
      "odd/a/x.ts": "export const x = 1;",
      "odd/b/package.json": JSON.stringify({ iterate: "importable" }),
      "odd/b/x.ts": "export const x = 1;",
      "odd/c/package.json": JSON.stringify({ iterate: { importable: true } }),
      "odd/c/x.ts": "export const x = 1;",
      "odd/d/package.json": JSON.stringify({ importable: false }),
      "odd/d/x.ts": "export const x = 1;",
    },
  });
  const asked: [string, boolean][] = [];
  const filesOf = async (repoPath: string, commitOid: string, forImporter: boolean) => {
    asked.push([repoPath, forImporter]);
    return mind.reads.filesOf(repoPath, commitOid);
  };

  const tree = await gatheredTree({ entry: CONFIG_WORKER, ...mind.reads, filesOf });

  // the read of a repo is told whether the repo is the entry's: a repo's own answer leaves the
  // same files out (`repo.files({ forImporter: true })`)
  expect(asked).toEqual([
    ["/repos/config", false],
    ["/repos/stdlib", true],
  ]);
  expect(Object.keys(tree.files).sort()).toEqual([
    "config/tools/bridge/main.ts",
    "config/tools/bridge/package.json",
    "config/worker.ts",
    "package.json",
    "stdlib/agent/package.json",
    "stdlib/agent/start.ts",
    "stdlib/init.ts",
    "stdlib/odd/a/package.json",
    "stdlib/odd/a/x.ts",
    "stdlib/odd/b/package.json",
    "stdlib/odd/b/x.ts",
    "stdlib/odd/c/package.json",
    "stdlib/odd/c/x.ts",
    "stdlib/odd/d/package.json",
    "stdlib/odd/d/x.ts",
    "stdlib/package.json",
    "stdlib/ui/live.js",
    "stdlib/ui/react/package.json",
    "stdlib/ui/reactions.ts",
  ]);
  // what the mind reads back for a load (durable-object.ts `tree`) is the same tree
  expect(
    mergedTree(CONFIG_WORKER, {
      "/repos/config": await mind.reads.filesOf("/repos/config", "config@1"),
      "/repos/stdlib": await mind.reads.filesOf("/repos/stdlib", "stdlib@1"),
    }),
  ).toEqual(tree.files);
  // a Worker whose entry repo is stdlib has its own package whole
  expect(
    Object.keys(
      mergedTree(
        { repo: "/repos/stdlib", module: "init.ts" },
        { "/repos/stdlib": await mind.reads.filesOf("/repos/stdlib", "stdlib@1") },
      ),
    ),
  ).toEqual(
    expect.arrayContaining(["stdlib/ui/react/src/app.tsx", "stdlib/ui/react/src/deep/button.tsx"]),
  );
});

test("an import of a file in a package of its own of another repo is refused at the resolution, in words that say why and what to do", async () => {
  const mind = mindWith({
    "/repos/config": {
      "worker.ts": `import { App } from "@repos/stdlib/ui/react/src/app.tsx"; export default App;`,
    },
    "/repos/stdlib": {
      "ui/react/package.json": JSON.stringify({ iterate: { importable: false } }),
      "ui/react/src/app.tsx": "export const App = () => null;",
    },
  });
  const tree = await gatheredTree({ entry: CONFIG_WORKER, ...mind.reads });
  const options = {
    platform: { modules: {}, imports: {} },
    store: { get: async () => null, put: async () => {} },
    fetch: () => Promise.reject(new Error("no network in this test")),
    where: "the mind's code",
  };

  await expect(resolveModules(tree.files, options)).rejects.toThrow(
    `the mind's code: config/worker.ts imports @repos/stdlib/ui/react/src/app.tsx, which is in stdlib/ui/react, a package of its own that is no part of an importer's tree (stdlib/ui/react/package.json says "iterate": { "importable": false }): move the module out of stdlib/ui/react, or take that line out of its package.json. An import that is only a type is fine`,
  );
  // a folder import of it, or of a folder in it, is refused in the same words
  await expect(
    resolveModules(
      {
        ...tree.files,
        "config/worker.ts": `import files from "@repos/stdlib/ui/react/"; export default files;`,
      },
      options,
    ),
  ).rejects.toThrow("which is in stdlib/ui/react, a package of its own");
  // An import that is only a type names no module: a mind's kind file takes its type from the
  // package, in each form that the transpiler drops.
  const typesOnly = await resolveModules(
    {
      ...tree.files,
      "config/worker.ts": [
        `import type { AgentKind } from "@repos/stdlib/ui/react/src/types.ts";`,
        `import { type Props } from "@repos/stdlib/ui/react/src/app.tsx";`,
        `import { View } from "@repos/stdlib/ui/react/src/view.ts";`,
        `export default (kind: AgentKind, props: Props, view: View) => [kind, props, view];`,
      ].join("\n"),
    },
    options,
  );
  expect(Object.keys(typesOnly.modules)).toEqual(["config/worker.js"]);
  // a file that is nowhere is still no such file
  await expect(
    resolveModules(
      { ...tree.files, "config/worker.ts": `import x from "@repos/stdlib/ui/gone.ts"; export default x;` },
      options,
    ),
  ).rejects.toThrow("and there is no such file");
});

test("a repo that the code imports from and that has no commit is refused in words that name the file that imports it", async () => {
  const mind = mindWith({
    "/repos/config": { "worker.ts": `import { init } from "@repos/stdlib/init.ts"; init();` },
  });

  const error = await gatheredTree({ entry: CONFIG_WORKER, ...mind.reads }).catch((e) => e);
  expect(error).toBeInstanceOf(MissingRepoError);
  expect("code" in error).toBe(false);
  expect(failureKind(error)).toBe("failed");
  expect(error).toMatchObject({
    repoPath: "/repos/stdlib",
    importedBy: "config/worker.ts",
    message: "config/worker.ts imports from /repos/stdlib, which has no commit on main",
  });
});

test("a relative import that leaves its repo is refused, in words that give the name to write", async () => {
  const mind = mindWith({
    "/repos/config": { "worker.ts": `import { init } from "../stdlib/init.ts"; init();` },
    "/repos/stdlib": { "init.ts": `export const init = () => {};` },
  });

  await expect(gatheredTree({ entry: CONFIG_WORKER, ...mind.reads })).rejects.toThrow(
    "config/worker.ts imports ../stdlib/init.ts, which is outside its own repo: write @repos/stdlib/init.ts",
  );
});

test("an entry repo with no commit is refused as itself", async () => {
  const mind = mindWith({});

  const error = await gatheredTree({ entry: CONFIG_WORKER, ...mind.reads }).catch((e) => e);
  expect(error).toBeInstanceOf(MissingRepoError);
  expect("code" in error).toBe(false);
  expect(failureKind(error)).toBe("failed");
  expect(error).toMatchObject({
    repoPath: "/repos/config",
    importedBy: null,
    message: "/repos/config has no commit on main",
  });
});

test("the repos that a module's graph imports from are found by reading: code and files, static and dynamic, but no import that is only a type", async () => {
  const folders = await importedTopFolders(
    {
      "config/worker.ts": [
        `import type { Thing } from "@repos/types-only/thing.ts";`,
        `import page from "@repos/dash/index.html";`,
        `import { helper } from "./helper.ts";`,
        `export const answer = (thing: Thing) => [page, helper(), thing];`,
      ].join("\n"),
      "config/helper.ts": `export const helper = async () => import("@repos/tasks/app.ts");`,
      // not reached from the entry: what it imports is nobody's business
      "config/unused.ts": `import "@repos/elsewhere/x.ts";`,
    },
    "config/worker.ts",
    "the mind's code",
  );

  expect(folders.map(({ folder }) => folder).sort()).toEqual(["dash", "tasks"]);
  expect(folders).toContainEqual({ folder: "tasks", importedBy: "config/helper.ts" });
});

test("the repos that a package.json names are its dependencies under @repos, each with what its line says of where the repo is", () => {
  const packageJson = JSON.stringify({
    main: "worker.ts",
    dependencies: {
      yjs: "13.6.33",
      "@repos/stdlib": "../stdlib",
      "@repos/words": "https://git.elsewhere.org/repos/words",
    },
  });

  expect(reposNamedIn(packageJson)).toEqual([
    { path: "/repos/stdlib", from: "../stdlib" },
    { path: "/repos/words", from: "https://git.elsewhere.org/repos/words" },
  ]);
  // a repo with no package.json, or one that does not parse, names none: the loader says what is wrong
  expect(reposNamedIn(null)).toEqual([]);
  expect(reposNamedIn("not JSON")).toEqual([]);
});

test("at a birth a named repo comes from beside where the entry repo came from, an address is itself, and with no origin there is nowhere", () => {
  const config = "https://git.example.org/repos/config-template";

  expect(originBeside(config, "../stdlib")).toBe("https://git.example.org/repos/stdlib");
  expect(originBeside(`${config}/`, "../stdlib")).toBe("https://git.example.org/repos/stdlib");
  expect(originBeside(config, "https://git.elsewhere.org/repos/words")).toBe(
    "https://git.elsewhere.org/repos/words",
  );
  // an entry repo that was cloned from nowhere: its named repos are made empty
  expect(originBeside(null, "../stdlib")).toBeNull();
  // what another tool means by a line is not an address
  expect(originBeside(config, "link:../stdlib")).toBeNull();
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

test("one at a time: a work starts when the one before it settled, also after one that threw", async () => {
  const queue = oneAtATime();
  const seen: string[] = [];
  const work =
    (name: string, fails = false) =>
    async () => {
      seen.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 1));
      seen.push(`end ${name}`);
      if (fails) throw new Error(name);
      return name;
    };
  const answers = await Promise.allSettled([
    queue(work("a")),
    queue(work("b", true)),
    queue(work("c")),
  ]);
  expect(seen).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  expect(answers.map((answer) => answer.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
});
