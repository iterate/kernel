import { expect, test } from "vitest";
import type { ItxExpression } from "iterate/expression";
import { facetSpecFromRepo, isRepoFacetRef } from "./repo-facet.ts";

const TIP = "aaaaabbbbbccccc111112222233333aaaaabbbbb";
const OLDER = "bbbbbccccc111112222233333aaaaabbbbbccccc";
const REPO = "/repos/canvas";
const AT = ["itx", ["cd", "/"], "repos", ["get", REPO]];

const CANVAS = {
  className: "CanvasDurableObject",
  mainModule: "backend/canvas.ts",
  consumes: ["events.iterate.com/canvas/shapes-created"],
};

function repoOf(packageJsonAt: Record<string, string | null>, tip: string | null = TIP) {
  const reads: ItxExpression[] = [];
  const read = async (call: ItxExpression) => {
    reads.push(call);
    expect(call.slice(0, 4)).toEqual(AT);
    const [verb, path, options] = call[4] as [string, string?, { commitOid: string }?];
    if (verb === "tip") return tip;
    expect([verb, path]).toEqual(["readFile", "package.json"]);
    return packageJsonAt[options!.commitOid] ?? null;
  };
  return { read, reads };
}

const declaring = (facets: unknown) => JSON.stringify({ name: "@repos/canvas", iterate: { facets } });

test("the spec is the repo's own declaration, its source the repo's files at the tip, read as the caller", async () => {
  const { read, reads } = repoOf({ [TIP]: declaring({ canvas: CANVAS }) });
  expect(await facetSpecFromRepo({ repo: REPO, facet: "canvas" }, read)).toEqual({
    ...CANVAS,
    source: [...AT, ["files", { commitOid: TIP }]],
    cacheKey: `${REPO}@${TIP}`,
  });
  expect(reads).toEqual([
    [...AT, ["tip"]],
    [...AT, ["readFile", "package.json", { commitOid: TIP }]],
  ]);
});

test("commitOid pins the declaration and the source to that commit, and reads no tip", async () => {
  const personAppends = ["events.iterate.com/canvas/shapes-created"];
  const { read, reads } = repoOf({
    [TIP]: declaring({}),
    [OLDER]: declaring({ canvas: { className: "Old", personAppends } }),
  });
  expect(await facetSpecFromRepo({ repo: REPO, facet: "canvas", commitOid: OLDER }, read)).toEqual(
    {
      className: "Old",
      personAppends,
      source: [...AT, ["files", { commitOid: OLDER }]],
      cacheKey: `${REPO}@${OLDER}`,
    },
  );
  expect(reads.map((call) => (call[4] as string[])[0])).toEqual(["readFile"]);
});

test("a repo that declares no such facet, or declares it wrong, is refused with words that say what to declare", async () => {
  const refused = (packageJson: string | null, facet = "canvas", tip: string | null = TIP) =>
    facetSpecFromRepo({ repo: REPO, facet }, repoOf({ [TIP]: packageJson }, tip).read);
  const INVALID = (message: RegExp) =>
    expect.objectContaining({ code: "INVALID_INPUT", message: expect.stringMatching(message) });
  await expect(refused(declaring({ canvas: CANVAS }), "toString")).rejects.toEqual(
    INVALID(/declares no "iterate": \{ "facets": \{ "toString"/),
  );
  await expect(refused(JSON.stringify({ name: "x" }))).rejects.toEqual(INVALID(/declares no/));
  await expect(refused(null)).rejects.toEqual(INVALID(/declares no/));
  await expect(refused("{")).rejects.toEqual(INVALID(/is no JSON/));
  await expect(refused(declaring({ canvas: { mainModule: "x.ts" } }))).rejects.toEqual(
    INVALID(/className/),
  );
  // a source in the declaration is not the repo's own files: refused, never taken
  await expect(refused(declaring({ canvas: { ...CANVAS, source: {} } }))).rejects.toEqual(
    INVALID(/source/),
  );
  await expect(refused(declaring({ canvas: CANVAS }), "canvas", null)).rejects.toEqual(
    INVALID(/has no commit/),
  );
});

test("a ref is refused when it names no repo, a short commit, or carries a spec of its own", async () => {
  const { read, reads } = repoOf({ [TIP]: declaring({ canvas: CANVAS }) });
  for (const ref of [
    { repo: "canvas", facet: "canvas" },
    { repo: REPO, facet: "canvas", commitOid: "aaaaabb" },
    { repo: REPO, facet: "canvas", consumes: [] },
    { repo: REPO },
  ])
    await expect(facetSpecFromRepo(ref, read)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(reads).toEqual([]);
});

test("a spec is a ref when it names a repo", () => {
  expect(isRepoFacetRef({ repo: REPO, facet: "canvas" })).toBe(true);
  expect(isRepoFacetRef({ ...CANVAS, source: {} })).toBe(false);
  expect(isRepoFacetRef(undefined)).toBe(false);
});
