import { redacted } from "iterate/app-config";
import { GadgetStorage, mindConfigOf } from "iterate/mind-config";
import * as v from "valibot";

export const RepoPath = v.pipe(v.string(), v.regex(/^\/repos\/[a-z0-9][a-z0-9-]*$/, "a repo path: /repos/<name>"));

export const MindRepos = v.object({
  repos: v.pipe(v.array(v.object({ path: RepoPath, origin: v.nullable(v.pipe(v.string(), v.url())), ref: v.optional(v.string()) })), v.minLength(1)),
  entry: v.object({ repo: RepoPath, module: v.pipe(v.string(), v.minLength(1)) }),
});
export type MindRepos = v.InferOutput<typeof MindRepos>;

export const ContextFacetConfig = v.object({
  name: v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]+$/, "a subscription name: [A-Za-z0-9_-]+")),
  mainModule: v.pipe(v.string(), v.minLength(1)),
  className: v.pipe(v.string(), v.minLength(1)),
  consumes: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  replace: v.optional(v.boolean()),
});
export type ContextFacetConfig = v.InferOutput<typeof ContextFacetConfig>;

const own = {
  gadgetStorage: GadgetStorage,
  signingKey: redacted(v.pipe(v.string(), v.minLength(1))),
  ...MindRepos.entries,
  reposRemote: v.pipe(v.string(), v.url()),
  kernel: v.object({ commit: v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/)), dirty: v.boolean() }),
  contextFacets: v.optional(v.array(ContextFacetConfig)),
};

export const mindWorkerConfigOf = (env: object) => mindConfigOf(env, own);
