// The probe admits a tree of the mind's repos (tree.ts): its entry module's default export is an
// `IterateConfigEntrypoint` that constructs. Only the platform writes the pointer, `itx.config`
// (caller.ts `refuseNonPlatformWrites`).
import type { ItxExpression } from "iterate/expression";
import type { StreamEventInput } from "iterate/stream/processor";
import { z } from "zod";
import type { WorkerManifest } from "core-itx";
import { MindRepos } from "../config.ts";
import { readPackage } from "../context/module-resolution.ts";
import { gatheredTree, type TreeCommits } from "./tree.ts";

// Files by path: text, or `{ base64 }` for a file that is not text. One repo's at a commit, or
// the tree of several repos.
type RepoFiles = Record<string, string | { base64: string }>;

/** Why a module did not resolve: the code's own fault. */
export type ModuleIdentities = Record<string, { identity: string } | { error: string }>;

/** THE MODULE RESOLUTION OF ONE TREE, for the steps of one publication (resolution.ts). */
export type TreeResolver = Disposable & {
  /** The identity of each module, and why for one that does not resolve. */
  identitiesOf(modules: string[]): Promise<ModuleIdentities>;
  // resolves the probe's graph where the probe's load reads it; a failure leaves the load to resolve it
  keepProbeResolved(module: string, code: string): Promise<void>;
  // keeps each module's files where a load under its identity reads them; a failed write is logged
  keepModules(...mainModules: string[]): Promise<void>;
};

/** What a publication is asked to admit: the entry, the commit that asked for it, and the repos
 *  that the mind has. */
export const PublicationAsked = z.object({
  entry: MindRepos.shape.entry,
  commit: z.object({ path: z.string().min(1), commitOid: z.string().min(1) }),
  repos: z.array(z.string()),
});
export type PublicationAsked = z.infer<typeof PublicationAsked>;

/** A tree that the probe admitted: the commit of each repo, and what the pointer says of it. */
export type AdmittedTree = {
  commits: TreeCommits;
  mainModule: string;
  modules: WorkerManifest["modules"];
  missing: ConfigMethod[];
};

export type MindPublisher = {
  /** The newest commit of the repo's `main`, or null when it has none. */
  head(repoPath: string): Promise<string | null>;
  /** `admittedTree`, run where a whole tree may be held: never in `/` (resolution.ts). */
  admitted(asked: PublicationAsked): Promise<AdmittedTree>;
  appendAsPlatform(...events: StreamEventInput[]): Promise<unknown>;
};

/** What reads, resolves and probes a tree. Each of `files`, `importedFolders`, `resolution` and
 *  `probe` holds the whole tree. */
export type TreeReader = {
  head: MindPublisher["head"];
  files(repoPath: string, commitOid: string): Promise<RepoFiles>;
  /** `importedTopFolders` (context/module-resolution.ts). */
  importedFolders(
    files: RepoFiles,
    entry: string,
    where: string,
  ): Promise<{ folder: string; importedBy: string }[]>;
  resolution(files: RepoFiles): Promise<TreeResolver>;
  probe(files: RepoFiles, mainModule: string): Promise<unknown>;
};

/** ONE LOOK AT WHAT THE REPOS HOLD NOW: the commit that asked is read as itself, every other repo
 *  that the entry's imports reach at its tip, and the tree is probed. A refusal is thrown as an
 *  Error, a platform failure as itself. */
export async function admittedTree(
  asked: PublicationAsked,
  reader: TreeReader,
): Promise<AdmittedTree> {
  const { files, commits } = await gatheredTree({
    entry: asked.entry,
    // a repo the mind does not have has no commit: the tree's error names who imports from it
    commitOf: async (repoPath) => {
      if (repoPath === asked.commit.path) return asked.commit.commitOid;
      return asked.repos.includes(repoPath) ? await reader.head(repoPath) : null;
    },
    filesOf: (repoPath, commitOid) => reader.files(repoPath, commitOid),
    importedFolders: (tree, entry, where) => reader.importedFolders(tree, entry, where),
  });
  return { commits, ...(await probedConfig(files, reader)) };
}

