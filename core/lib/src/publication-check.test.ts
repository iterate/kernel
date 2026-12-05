import { expect, test } from "vitest";
import { failureKind } from "./platform-retry.ts";
import {
  checkPublicationTree,
  checkTreeModules,
  checkWorkerSource,
  MissingRepoError,
  PLATFORM_ENTRIES,
  PROBE_MODULE,
  resolvePublicationModules,
  type SourceFiles,
} from "./publication-check/index.ts";

test("iterate/publication-check is not a platform entry and loaded Workers cannot import it", async () => {
  expect(PLATFORM_ENTRIES as readonly string[]).not.toContain("iterate/publication-check");

  await expect(
    checkWorkerSource({
      files: {
        "package.json": JSON.stringify({ main: "worker.ts" }),
        "worker.ts":
          'import { checkPublicationTree } from "iterate/publication-check"; export default checkPublicationTree;',
      },
      where: "a loaded worker",
    }),
  ).rejects.toThrow(/iterate\/publication-check is not a module loaded workers have/);

  const repos: Record<string, SourceFiles> = {
    "/repos/config": {
      "package.json": JSON.stringify({ main: "worker.ts" }),
      "worker.ts":
        'import { checkPublicationTree } from "iterate/publication-check"; export default checkPublicationTree;',
    },
  };
  await expect(
    checkPublicationTree({
      entry: { repo: "/repos/config", module: "worker.ts" },
      commitOf: async (repo) => (repos[repo] ? "aaaa1111" : null),
      filesOf: async (repo) => repos[repo]!,
    }),
  ).rejects.toThrow(/iterate\/publication-check is not a module loaded workers have/);
});

test("checkPublicationTree resolves a multi-repo tree and reports skipped non-Worker root scripts", async () => {
  const repos: Record<string, SourceFiles> = {
    "/repos/config": {
      "package.json": JSON.stringify({ main: "worker.ts", dependencies: { "@repos/stdlib": "../stdlib" } }),
      "worker.ts": 'import { greet } from "@repos/stdlib/greet.ts"; export default greet;',
      "laptop-script.mjs": 'import fs from "node:fs"; export const read = fs.readFileSync;',
    },
    "/repos/stdlib": {
      "package.json": JSON.stringify({}),
      "greet.ts": 'import { MEMBER_HINT_COOKIE } from "iterate/principal"; export const greet = () => MEMBER_HINT_COOKIE;',
    },
  };
  const result = await checkPublicationTree({
    entry: { repo: "/repos/config", module: "worker.ts" },
    commitOf: async (repo) => (repos[repo] ? "11112222" : null),
    filesOf: async (repo) => repos[repo]!,
  });
  expect(result.entryModule).toBe("config/worker.ts");
  expect(result.commits).toEqual({ "/repos/config": "11112222", "/repos/stdlib": "11112222" });
  expect(result.resolvedCandidates).toEqual(["stdlib/greet.ts"]);
  expect(result.skippedCandidates).toHaveLength(1);
  expect(result.skippedCandidates[0]!.module).toBe("config/laptop-script.mjs");
  expect(result.skippedCandidates[0]!.error).toMatch(/node:fs/);
});

