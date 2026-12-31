import type { ItxExpression } from "iterate/expression";
import { codedError, errorCode } from "iterate/lib";
import type { StreamEventInput } from "iterate/stream/processor";
import * as v from "valibot";
import { unavailableError, type WorkerManifest } from "core-itx";
import { MindRepos } from "../config.ts";
import {
  gatheredTree,
  PROBE_MODULE,
  resolvePublicationModules,
  type TreeCommits,
} from "iterate/publication-check";

type RepoFiles = Record<string, string | { base64: string }>;

export type ModuleIdentities = Record<string, { identity: string } | { error: string }>;

export type TreeResolver = Disposable & {
  identitiesOf(modules: string[]): Promise<ModuleIdentities>;
  keepProbeResolved(module: string, code: string): Promise<void>;
  keepModules(...mainModules: string[]): Promise<void>;
};

export const PublicationAsked = v.object({
  entry: MindRepos.entries.entry,
  commit: v.object({ path: v.pipe(v.string(), v.minLength(1)), commitOid: v.pipe(v.string(), v.minLength(1)) }),
  repos: v.array(v.string()),
});
export type PublicationAsked = v.InferOutput<typeof PublicationAsked>;

export type AdmittedTree = {
  commits: TreeCommits;
  mainModule: string;
  modules: WorkerManifest["modules"];
  missing: ConfigMethod[];
};

export type BootstrapSeedResult = {
  commits: TreeCommits;
  entryPackageJson: string | null;
};

export type MindPublisher = {
  head(repoPath: string): Promise<string | null>;
  admitted(asked: PublicationAsked): Promise<AdmittedTree>;
  appendAsPlatform(...events: StreamEventInput[]): Promise<unknown>;
  bootstrapFromSeed(configured: MindRepos): Promise<BootstrapSeedResult>;
  egressFetch?(request: Request): Promise<Response>;
};

export type TreeReader = {
  head: MindPublisher["head"];
  files(repoPath: string, commitOid: string, forImporter: boolean): Promise<RepoFiles>;
  importedFolders(
    files: RepoFiles,
    entry: string,
    where: string,
  ): Promise<{ folder: string; importedBy: string }[]>;
  resolution(files: RepoFiles): Promise<TreeResolver>;
  probe(files: RepoFiles, mainModule: string): Promise<unknown>;
  keepTree?(commits: TreeCommits, entry: MindRepos["entry"], files: RepoFiles): Promise<void>;
};

// A restart is safe to retry on publication reads. Worker RPC can strip the error code.
export async function readRepo<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const code = errorCode(error);
    const message = error instanceof Error ? error.message : String(error);
    if (code === "FACET_RESTARTED" ||
        (!code && /^facet "repos" was restarted \(.+\) — its next call runs on the new instance$/.test(message)))
      throw unavailableError("disconnected", message);
    throw error;
  }
}

export async function admittedTree(
  asked: PublicationAsked,
  reader: TreeReader,
): Promise<AdmittedTree> {
  const { files, commits } = await gatheredTree({
    entry: asked.entry,
    commitOf: async (repoPath) => {
      if (repoPath === asked.commit.path) return asked.commit.commitOid;
      return asked.repos.includes(repoPath) ? await readRepo(() => reader.head(repoPath)) : null;
    },
    filesOf: (repoPath, commitOid, forImporter) =>
      readRepo(() => reader.files(repoPath, commitOid, forImporter)),
    importedFolders: (tree, entry, where) => reader.importedFolders(tree, entry, where),
  });
  const probed = await probedConfig(files, reader);
  await reader.keepTree?.(commits, asked.entry, files);
  return { commits, ...probed };
}

