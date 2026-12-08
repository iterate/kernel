import { codedError } from "iterate/lib";
import type { ItxExpression } from "iterate/expression";
import type { FacetSpec, PersonAppendRule, PersonsPolicy, RepoFacetRef } from "iterate/api";
import { z } from "zod";
import { PersonAppends, PersonsPolicySchema } from "../stream/core-processor.ts";

const DeclaredFacet = z.strictObject({
  className: z.string().min(1),
  mainModule: z.string().min(1).optional(),
  consumes: z.array(z.string().min(1)).optional(),
  personAppends: PersonAppends,
  persons: PersonsPolicySchema,
});

const RepoFacetRefInput = z.strictObject({
  repo: z.string().startsWith("/repos/"),
  facet: z.string().min(1),
  commitOid: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  persons: PersonsPolicySchema,
});

export const isRepoFacetRef = (spec: unknown): spec is RepoFacetRef =>
  typeof spec === "object" && spec !== null && "repo" in spec;

export async function facetSpecFromRepo(
  input: unknown,
  read: (call: ItxExpression) => Promise<unknown>,
): Promise<
  FacetSpec & { consumes?: string[]; personAppends?: PersonAppendRule[]; persons?: PersonsPolicy }
> {
  const ref = RepoFacetRefInput.safeParse(input);
  if (!ref.success)
    throw codedError(
      "INVALID_INPUT",
      `processors.enable(name, { repo, facet, commitOid?, persons? }): ${z.prettifyError(ref.error)}`,
    );
  const { repo, facet } = ref.data;
  const where = `processors.enable(name, { repo: "${repo}", facet: ${JSON.stringify(facet)} })`;
  const at: ItxExpression = ["itx", ["cd", "/"], "repos", ["get", repo]];
  const commitOid = ref.data.commitOid ?? (await read([...at, ["tip"]]));
  if (typeof commitOid !== "string")
    throw codedError("INVALID_INPUT", `${where}: ${repo} has no commit`);
  const text = await read([...at, ["readFile", "package.json", { commitOid }]]);
  let facets: unknown;
  try {
    facets = (JSON.parse(String(text)) as { iterate?: { facets?: unknown } } | null)?.iterate
      ?.facets;
  } catch {
    throw codedError("INVALID_INPUT", `${where}: package.json of ${repo} at ${commitOid} is no JSON`);
  }
  const declared =
    typeof facets === "object" && facets !== null && Object.hasOwn(facets, facet)
      ? (facets as Record<string, unknown>)[facet]
      : undefined;
  if (declared === undefined)
    throw codedError(
      "INVALID_INPUT",
      `${where}: package.json of ${repo} at ${commitOid} declares no "iterate": { "facets": { ${JSON.stringify(facet)}: { className, mainModule?, consumes?, personAppends?, persons? } } }`,
    );
  const parsed = DeclaredFacet.safeParse(declared);
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      `${where}: the facet that package.json of ${repo} at ${commitOid} declares: ${z.prettifyError(parsed.error)}`,
    );
  const persons = ref.data.persons ?? parsed.data.persons;
  return {
    ...parsed.data,
    ...(persons && { persons }),
    source: [...at, ["files", { commitOid }]],
    cacheKey: `${repo}@${commitOid}`,
  };
}