test("checkWorkerSource enforces standalone Worker root boundaries and dependencies", async () => {
  await expect(
    checkWorkerSource({
      files: {
        "package.json": JSON.stringify({ main: "facets.ts" }),
        "facets.ts": 'import { x } from "../outside.ts"; export default x;',
      },
      mainModule: "facets.ts",
      where: "stdlib/agent",
    }),
  ).rejects.toThrow(/above the source's root/);

  await expect(
    checkWorkerSource({
      files: {
        "package.json": JSON.stringify({ main: "facets.ts" }),
        "facets.ts": 'import { parse } from "es-module-lexer/js"; export default parse;',
      },
      mainModule: "facets.ts",
      where: "stdlib/agent",
    }),
  ).rejects.toThrow(/list es-module-lexer/);

  const ok = await checkWorkerSource({
    files: {
      "package.json": JSON.stringify({ main: "facets.ts" }),
      "facets.ts": 'import { z } from "zod"; export const schema = z.string();',
    },
    mainModule: "facets.ts",
    where: "stdlib/agent",
  });
  expect(ok.mainModule).toBe("facets.js");
});

test("resolvePublicationModules matches the mind's candidate order, probe-name refusal, and error handling", async () => {
  const files: SourceFiles = {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts": "export default class {}",
    "config/facets.ts": "export const a = 1;",
    "config/script.ts": "import 'node:fs';",
    "config/missing.ts": "export const b = 2;",
  };
  let asked: string[] = [];
  const result = await resolvePublicationModules(files, async (modules) => {
    asked = modules;
    return {
      "config/worker.ts": { value: "id:worker" },
      "config/facets.ts": { value: "id:facets" },
      "config/script.ts": { error: "node:fs refused" },
    };
  });
  expect(asked).toEqual([
    "config/facets.ts",
    "config/missing.ts",
    "config/script.ts",
    "config/worker.ts",
  ]);
  expect(result.entry).toBe("config/worker.ts");
  expect(result.entryValue).toBe("id:worker");
  expect(result.resolved).toEqual([["config/facets.ts", "id:facets"]]);
  expect(result.skipped).toEqual([
    { module: "config/missing.ts", error: "it was not resolved" },
    { module: "config/script.ts", error: "node:fs refused" },
  ]);

  await expect(
    resolvePublicationModules({ ...files, [PROBE_MODULE]: "export default {};" }, async () => ({})),
  ).rejects.toThrow(`${PROBE_MODULE} is the platform's publication probe: rename that file`);

  await expect(
    resolvePublicationModules(files, async () => ({
      "config/worker.ts": { error: "entry broke" },
    })),
  ).rejects.toThrow("entry broke");
});

test("missing bare dependency in a multi-repo tree names the entry repo's package.json", async () => {
  const repos: Record<string, SourceFiles> = {
    "/repos/config": {
      "package.json": JSON.stringify({ main: "worker.ts", dependencies: { "@repos/stdlib": "../stdlib" } }),
      "worker.ts": 'import { pad } from "@repos/stdlib/jail.ts"; export default pad;',
    },
    "/repos/stdlib": {
      "package.json": JSON.stringify({ dependencies: { "left-pad": "1.3.0" } }),
      "jail.ts": 'import leftPad from "left-pad"; export const pad = leftPad;',
    },
  };
  await expect(
    checkPublicationTree({
      entry: { repo: "/repos/config", module: "worker.ts" },
      commitOf: async (repo) => (repos[repo] ? "11112222" : null),
      filesOf: async (repo) => repos[repo]!,
    }),
  ).rejects.toThrow(/list left-pad in config\/package\.json "dependencies"/);
});

test("checkPublicationTree throws MissingRepoError with structured repoPath and importedBy fields", async () => {
  const repos: Record<string, SourceFiles> = {
    "/repos/config": {
      "package.json": JSON.stringify({ main: "worker.ts" }),
      "worker.ts": 'import app from "@repos/taskboard-app/app.ts"; export default app;',
    },
  };
  const error = await checkPublicationTree({
    entry: { repo: "/repos/config", module: "worker.ts" },
    commitOf: async (repo) => (repos[repo] ? "11112222" : null),
    filesOf: async (repo) => repos[repo]!,
  }).catch((e) => e);
  expect(error).toBeInstanceOf(MissingRepoError);
  expect("code" in error).toBe(false);
  expect(failureKind(error)).toBe("failed");
  expect(error).toMatchObject({
    repoPath: "/repos/taskboard-app",
    importedBy: "config/worker.ts",
  });
});

test("checkTreeModules resolves a list of modules against one tree with shared cache and returns per-module outcomes", async () => {
  const files: SourceFiles = {
    "package.json": JSON.stringify({ main: "config/worker.ts", dependencies: { "es-module-lexer": "2.1.0" } }),
    "config/worker.ts": "export default 1;",
    "stdlib/ok.ts": 'import { z } from "zod"; export const s = z.string();',
    "stdlib/bad.ts": 'import leftPad from "left-pad"; export default leftPad;',
  };
  const outcomes = await checkTreeModules({
    files,
    modules: ["stdlib/ok.ts", "stdlib/bad.ts"],
    where: (mod) => `custom (${mod})`,
  });
  expect(outcomes["stdlib/ok.ts"]).toEqual({
    value: ["node_modules/zod.js", "stdlib/ok.js"],
  });
  expect("error" in outcomes["stdlib/bad.ts"]!).toBe(true);
  if ("error" in outcomes["stdlib/bad.ts"]!) {
    expect(outcomes["stdlib/bad.ts"]!.error).toMatch(/custom \(stdlib\/bad\.ts\):.*list left-pad/);
  }
});