export async function probedConfig(
  files: RepoFiles,
  publisher: Pick<TreeReader, "resolution" | "probe">,
): Promise<{
  mainModule: string;
  modules: WorkerManifest["modules"];
  missing: ConfigMethod[];
}> {
  using resolver = await publisher.resolution(files);
  const { entry, entryValue, resolved, skipped } = await resolvePublicationModules<string>(
    files,
    async (modules) => {
      const found = await resolver.identitiesOf(modules);
      return Object.fromEntries(
        Object.entries(found).map(([module, answer]) => [
          module,
          "identity" in answer ? { value: answer.identity } : { error: answer.error },
        ]),
      );
    },
  );
  for (const { module, error } of skipped)
    console.info({
      event: "mind.file-is-no-module",
      namespace: "mind",
      message: "a file at a repo's root does not load as a Worker's module, so it is not one of the mind's modules",
      module,
      error,
    });
  const identities: (readonly [string, string])[] = [[entry, entryValue], ...resolved];
  const modules = identities.map(([module]) => module);
  const probe = probeModule(entry, modules);
  await resolver.keepProbeResolved(PROBE_MODULE, probe);
  const answer = v.parse(ProbeAnswer, await publisher.probe({ ...files, [PROBE_MODULE]: probe }, PROBE_MODULE));
  if (!answer.configEntrypoint)
    throw new Error(
      `${entry}'s default export is not an RpcTarget class or a function of its capabilities (iterate/sdk): every context's events are delivered to its processEvent. Write: export default class extends RpcTarget { constructor(caps) { super(); … } }, or export default (caps) => ({ fetch(request) { … }, processEvent({ event, itx }) { … } })`,
    );
  if (answer.constructError)
    throw new Error(
      `${entry}'s default export does not construct: ${answer.constructError} — every delivery and every request constructs it`,
    );
  for (const [module, error] of Object.entries(answer.threw))
    console.warn({
      event: "mind.module-threw-at-load",
      namespace: "mind",
      message: "a module of the mind threw when the publication's probe loaded it, so it is published with no class",
      module,
      error,
    });
  const facetModules = modules.filter(
    (module) => module !== entry && (answer.classes[module] ?? []).length > 0,
  );
  await resolver.keepModules(entry, ...facetModules);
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

export const repoCall = (repoPath: string, verb: string, ...args: unknown[]): ItxExpression => [
  "itx",
  "repos",
  ["get", repoPath],
  [verb, ...args],
];

export async function assertConfigReposRow(
  invoke: (call: ItxExpression) => Promise<unknown>,
): Promise<void> {
  const rows = (await invoke(["itx", "builtins", "rewriteRules", ["list", 0]])) as
    | { match: string; target: string | null; byConfig?: true }[]
    | undefined;
  const repos = rows?.find((row) => row.match === "itx.repos");
  if (!repos?.target || !repos.byConfig)
    throw codedError(
      "FORBIDDEN",
      "publication refused: `/` has no `itx.repos` rewrite rule written by published config",
    );
  const shadowed = rows?.find(
    (row) =>
      row.match !== "itx.repos" &&
      (row.match.startsWith("itx.repos.") || row.match.startsWith("itx.repos(")) &&
      !row.byConfig,
  );
  if (shadowed)
    throw codedError(
      "FORBIDDEN",
      `publication refused: \`/\` has a non-config rewrite rule ${JSON.stringify(shadowed.match)}`,
    );
}

const TREE_OF_COMMITS: ItxExpression = [
  "itx",
  "builtins",
  ["cd", "/"],
  "builtins",
  "facets",
  ["get", "mind"],
  "tree",
];

// Fixed point on platform-only `itx.config.*` so no user rule can re-point published code.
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

const ConfigMethod = v.picklist(["fetch", "processEvent"]);
type ConfigMethod = v.InferOutput<typeof ConfigMethod>;

const LOAD_ERROR_LENGTH = 500;

const ProbeAnswer = v.object({
  configEntrypoint: v.boolean(),
  constructError: v.nullable(v.string()),
  classes: v.record(v.string(), v.array(v.string())),
  missing: v.optional(v.array(ConfigMethod), []),
  threw: v.optional(v.record(v.string(), v.string()), {}),
});

function probeModule(entry: string, modules: string[]): string {
  const others = modules.filter((module) => module !== entry);
  const guarded = others.map(
    (module) =>
      `  try { classes[${JSON.stringify(module)}] = classesOf(await import(${JSON.stringify(`./${module}`)})); } catch (error) { threw[${JSON.stringify(module)}] = thrownOf(error); }`,
  );
  return [
    `import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";`,
    `import * as main from ${JSON.stringify(`./${entry}`)};`,
    `const classesOf = (module) => Object.keys(module).filter((key) => {`,
    `  const value = module[key];`,
    `  return typeof value === "function" && value.prototype instanceof RpcTarget;`,
    `});`,
    `const messageOf = (error) => (error instanceof Error ? error.message : String(error));`,
    `const thrownOf = (error) => (error instanceof Error ? error.name + ": " + error.message : String(error)).slice(0, ${LOAD_ERROR_LENGTH});`,
    `export default ({ getItx, fetch, waitUntil }) => ({`,
    `  async probe() {`,
    `    const Entry = main.default;`,
    `    const isClass = typeof Entry === "function" && Entry.prototype instanceof RpcTarget;`,
    `    const isFactory = typeof Entry === "function" && !isClass && !(Entry.prototype instanceof WorkerEntrypoint) && !(Entry.prototype instanceof DurableObject);`,
    `    const configEntrypoint = isClass || isFactory;`,
    `    let constructError = null;`,
    `    let instance = null;`,
    `    const inertCaps = { getItx, fetch, props: undefined, commits: {}, waitUntil };`,
    `    if (isClass) {`,
    `      try { instance = new Entry(inertCaps); } catch (error) { constructError = messageOf(error); }`,
    `    } else if (isFactory) {`,
    `      try { instance = Entry(inertCaps); } catch (error) { constructError = messageOf(error); }`,
    `    }`,
    `    const classes = { ${JSON.stringify(entry)}: classesOf(main) };`,
    `    const missing = !configEntrypoint ? [] : isClass`,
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
