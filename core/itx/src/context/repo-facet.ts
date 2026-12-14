import { codedError } from "iterate/lib";
import type { ItxExpression } from "iterate/expression";
import type { FacetSpec, PersonAppendRule, RepoFacetRef } from "iterate/api";
import * as v from "valibot";
import { PersonAppends } from "../stream/core-processor.ts";

const DeclaredFacet = v.object({
  className: v.pipe(v.string(), v.minLength(1)),
  mainModule: v.optional(v.pipe(v.string(), v.minLength(1))),
  consumes: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  personAppends: PersonAppends,
});

const RepoFacetRefInput = v.object({
  repo: v.pipe(v.string(), v.startsWith("/repos/")),
  facet: v.pipe(v.string(), v.minLength(1)),
  commitOid: v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/))),
});

export const isRepoFacetRef = (spec: unknown): spec is RepoFacetRef =>
  typeof spec === "object" && spec !== null && "repo" in spec;

export async function facetSpecFromRepo(
  input: unknown,
  read: (call: ItxExpression) => Promise<unknown>,
): Promise<FacetSpec & { consumes?: string[]; personAppends?: PersonAppendRule[] }> {
  const ref = v.safeParse(RepoFacetRefInput, input);
  if (!ref.success)
    throw codedError(
      "INVALID_INPUT",
      `processors.enable(name, { repo, facet, commitOid? }): ${v.summarize(ref.issues)}`,
    );
  const { repo, facet } = ref.output;
  const where = `processors.enable(name, { repo: "${repo}", facet: ${JSON.stringify(facet)} })`;
  const at: ItxExpression = ["itx", ["cd", "/"], "repos", ["get", repo]];
  const commitOid = ref.output.commitOid ?? (await read([...at, ["tip"]]));
  if (typeof commitOid !== "string") throw codedError("INVALID_INPUT", `${where}: ${repo} has no commit`);
  const text = await read([...at, ["readFile", "package.json", { commitOid }]]);
  let manifest: { iterate?: { facets?: unknown }; dependencies?: unknown } | null;
  try {
    manifest = JSON.parse(String(text));
  } catch {
    throw codedError("INVALID_INPUT", `${where}: package.json of ${repo} at ${commitOid} is no JSON`);
  }
  const facets = manifest?.iterate?.facets;
  const declared =
    typeof facets === "object" && facets !== null && Object.hasOwn(facets, facet)
      ? (facets as Record<string, unknown>)[facet]
      : undefined;
  if (declared === undefined)
    throw codedError(
      "INVALID_INPUT",
      `${where}: package.json of ${repo} at ${commitOid} declares no "iterate": { "facets": { ${JSON.stringify(facet)}: { className, mainModule?, consumes?, personAppends? } } }`,
    );
  const parsed = v.safeParse(DeclaredFacet, declared);
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      `${where}: the facet that package.json of ${repo} at ${commitOid} declares: ${v.summarize(parsed.issues)}`,
    );
  const libraries = reposNamedIn(manifest?.dependencies).filter((library) => library !== repo);
  if (libraries.length === 0)
    return { ...parsed.output, source: [...at, ["files", { commitOid }]], cacheKey: `${repo}@${commitOid}` };
  // An app that imports `@repos/<library>` runs on the tree its Worker gets: the app and each
  // library it names, at their tips now (`itx.cd("/").config.appTree`, a pinned source: ../caller.ts).
  // That tree holds each repo's files under its folder; with the facet's mainModule as its `main`
  // it is that module and what it imports, so the facet loads no more than it runs.
  const commits: Record<string, string> = { [repo]: commitOid };
  for (const library of libraries) {
    const tip = await read(["itx", ["cd", "/"], "repos", ["get", library], ["tip"]]);
    if (typeof tip !== "string")
      throw codedError(
        "INVALID_INPUT",
        `${where}: package.json of ${repo} names ${library}, which has no commit`,
      );
    commits[library] = tip;
  }
  const { mainModule } = parsed.output;
  return {
    ...parsed.output,
    ...(mainModule !== undefined && { mainModule: `${repo.slice("/repos/".length)}/${mainModule}` }),
    source: [
      "itx",
      ["cd", "/"],
      "config",
      ["appTree", { app: repo, commits, ...(mainModule !== undefined && { main: mainModule }) }],
    ],
    cacheKey: Object.entries(commits)
      .map(([path, oid]) => `${path}@${oid}`)
      .join("+"),
  };
}

/** The repos of the mind that a package.json's `dependencies` name as `@repos/<name>`, sorted. */
function reposNamedIn(dependencies: unknown): string[] {
  if (typeof dependencies !== "object" || dependencies === null) return [];
  return Object.keys(dependencies)
    .filter((name) => /^@repos\/[a-z0-9][a-z0-9-]*$/.test(name))
    .map((name) => `/repos/${name.slice("@repos/".length)}`)
    .sort();
}