// A platform failure on the way (a module lock, the probe's load) throws as itself: the follower
// meets it again.
export async function probedConfig(
  files: RepoFiles,
  publisher: Pick<TreeReader, "resolution" | "probe">,
): Promise<{
  mainModule: string;
  modules: WorkerManifest["modules"];
  missing: ConfigMethod[];
}> {
  const { entry } = readPackage(files, "the mind's code");
  if (Object.hasOwn(files, PROBE_MODULE))
    throw new Error(`${PROBE_MODULE} is the platform's publication probe: rename that file`);
  using resolver = await publisher.resolution(files);
  // The entry must load. Any other file at a repo's root is one of the mind's modules only when
  // it loads as a Worker's module: a script for a laptop that sits there is left out, and no
  // facet's class can live in it.
  const candidates = publishedModules(files).filter((module) => module !== entry);
  const found = await resolver.identitiesOf([...candidates, entry]);
  const identityOf = (module: string) => found[module] ?? { error: "it was not resolved" };
  const ofEntry = identityOf(entry);
  if ("error" in ofEntry) throw new Error(ofEntry.error);
  const identities: (readonly [string, string])[] = [[entry, ofEntry.identity]];
  for (const module of candidates) {
    const answer = identityOf(module);
    if ("identity" in answer) identities.push([module, answer.identity]);
    else
      console.info({
        event: "mind.file-is-no-module",
        namespace: "mind",
        message: "a file at a repo's root does not load as a Worker's module, so it is not one of the mind's modules",
        module,
        error: answer.error,
      });
  }
  const modules = identities.map(([module]) => module);
  const probe = probeModule(entry, modules);
  await resolver.keepProbeResolved(PROBE_MODULE, probe);
  const answer = ProbeAnswer.parse(
    await publisher.probe({ ...files, [PROBE_MODULE]: probe }, PROBE_MODULE),
  );
  if (!answer.configEntrypoint)
    throw new Error(
      `${entry}'s default export is not an IterateConfigEntrypoint (iterate/sdk): every context's events are delivered to its deliverEvent`,
    );
  if (answer.constructError)
    throw new Error(
      `${entry}'s default export does not construct: ${answer.constructError} — every delivery and every request constructs it`,
    );
  // A module that threw at load has no class that the probe could read. It is published all the
  // same, and its row says why: a facet whose class lives in it is refused with these words.
  for (const [module, error] of Object.entries(answer.threw))
    console.warn({
      event: "mind.module-threw-at-load",
      namespace: "mind",
      message: "a module of the mind threw when the publication's probe loaded it, so it is published with no class",
      module,
      error,
    });
  // Before the pointer is appended, so the isolates that load the new code read its files from KV
  // and do not each ask `/` for the whole tree: the entry first, then each module that a facet's
  // class lives in. A commit the probe refused keeps nothing.
  await resolver.keepModules(entry);
  const facetModules = modules.filter(
    (module) => module !== entry && (answer.classes[module] ?? []).length > 0,
  );
  if (facetModules.length > 0) await resolver.keepModules(...facetModules);
  return {
    mainModule: entry,
    missing: answer.missing,
    modules: Object.fromEntries(
      identities.map(([module, identity]) => [
        module,
        {
          identity,
          classes: answer.classes[module] ?? [],
          ...(Object.hasOwn(answer.threw, module) && { loadError: answer.threw[module] }),
        },
      ]),
    ),
  };
}

// At the fixed point: through `itx.repos` a hop reads `/`'s rule table first, and a read in the
// SNAPSHOT_TTL_MS before a publication's commit would hold that commit's answer as long.
export const repoCall = (repoPath: string, verb: string, ...args: unknown[]): ItxExpression => [
  "itx",
  "builtins",
  ["cd", repoPath],
  "builtins",
  "facets",
  ["get", "repo"],
  [verb, ...args],
];

/** The mind facet's `tree`, at the fixed point: the files of a set of commits as one tree. */
const TREE_OF_COMMITS: ItxExpression = [
  "itx",
  "builtins",
  ["cd", "/"],
  "builtins",
  "facets",
  ["get", "mind"],
  "tree",
];

// `itx.config.modules` names the mind facet at the fixed point, and a row on `itx.config…` is the
// platform's alone, so no rule anyone appends re-points what loads under the published identity.
export function configPointer(
  tree: { commits: TreeCommits; key: string; entry: MindRepos["entry"] },
  mainModule: string,
  manifest: WorkerManifest,
): StreamEventInput[] {
  const rule = (match: string, idempotencyKey: string, target: unknown, description: string) => ({
    type: "events.iterate.com/itx/rewrite-rule-configured",
    idempotencyKey,
    payload: { match, target, description },
  });
  return [
    rule(
      "itx.config.modules",
      "mind/config-modules:tree",
      TREE_OF_COMMITS,
      "the files of the mind's repos at a set of commits, as one tree, as the published code's producer reads them",
    ),
    rule(
      "itx.config",
      `mind/config-pointer:${manifest.generation}`,
      [
        "itx",
        "builtins",
        "workers",
        [
          "get",
          {
            source: ["itx", "config", ["modules", { commits: tree.commits, entry: tree.entry }]],
            cacheKey: tree.key,
            mainModule,
            manifest,
          },
        ],
      ],
      `the mind's published code: ${Object.entries(tree.commits)
        .map(([repoPath, commitOid]) => `${repoPath} at ${commitOid.slice(0, 12)}`)
        .join(", ")}, publication ${manifest.generation}`,
    ),
  ];
}

