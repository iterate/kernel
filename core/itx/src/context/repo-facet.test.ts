// processors.enable(name, { repo, facet }) runs a facet on what its repo is: its own files, or, for
// an app that names `@repos/<library>`, the tree its Worker gets (./repo-facet.ts).
import type { ItxExpression } from "iterate/expression";
import { expect, test } from "vitest";
import { facetSpecFromRepo } from "./repo-facet.ts";

const APP = "a".repeat(40);
const STDLIB = "b".repeat(40);
const facets = { meld: { className: "Meld", mainModule: "meld-facet.ts", consumes: ["*"] } };

function reposWith(packageJson: object, tips: Record<string, string> = {}) {
  const reads: ItxExpression[] = [];
  const read = async (call: ItxExpression) => {
    reads.push(call);
    const [, , , get, step] = call as [string, unknown, string, [string, string], [string, ...unknown[]]];
    if (step[0] === "readFile") return JSON.stringify(packageJson);
    return { "/repos/meld-app": APP, ...tips }[get[1]] ?? null;
  };
  return { read, reads };
}

test("an app that names no library runs on its own files at its commit", async () => {
  const { read } = reposWith({ iterate: { facets }, dependencies: { valibot: "1" } });
  expect(await facetSpecFromRepo({ repo: "/repos/meld-app", facet: "meld" }, read)).toEqual({
    className: "Meld",
    mainModule: "meld-facet.ts",
    consumes: ["*"],
    source: ["itx", ["cd", "/"], "repos", ["get", "/repos/meld-app"], ["files", { commitOid: APP }]],
    cacheKey: `/repos/meld-app@${APP}`,
  });
});

test("an app that names @repos/stdlib runs on what its mainModule imports of its app tree, with stdlib at its tip", async () => {
  const { read } = reposWith(
    { iterate: { facets }, dependencies: { "@repos/stdlib": "../stdlib", "@repos/meld-app": "." } },
    { "/repos/stdlib": STDLIB },
  );
  expect(await facetSpecFromRepo({ repo: "/repos/meld-app", facet: "meld" }, read)).toEqual({
    className: "Meld",
    mainModule: "meld-app/meld-facet.ts",
    consumes: ["*"],
    source: [
      "itx",
      ["cd", "/"],
      "config",
      [
        "appTree",
        {
          app: "/repos/meld-app",
          commits: { "/repos/meld-app": APP, "/repos/stdlib": STDLIB },
          main: "meld-facet.ts",
        },
      ],
    ],
    cacheKey: `/repos/meld-app@${APP}+/repos/stdlib@${STDLIB}`,
  });
});

test("a facet with no mainModule runs on its whole app tree", async () => {
  const { read } = reposWith(
    {
      iterate: { facets: { meld: { className: "Meld" } } },
      dependencies: { "@repos/stdlib": "../stdlib" },
    },
    { "/repos/stdlib": STDLIB },
  );
  const spec = await facetSpecFromRepo({ repo: "/repos/meld-app", facet: "meld" }, read);
  expect(spec.source).toEqual([
    "itx",
    ["cd", "/"],
    "config",
    ["appTree", { app: "/repos/meld-app", commits: { "/repos/meld-app": APP, "/repos/stdlib": STDLIB } }],
  ]);
});

test("a library with no commit is refused by name", async () => {
  const { read } = reposWith({ iterate: { facets }, dependencies: { "@repos/stdlib": "../stdlib" } });
  await expect(facetSpecFromRepo({ repo: "/repos/meld-app", facet: "meld" }, read)).rejects.toThrow(
    "names /repos/stdlib, which has no commit",
  );
});
