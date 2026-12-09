import { redacted } from "iterate/app-config";
import { mindConfigOf } from "iterate/mind-config";
import { z } from "zod";

export const RepoPath = z
  .string()
  .regex(/^\/repos\/[a-z0-9][a-z0-9-]*$/, "a repo path: /repos/<name>");

export const MindRepos = z.object({
  repos: z
    .array(z.object({ path: RepoPath, origin: z.url().nullable(), ref: z.string().optional() }))
    .min(1),
  entry: z.object({ repo: RepoPath, module: z.string().min(1) }),
});
export type MindRepos = z.infer<typeof MindRepos>;

export const ContextFacetConfig = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]+$/, "a subscription name: [A-Za-z0-9_-]+"),
  mainModule: z.string().min(1),
  className: z.string().min(1),
  consumes: z.array(z.string().min(1)).optional(),
  replace: z.boolean().optional(),
});
export type ContextFacetConfig = z.infer<typeof ContextFacetConfig>;

const own = {
  signingKey: redacted(z.string().min(1)),
  ...MindRepos.shape,
  reposRemote: z.url(),
  kernel: z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/), dirty: z.boolean() }),
  contextFacets: z.array(ContextFacetConfig).optional(),
};

export const mindWorkerConfigOf = (env: object) => mindConfigOf(env, own);