const PROBE_MODULE = ".iterate-publication-probe.js";

/** The abstract methods of `IterateConfigEntrypoint` (iterate/sdk). The loader never type-checks,
 *  so a commit may lack one: it is published, and `mind/worker-updated` names what it lacks, once
 *  for the commit. */
const ConfigMethod = z.enum(["fetch", "processEvent"]);
type ConfigMethod = z.infer<typeof ConfigMethod>;

// what a manifest's row keeps of a thrown error: every load of a facet reads the manifest
const LOAD_ERROR_LENGTH = 500;

const ProbeAnswer = z.object({
  configEntrypoint: z.boolean(),
  constructError: z.string().nullable(),
  classes: z.record(z.string(), z.array(z.string())),
  missing: z.array(ConfigMethod).default([]),
  /** Each module but the entry that threw when the probe imported it, with what it threw. */
  threw: z.record(z.string(), z.string()).default({}),
});

// The modules a facet's class may live in: those at the root of each repo of the tree
// (`stdlib/agents.ts`), and each app's backend inside a repo (`config/apps/<name>/backend.ts`). Not
// every file: the probe loads each one, and a page's script is not a Worker's module. A test is
// not one either: it imports what a Worker has not got.
function publishedModules(files: RepoFiles): string[] {
  return Object.keys(files)
    .filter((path) => /\.(ts|mts|js|mjs)$/.test(path) && !path.endsWith(".d.ts"))
    .filter((path) => !/\.test\.[a-z]+$/.test(path))
    .filter((path) => /^[^/]+\/([^/]+|apps\/[^/]+\/backend\.[a-z]+)$/.test(path))
    .sort();
}

function probeModule(entry: string, modules: string[]): string {
  const others = modules.filter((module) => module !== entry);
  const guarded = others.map(
    (module) =>
      `  try { classes[${JSON.stringify(module)}] = classesOf(await import(${JSON.stringify(`./${module}`)})); } catch (error) { threw[${JSON.stringify(module)}] = thrownOf(error); }`,
  );
  return [
    `import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";`,
    `import { IterateConfigEntrypoint } from "iterate/sdk";`,
    `import * as main from ${JSON.stringify(`./${entry}`)};`,
    `const classesOf = (module) => Object.keys(module).filter((key) => {`,
    `  const value = module[key];`,
    `  return typeof value === "function" && (value.prototype instanceof RpcTarget || value.prototype instanceof DurableObject);`,
    `});`,
    `const messageOf = (error) => (error instanceof Error ? error.message : String(error));`,
    `const thrownOf = (error) => (error instanceof Error ? error.name + ": " + error.message : String(error)).slice(0, ${LOAD_ERROR_LENGTH});`,
    `export default ({ getItx, fetch, waitUntil }) => ({`,
    `  async probe() {`,
    `    const Entry = main.default;`,
    `    const isOld = typeof Entry === "function" && Entry.prototype instanceof IterateConfigEntrypoint;`,
    `    const isNewClass = typeof Entry === "function" && Entry.prototype instanceof RpcTarget;`,
    `    const isNewFactory = typeof Entry === "function" && !isOld && !isNewClass && !(Entry.prototype instanceof WorkerEntrypoint) && !(Entry.prototype instanceof DurableObject);`,
    `    const configEntrypoint = isOld || isNewClass || isNewFactory;`,
    `    let constructError = null;`,
    `    let instance = null;`,
    `    const inertCaps = { getItx, fetch, props: undefined, waitUntil };`,
    `    if (isOld) {`,
    `      try { instance = new Entry({ waitUntil() {}, passThroughOnException() {}, props: undefined }, { ITX: { get() { throw new Error("probe"); }, fetch() { throw new Error("probe"); } } }); } catch (error) { constructError = messageOf(error); }`,
    `    } else if (isNewClass) {`,
    `      try { instance = new Entry(inertCaps); } catch (error) { constructError = messageOf(error); }`,
    `    } else if (isNewFactory) {`,
    `      try { instance = Entry(inertCaps); } catch (error) { constructError = messageOf(error); }`,
    `    }`,
    `    const classes = { ${JSON.stringify(entry)}: classesOf(main) };`,
    `    const missing = !configEntrypoint ? [] : isOld || isNewClass`,
    `      ? ${JSON.stringify(ConfigMethod.options)}.filter((name) => typeof Entry.prototype[name] !== "function")`,
    `      : instance && typeof instance === "object"`,
    `        ? ${JSON.stringify(ConfigMethod.options)}.filter((name) => typeof instance[name] !== "function")`,
    `        : [];`,
    `    const threw = {};`,
    ...guarded,
    `    return { configEntrypoint, constructError, classes, missing, threw };`,
    `  },`,
    `});`,
    ``,
  ].join("\n");
}
