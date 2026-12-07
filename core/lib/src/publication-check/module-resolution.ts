// A bare import loads as `node_modules/<specifier>.js`: `iterate/*` and `zod` from this deployment's
// own build, anything else from esm.sh, its graph crawled once per dependency set and locked in the
// module store. A pkg.pr.new ref that is not a full commit is refused: a lock cannot follow a moving
// ref without asking pkg.pr.new on every cold start.
import { parse } from "es-module-lexer/js";
import { z } from "zod";
import { sha256Hex } from "../acts.ts";
import { codedError } from "../lib.ts";
import {
  failureKind,
  httpFailureKind,
  isPlatformFailureKind,
  logPlatformFailure,
  unavailableError,
} from "../platform-retry.ts";
import { NotErasableTypeScript, typeStripper } from "../strip-types.ts";

function pkgPrNewBuildOf(version: string) {
  if (!version.startsWith("https://pkg.pr.new/")) return undefined;
  const [owner, repo, ...rest] = new URL(version).pathname.slice(1).split("/");
  const listed = rest.join("/");
  const at = listed.indexOf("@", 1);
  if (!owner || !repo || at < 0 || at === listed.length - 1) return undefined;
  return { owner, repo, name: listed.slice(0, at), ref: listed.slice(at + 1) };
}

const isPkgPrNewCommit = (ref: string) => /^[0-9a-f]{40}$/.test(ref);

// Code alone: a module's name → its JavaScript.
export type CodeModules = Record<string, string>;
// A Wasm binary, as base64 so that a resolution stays JSON (the resolved memo, the module identity).
// The loader hands its bytes to the Worker Loader as `{ wasm }`, which compiles them: an import of
// it is a `WebAssembly.Module`. Loaded code cannot compile bytes itself ("Wasm code generation
// disallowed by embedder").
export type WasmModule = { wasm: string };
export type ModuleMap = Record<string, string | WasmModule>;

// A source as authored: a file is its text, or `{ base64 }` when it is not text (the repo facet's
// `files()`).
export type SourceFiles = Record<string, string | { base64: string }>;

export type PlatformModules = {
  modules: CodeModules;
  // esbuild's metafile
  imports: Record<string, string[]>;
};

// values are immutable
export type ModuleStore = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
};

type AnalyzedSourceFile = {
  authored: string;
  code: string;
  imports: SpecifierEdit[];
  hasImportMeta: boolean;
};

type CachedFileModule = {
  content: string | { base64: string };
  code: string;
};

/** Cache of transpiled/parsed source files and static file modules, so resolving many entry
 *  modules against the same tree transforms and parses each file at most once. An entry is used
 *  only for the text it was made from, so one cache may serve the trees of many publications. */
export type ResolutionCache = {
  parsed: Map<string, AnalyzedSourceFile>;
  fileModules: Map<string, CachedFileModule>;
};

export function createResolutionCache(): ResolutionCache {
  return { parsed: new Map(), fileModules: new Map() };
}

export type ResolveOptions = {
  platform: PlatformModules;
  store: ModuleStore;
  fetch: typeof fetch;
  where: string;
  nodejsCompat?: boolean;
  // in place of package.json's `main`; its dependencies are still package.json's
  mainModule?: string;
  cache?: ResolutionCache;
};

// For a source whose package.json names no `main`, in order: a config repo seeded without `main`,
// and loaded worker source.
const ENTRY_FILES = ["worker.ts", "worker.js", "index.ts", "index.js"];

// esm.sh's bundler cannot find these, and refuses (404) a package that imports one unless it is named
const WORKERD_BUILTINS = ["cloudflare:email", "cloudflare:sockets", "cloudflare:workers"];

const isRelative = (specifier: string) => specifier.startsWith("./") || specifier.startsWith("../");

/** A FILE OF ANOTHER REPO OF THE MIND IS NAMED AS A PACKAGE: `@repos/<repo>/<path>`. A repo's
 *  package.json calls the repo `@repos/<repo>`, and a repo that imports from it lists it under
 *  "dependencies" as the folder next door (`"@repos/stdlib": "../stdlib"`), which an install on a
 *  laptop links. Here, in a tree where each repo is a folder at the root (./tree.ts), the name
 *  is the path `<repo>/<path>`. Undefined for any other specifier. */
const REPOS_SCOPE = "@repos/";
const pathInRepos = (specifier: string) =>
  specifier.startsWith(REPOS_SCOPE) ? specifier.slice(REPOS_SCOPE.length) : undefined;
/** Whether a path under `@repos/` stays where it says: no `.` and no `..` in it. */
const staysInRepos = (path: string) =>
  path.split("/").every((part) => part !== "." && part !== "..");

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return parts.slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
}

function relativeSpecifier(from: string, to: string): string {
  const fromDir = from.split("/").slice(0, -1);
  const toParts = to.split("/");
  let shared = 0;
  while (
    shared < fromDir.length &&
    shared < toParts.length - 1 &&
    fromDir[shared] === toParts[shared]
  )
    shared++;
  const up = fromDir.length - shared;
  return (up === 0 ? "./" : "../".repeat(up)) + toParts.slice(shared).join("/");
}

function joinPath(fromModule: string, specifier: string): string {
  const out = fromModule.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "..") out.pop();
    else if (part !== "." && part !== "") out.push(part);
  }
  return out.join("/");
}

/** Whether `specifier`, read in `fromModule`, names a path above the source's root. `joinPath`
 *  stops at the root, so without this check `../../x.ts` in `a/b.ts` would load `x.ts`. */
function climbsAboveRoot(fromModule: string, specifier: string): boolean {
  let depth = fromModule.split("/").length - 1;
  for (const part of specifier.split("/")) {
    if (part === "..") depth--;
    else if (part !== "." && part !== "") depth++;
    if (depth < 0) return true;
  }
  return false;
}

/** A FOLDER THAT IS A PACKAGE OF ITS OWN SAYS SO IN ITS package.json: `"iterate": { "importable":
 *  false }`. Such a folder has its own packages and its own build (a React source that a bundler
 *  turns into the file a page loads), and no code outside it imports its source. In a tree of
 *  repos (./tree.ts) a repo that is not the entry's comes without the files of such a folder:
 *  only its package.json is there, which is how the refusal below knows why a file is missing. A
 *  package.json that says nothing of it, or is not JSON, is a folder like any other. */
export function isOwnPackage(packageJson: unknown): boolean {
  if (typeof packageJson !== "string" || !packageJson.includes('"importable"')) return false;
  try {
    return z
      .object({ iterate: z.object({ importable: z.literal(false) }) })
      .safeParse(JSON.parse(packageJson)).success;
  } catch {
    return false;
  }
}

/** The folder above `path` that is a package of its own (`isOwnPackage`) and came without its
 *  files, below a repo's root: a repo's root package.json is the repo's, and never makes the repo
 *  such a package. The entry repo's package of its own came whole, and is a folder like any other. */
function leftOutPackageAbove(source: SourceFiles, path: string): string | undefined {
  const parts = path.split("/");
  for (let depth = 2; depth < parts.length; depth++) {
    const dir = parts.slice(0, depth).join("/");
    const manifest = `${dir}/package.json`;
    if (!isOwnPackage(source[manifest])) continue;
    const cameWhole = Object.keys(source).some(
      (file) => file.startsWith(`${dir}/`) && file !== manifest,
    );
    if (!cameWhole) return dir;
  }
  return undefined;
}
const notImportable = (dir: string) =>
  `which is in ${dir}, a package of its own that is no part of an importer's tree (${dir}/package.json says "iterate": { "importable": false }): move the module out of ${dir}, or take that line out of its package.json. An import that is only a type is fine`;

/** The code file that an import of `path` loads from `source`, as a bundler would find it. */
function sourceFileAt(source: SourceFiles, path: string): string | undefined {
  const candidates = [path, `${path}.ts`, `${path}.js`, `${path}/index.ts`, `${path}/index.js`];
  if (path.endsWith(".js")) candidates.push(path.replace(/\.js$/, ".ts"));
  return candidates.find(
    (candidate) => Object.hasOwn(source, candidate) && /\.(js|mjs|ts|mts)$/.test(candidate),
  );
}

type SpecifierEdit = { specifier: string; start: number; end: number; dynamic: boolean };

// static specifiers are unquoted spans, dynamic ones include their quotes
function rewriteSpecifiers(code: string, edits: SpecifierEdit[]): string {
  let out = code;
  for (const edit of [...edits].sort((a, b) => b.start - a.start))
    out =
      out.slice(0, edit.start) +
      (edit.dynamic ? JSON.stringify(edit.specifier) : edit.specifier) +
      out.slice(edit.end);
  return out;
}

// An `import()` of a computed specifier is left as written: packages do it on purpose (pi-ai's
// `importNodeModule` keeps bundlers off `node:fs` and catches the rejection).
function analyzeImports(
  code: string,
  name: string,
  where: string,
): { imports: SpecifierEdit[]; hasImportMeta: boolean } {
  let imports;
  try {
    [imports] = parse(code, name);
  } catch (error) {
    throw new Error(`${where}: ${name} is not a valid module: ${String(error)}`);
  }
  const out: SpecifierEdit[] = [];
  let hasImportMeta = false;
  for (const imp of imports) {
    if (imp.d === -2) {
      hasImportMeta = true;
      continue;
    }
    const template = code.slice(imp.s, imp.e).match(/^`([^`\\$]*)`$/)?.[1];
    const specifier = imp.n || template;
    if (!specifier) continue;
    out.push({ specifier, start: imp.s, end: imp.e, dynamic: imp.d > -1 });
  }
  return { imports: out, hasImportMeta };
}

function importsOf(code: string, name: string, where: string): SpecifierEdit[] {
  return analyzeImports(code, name, where).imports;
}

// THE STRIPPER IS LOADED WITH THE FIRST TREE THAT IS RESOLVED, not with the Worker: sucrase's 410 KB
// are evaluated in every new isolate otherwise, and an isolate that serves a socket or a page of a
// mind whose code is loaded already transpiles nothing (core/mind-worker src/http.ts).
let strip: Awaited<ReturnType<typeof typeStripper>> | undefined;
async function transpilerLoaded(): Promise<void> {
  strip ??= await typeStripper();
}

function stripTypes(code: string, name: string, where: string): string {
  if (!strip) throw new Error(`${where}: ${name} was read before the transpiler was loaded`);
  try {
    return strip(code, name);
  } catch (error) {
    if (error instanceof NotErasableTypeScript) throw new Error(`${where}: ${error.message}`);
    throw new Error(`${where}: ${name} does not parse as TypeScript: ${String(error)}`);
  }
}

/** A source file as JavaScript, with its imports. With a cache, a file whose text is the text
 *  that the cache holds is neither transpiled nor parsed again. `name` is what an error calls it. */
function analyzedFile(
  path: string,
  authored: string,
  name: string,
  where: string,
  cache: ResolutionCache | undefined,
): AnalyzedSourceFile {
  const known = cache?.parsed.get(path);
  if (known && known.authored === authored) return known;
  const code = /\.m?ts$/.test(path) ? stripTypes(authored, path, where) : authored;
  const analyzed = { authored, code, ...analyzeImports(code, name, where) };
  cache?.parsed.set(path, analyzed);
  return analyzed;
}

const PackageManifest = z.object({
  main: z.string().optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  compatibilityFlags: z.array(z.string()).optional(),
});

export function readPackage(
  source: SourceFiles,
  where: string,
  mainModule?: string,
): {
  entry: string;
  dependencies: Record<string, string>;
  compatibilityFlags: string[] | undefined;
} {
  let manifest: z.infer<typeof PackageManifest> = {};
  const packageJson = source["package.json"];
  if (packageJson && typeof packageJson !== "string")
    throw new Error(`${where}: package.json is not text`);
  if (packageJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(packageJson);
    } catch (error) {
      throw new Error(`${where}: package.json is not valid JSON: ${String(error)}`);
    }
    const result = PackageManifest.safeParse(parsed);
    if (!result.success)
      throw new Error(
        `${where}: package.json needs "main" to be a path and "dependencies" to map package names to versions`,
      );
    manifest = result.data;
  }
  const { main } = manifest;
  const named = mainModule ? joinPath("", mainModule) : undefined;
  const entry = main
    ? joinPath("", main)
    : ENTRY_FILES.find((file) => Object.hasOwn(source, file)) ||
      (named && Object.hasOwn(source, named) ? named : undefined);
  if (!entry || !Object.hasOwn(source, entry))
    throw codedError(
      "INVALID_INPUT",
      `${where}: no entry — ${main ? `package.json's main ${JSON.stringify(main)} is not a file` : `name the entry module in package.json "main"`}`,
    );
  return {
    entry,
    dependencies: manifest.dependencies || {},
    compatibilityFlags: manifest.compatibilityFlags,
  };
}

const moduleOfSpecifier = (specifier: string) => `node_modules/${specifier}.js`;

function platformPackages(platform: PlatformModules): string[] {
  const entries = Object.keys(platform.modules).filter(
    (name) => !name.startsWith("node_modules/."),
  );
  return [
    ...new Set(
      entries.map((name) => packageName(name.slice("node_modules/".length, -".js".length))),
    ),
  ].sort();
}

// a subpath of a platform package it does not ship is refused: a second copy would break the one
function platformModuleOf(
  specifier: string,
  platform: PlatformModules,
  where: string,
): string | undefined {
  const name = moduleOfSpecifier(specifier);
  if (Object.hasOwn(platform.modules, name)) return name;
  if (platformPackages(platform).includes(packageName(specifier)))
    throw new Error(
      `${where}: ${specifier} is not a module loaded workers have (the platform ships ${Object.keys(
        platform.modules,
      )
        .filter((module) => !module.startsWith("node_modules/."))
        .map((module) => module.slice("node_modules/".length, -".js".length))
        .join(", ")})`,
    );
  return undefined;
}

// `files` is the part of `source` the resolution read: resolving it alone answers what resolving
// `source` answers. A change that reads more of `source` bumps LOADED_CODE_FORMAT (worker-loader.ts).
// A FILE IMPORT. A relative import of a file that is not code loads it as a module whose default
// export is its text, or its bytes (a `Uint8Array`) when it is not text. An import that ends in `/`
// loads every file under that folder as one object, path → text or bytes: code there is text too,
// since it is a page's, not this worker's.
// A WASM IMPORT. A relative import of a `.wasm` file that is not text loads it as a compiled
// `WebAssembly.Module` (`import kernel from "./kernel.wasm"`, as Wrangler has it). A folder import
// still gives its bytes: those are a page's.
const isWasmFile = (path: string, content: string | { base64: string }) =>
  path.endsWith(".wasm") && typeof content !== "string";
const fileModuleName = (path: string) => `${path}.file.js`;

function fileModule(content: string | { base64: string }): string {
  if (typeof content === "string") return `export default ${JSON.stringify(content)};\n`;
  return [
    `const binary = atob(${JSON.stringify(content.base64)});`,
    `const bytes = new Uint8Array(binary.length);`,
    `for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);`,
    `export default bytes;`,
    ``,
  ].join("\n");
}

/** THE REPOS THAT THE CODE REACHED FROM `entry` IMPORTS FROM, each as its folder at the root of
 *  `source` and with the first file found importing from it. It follows the imports that name a
 *  repo (`@repos/<repo>/<path>`) and the relative ones, through the files that `source` holds: a
 *  repo with no file in `source` is still named, which is how the mind learns that the entry's
 *  graph needs a repo it has not read yet (./tree.ts). A relative import stays in its own
 *  repo: one that leaves it is refused here, at a publication, with the name to write. */
export async function importedTopFolders(
  source: SourceFiles,
  entry: string,
  where: string,
  cache?: ResolutionCache,
): Promise<{ folder: string; importedBy: string }[]> {
  await transpilerLoaded();
  const folders = new Map<string, string>();
  const seen = new Set([entry]);
  const queue = [entry];
  while (queue.length) {
    const path = queue.pop()!;
    const authored = source[path];
    if (typeof authored !== "string") continue;
    const ownRepo = path.split("/")[0]!;
    for (const { specifier } of analyzedFile(path, authored, path, where, cache).imports) {
      const named = pathInRepos(specifier);
      if (!named && !isRelative(specifier)) continue;
      // a name that is no path of a repo is the loader's to refuse (`resolveModules`)
      if (named && !staysInRepos(named)) continue;
      const joined = named || joinPath(path, specifier);
      const folder = joined.split("/")[0]!;
      if (!named && (climbsAboveRoot(path, specifier) || folder !== ownRepo))
        throw new Error(
          `${where}: ${path} imports ${specifier}, which is outside its own repo: write ${REPOS_SCOPE}${joined}`,
        );
      if (named && !folders.has(folder)) folders.set(folder, path);
      const file = specifier.endsWith("/") ? undefined : sourceFileAt(source, joined);
      if (file && !seen.has(file)) {
        seen.add(file);
        queue.push(file);
      }
    }
  }
  return [...folders].map(([folder, importedBy]) => ({ folder, importedBy }));
}

/** A MODULE'S NAME WITH NO REPO'S FOLDER IS THE ENTRY REPO'S. The tree of a mind's repos holds
 *  each file under its repo's folder (`config/apps/agents/backend.ts`). A mind whose code was
 *  written as one repo names its modules from that repo's root (`apps/agents/backend.ts`), in
 *  rows that outlive every commit. So a name that is no file of the source is looked for in the
 *  folder of the source's main module, and found there it is that file. A name that is a file
 *  is that file, whatever the entry's folder holds. */
export function moduleNamed(source: SourceFiles, name: string, main: string): string {
  if (Object.hasOwn(source, name) || !main.includes("/")) return name;
  const inEntryRepo = `${main.slice(0, main.indexOf("/"))}/${name}`;
  return Object.hasOwn(source, inEntryRepo) ? inEntryRepo : name;
}

export type ResolvedModules = {
  mainModule: string;
  modules: ModuleMap;
  ownModules: ModuleMap;
  compatibilityFlags: string[] | undefined;
  files: SourceFiles;
  dependencies: Record<string, string>;
};

export async function resolveModules(
  source: SourceFiles,
  opts: ResolveOptions,
): Promise<ResolvedModules> {
  const { where, platform, cache } = opts;
  await transpilerLoaded();
  const { entry: main, dependencies, compatibilityFlags } = readPackage(
    source,
    where,
    opts.mainModule,
  );
  const nodejsCompat = compatibilityFlags?.includes("nodejs_compat") ?? false;
  const entryDir = main.includes("/") ? main.slice(0, main.indexOf("/")) : "";
  const packageJsonPath =
    entryDir && Object.hasOwn(source, `${entryDir}/package.json`)
      ? `${entryDir}/package.json`
      : "package.json";
  const entry = opts.mainModule ? moduleNamed(source, joinPath("", opts.mainModule), main) : main;
  if (!Object.hasOwn(source, entry))
    throw new Error(
      `${where}: no module ${JSON.stringify(opts.mainModule)} to load as the main module`,
    );
  const out: ModuleMap = {};
  const outputName = (path: string) => path.replace(/\.(mts|ts|mjs|js)$/, "") + ".js";
  const findSourceFile = (path: string) => sourceFileAt(source, path);
  const platformUsed: string[] = [];
  const npmSpecifiers = new Set<string>();
  const barePackages = new Set<string>();
  // `read`: every file the resolution read, as code or as text. `queued`: the files loaded as code.
  // A file can be both: a folder import reads code as text too, and another module imports it.
  const read = new Set<string>([entry]);
  const queued = new Set<string>([entry]);
  const queue = [entry];
  const addModule = (name: string, code: string, from: string) => {
    if (Object.hasOwn(out, name) && out[name] !== code)
      throw new Error(`${where}: ${from} and another file both load as ${name}`);
    out[name] = code;
  };
  // under the file's own name: every code module's name ends in `.js`, so no other module has it
  const loadWasm = (file: string): string => {
    read.add(file);
    const content = source[file]!;
    if (typeof content !== "string") out[file] ||= { wasm: content.base64 };
    return file;
  };
  const loadFile = (file: string): string => {
    read.add(file);
    const content = source[file]!;
    const cached = cache?.fileModules.get(file);
    let code: string;
    if (cached && cached.content === content) {
      code = cached.code;
    } else {
      code = fileModule(content);
      cache?.fileModules.set(file, { content, code });
    }
    addModule(fileModuleName(file), code, file);
    return fileModuleName(file);
  };
  const loadFolder = (dir: string, importer: string, specifier: string): string => {
    const prefix = `${dir}/`;
    const files = Object.keys(source)
      .filter((file) => file.startsWith(prefix))
      .sort();
    const ownPackage = leftOutPackageAbove(source, `${dir}/`);
    if (ownPackage)
      throw new Error(`${where}: ${importer} imports ${specifier}, ${notImportable(ownPackage)}`);
    if (!dir || !files.length)
      throw new Error(`${where}: ${importer} imports ${specifier}, and there is no such folder`);
    const name = `${dir}.files.js`;
    const lines = files.map(
      (file, index) =>
        `import f${index} from ${JSON.stringify(relativeSpecifier(name, loadFile(file)))};`,
    );
    const entries = files.map(
      (file, index) => `  ${JSON.stringify(file.slice(prefix.length))}: f${index},`,
    );
    addModule(name, [...lines, `export default {`, ...entries, `};`, ``].join("\n"), dir);
    return name;
  };
  // Yields to the event loop every 8 freshly-parsed files so a large resolution inside a Durable
  // Object never blocks incoming RPCs long enough to trigger overload. A count, since a Worker's
  // clock stands still between calls with no I/O.
  let parsedSinceYield = 0;
  while (queue.length) {
    const path = queue.pop()!;
    const name = outputName(path);
    if (Object.hasOwn(out, name))
      throw new Error(`${where}: ${path} and another file both load as ${name}`);
    const authored = source[path]!;
    if (typeof authored !== "string")
      throw new Error(`${where}: ${path} is not text, so it is not a module`);
    const known = cache?.parsed.get(path);
    const analyzed = analyzedFile(path, authored, name, where, cache);
    if (analyzed !== known && ++parsedSinceYield >= 8) {
      parsedSinceYield = 0;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    const { code, imports, hasImportMeta } = analyzed;
    const edits: SpecifierEdit[] = [];
    for (const edit of imports) {
      const { specifier } = edit;
      if (specifier.startsWith("cloudflare:")) continue;
      let target: string;
      const named = pathInRepos(specifier);
      if (named || isRelative(specifier)) {
        if (named && !staysInRepos(named))
          throw new Error(`${where}: ${path} imports ${specifier}, which is no path of a repo`);
        if (!named && climbsAboveRoot(path, specifier))
          throw new Error(`${where}: ${path} imports ${specifier}, which is above the source's root`);
        // a repo's name is a path from the root of the tree; a relative one is from this file
        const joined = named ? joinPath("", named) : joinPath(path, specifier);
        const file = specifier.endsWith("/") ? undefined : findSourceFile(joined);
        if (specifier.endsWith("/")) {
          target = loadFolder(joined, path, specifier);
        } else if (file) {
          if (!queued.has(file)) {
            queued.add(file);
            read.add(file);
            queue.push(file);
          }
          target = outputName(file);
        } else if (Object.hasOwn(source, joined)) {
          target = isWasmFile(joined, source[joined]!) ? loadWasm(joined) : loadFile(joined);
        } else {
          const ownPackage = leftOutPackageAbove(source, joined);
          if (ownPackage)
            throw new Error(`${where}: ${path} imports ${specifier}, ${notImportable(ownPackage)}`);
          throw new Error(`${where}: ${path} imports ${specifier}, and there is no such file`);
        }
      } else if (specifier.startsWith("node:")) {
        if (nodejsCompat) continue;
        throw new Error(
          `${where}: ${path} imports the Node.js builtin ${specifier}, which loaded workers do not have`,
        );
      } else if (specifier.startsWith("/") || /^[a-z]+:/.test(specifier)) {
        throw new Error(
          `${where}: ${path} imports ${specifier}; import packages by name and list them in ${packageJsonPath}`,
        );
      } else {
        const pkg = packageName(specifier);
        barePackages.add(pkg);
        const platformModule = platformModuleOf(specifier, platform, where);
        if (platformModule) platformUsed.push(platformModule);
        else if (Object.hasOwn(dependencies, pkg)) npmSpecifiers.add(specifier);
        else
          throw new Error(
            `${where}: ${path} imports ${specifier}; list ${pkg} in ${packageJsonPath} "dependencies"`,
          );
        target = moduleOfSpecifier(specifier);
      }
      edits.push({ ...edit, specifier: relativeSpecifier(name, target) });
    }
    // workerd's `import.meta` is empty: an author's module that reads it gets the `url` it has in
    // Node or a bundler, `file:///<its path in the source>`.
    const url = hasImportMeta
      ? `import.meta.url = ${JSON.stringify(new URL(path, "file:///").href)}; `
      : "";
    out[name] = url + rewriteSpecifiers(code, edits);
  }

  const ownModules: ModuleMap = { ...out };
  if (npmSpecifiers.size) {
    const graph = await lockedDependencyGraph([...npmSpecifiers].sort(), dependencies, {
      ...opts,
      nodejsCompat,
    });
    Object.assign(out, graph.modules);
    platformUsed.push(...graph.platformModules);
  }

  addPlatformModules(out, platformUsed, platform);
  const files = Object.fromEntries(
    ["package.json", main, ...read]
      .filter((path) => Object.hasOwn(source, path))
      .map((path) => [path, source[path]!]),
  );
  const importedDependencies = Object.fromEntries(
    [...barePackages]
      .filter((pkg) => Object.hasOwn(dependencies, pkg))
      .sort()
      .map((pkg) => [pkg, dependencies[pkg]!]),
  );
  return {
    mainModule: outputName(entry),
    modules: out,
    ownModules,
    compatibilityFlags,
    files,
    dependencies: importedDependencies,
  };
}

const OWN_MODULE_IDENTITY_PREFIX = "own:";

export async function moduleIdentityOfResolved(
  resolved: Pick<ResolvedModules, "mainModule" | "ownModules" | "compatibilityFlags" | "dependencies">,
): Promise<string> {
  const ownModules = Object.entries(resolved.ownModules).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const hash = await sha256Hex(
    JSON.stringify([
      resolved.mainModule,
      ownModules,
      resolved.dependencies,
      resolved.compatibilityFlags || null,
    ]),
  );
  return `${OWN_MODULE_IDENTITY_PREFIX}${hash}`;
}

export async function legacyModuleIdentityOfResolved(
  resolved: Pick<ResolvedModules, "mainModule" | "modules" | "compatibilityFlags">,
  platform: PlatformModules,
): Promise<string> {
  const graph = Object.entries(resolved.modules)
    .filter(([name]) => !Object.hasOwn(platform.modules, name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(
    JSON.stringify([resolved.mainModule, graph, resolved.compatibilityFlags || null]),
  );
}

export function platformWithoutEntries(
  platform: PlatformModules,
  entries: readonly string[],
): PlatformModules {
  const drop = new Set(entries.map(moduleOfSpecifier));
  return {
    modules: Object.fromEntries(Object.entries(platform.modules).filter(([k]) => !drop.has(k))),
    imports: Object.fromEntries(Object.entries(platform.imports).filter(([k]) => !drop.has(k))),
  };
}

export async function isMatchingModuleIdentity(
  expected: string,
  resolved: Pick<
    ResolvedModules,
    "mainModule" | "modules" | "ownModules" | "compatibilityFlags" | "dependencies" | "files"
  >,
  legacy?: {
    resolveOptions: ResolveOptions;
    previousPlatforms?: readonly PlatformModules[];
  },
): Promise<{ match: boolean; produced?: string }> {
  if (expected.startsWith(OWN_MODULE_IDENTITY_PREFIX)) {
    const produced = await moduleIdentityOfResolved(resolved);
    return produced === expected ? { match: true } : { match: false, produced };
  }
  if (!legacy) return { match: false };
  const produced = await legacyModuleIdentityOfResolved(resolved, legacy.resolveOptions.platform);
  if (produced === expected) return { match: true };
  for (const platform of legacy.previousPlatforms ?? []) {
    try {
      const prior = await resolveModules(resolved.files, {
        ...legacy.resolveOptions,
        platform,
      });
      if ((await legacyModuleIdentityOfResolved(prior, platform)) === expected)
        return { match: true };
    } catch {
      // Code that cannot resolve under a prior platform set could not have been named under it.
    }
  }
  return { match: false, produced };
}

function addPlatformModules(out: ModuleMap, names: string[], platform: PlatformModules): void {
  while (names.length) {
    const name = names.pop()!;
    if (Object.hasOwn(out, name)) continue;
    out[name] = platform.modules[name]!;
    names.push(...(platform.imports[name] ?? []));
  }
}

// What the Worker Loader takes: code as it is, and a Wasm binary as its bytes, which the loader
// compiles (loaded code cannot: "Wasm code generation disallowed by embedder").
export function loaderModules(modules: ModuleMap): WorkerLoaderWorkerCode["modules"] {
  return Object.fromEntries(
    Object.entries(modules).map(([name, module]) => [
      name,
      typeof module === "string"
        ? module
        : { wasm: Uint8Array.from(atob(module.wasm), (char) => char.charCodeAt(0)) },
    ]),
  );
}

export const LOADED_WORKER_MODULE = "node_modules/.platform/loaded-worker.js";
export const LOADED_ENTRY_MODULE = "node_modules/.platform/entry.js";

// Wraps every loaded worker's main module in a generated platform entry that exports `default`
// (`Stateless`, a `WorkerEntrypoint`) and `Stateful` (a `DurableObject`), keeping the author's
// main module untouched (so its line numbers never shift).
export function enteredThroughPlatform(
  resolved: { mainModule: string; modules: ModuleMap; compatibilityFlags?: string[] },
  platform: PlatformModules,
): { mainModule: string; modules: ModuleMap; compatibilityFlags: string[] | undefined } {
  const modules = { ...resolved.modules };
  addPlatformModules(modules, [LOADED_WORKER_MODULE], platform);
  const { mainModule } = resolved;
  const main = modules[mainModule];
  if (typeof main !== "string") throw new Error(`the main module ${mainModule} is not code`);
  const authorSpecifier = JSON.stringify(relativeSpecifier(LOADED_ENTRY_MODULE, mainModule));
  modules[LOADED_ENTRY_MODULE] = [
    'import { hosts } from "./loaded-worker.js";',
    `import * as code from ${authorSpecifier};`,
    "const { Stateless, Stateful } = hosts(code);",
    "export { Stateful };",
    "export default Stateless;",
    "",
  ].join("\n");
  return {
    mainModule: LOADED_ENTRY_MODULE,
    modules,
    compatibilityFlags: resolved.compatibilityFlags,
  };
}

type DependencyGraph = { modules: CodeModules; platformModules: string[] };

async function lockedDependencyGraph(
  specifiers: string[],
  dependencies: Record<string, string>,
  opts: ResolveOptions,
): Promise<DependencyGraph> {
  const packages = [...new Set(specifiers.map(packageName))].sort();
  const bases = Object.fromEntries(
    packages.map((name) => [name, esmPackageBase(name, dependencies[name]!, opts.where)]),
  );
  const lockInput = {
    specifiers,
    ranges: Object.fromEntries(packages.map((name) => [name, dependencies[name]!])),
    externals: [...WORKERD_BUILTINS, ...platformPackages(opts.platform)],
    // the two modes must not share a stored graph: the store is shared across every mind
    nodejsCompat: opts.nodejsCompat === true,
  };
  // The prefix names the lock's shape and the rewrite rules: a change to either is a new prefix.
  const key = `module-lock-3/${await sha256Hex(JSON.stringify(lockInput))}`;
  const stored = await opts.store.get(key);
  if (stored) return JSON.parse(stored) as DependencyGraph;
  const graph = await resolveFromEsm(lockInput, bases, "https://esm.sh", opts);
  // KV allows one write per key per second: a 429 says another resolution wrote the lock.
  await opts.store.put(key, JSON.stringify(graph)).catch((error: unknown) => {
    const kind = failureKind(error);
    if (!isPlatformFailureKind(kind)) throw error;
    logPlatformFailure("module-resolution", "lock-write", kind, {
      name: "module-lock",
      where: opts.where,
      key,
      message: error instanceof Error ? error.message : String(error),
    });
  });
  return graph;
}

// synchronous, so an import is rewritten before its target arrives
function esmModuleName(url: URL): string {
  const path = url.pathname.replace(/\.m?js$/, "");
  const query = url.search ? `~${url.search.slice(1).replace(/[^\w.=@-]+/g, "_")}` : "";
  return `node_modules/.esm${path}${query}.js`.replace(/\/+/g, "/");
}

// esm.sh does not read an npm alias itself: asked for `/react@npm:preact@10`, it serves react.
function esmPackageBase(name: string, version: string, where: string): string {
  if (version.startsWith("npm:")) {
    const alias = version.slice("npm:".length).match(/^((?:@[^/@]+\/)?[^/@]+)(?:@([^:/]+))?$/);
    if (!alias)
      throw new Error(
        `${where}: package.json lists ${name} as ${version}; an alias names a package on npm and its version: npm:<package>@<version>`,
      );
    return `/${alias[1]}@${alias[2] || "latest"}`;
  }
  if (!version.startsWith("https://pkg.pr.new/")) return `/${name}@${version}`;
  const build = pkgPrNewBuildOf(version);
  if (!build)
    throw new Error(
      `${where}: package.json lists ${name} as ${version}; pin it as https://pkg.pr.new/<owner>/<repo>/${name}@<40-hex sha>`,
    );
  if (!isPkgPrNewCommit(build.ref))
    throw new Error(
      `${where}: package.json lists ${name} at ${JSON.stringify(build.ref)}, which is not a commit, so it could name another build tomorrow; pin the commit: https://pkg.pr.new/<owner>/<repo>/${build.name}@<40-hex sha> (a HEAD of the URL names it in x-commit-key)`,
    );
  return `/pr/${build.owner}/${build.repo}/${build.name}@${build.ref}`;
}

// esm.sh out of reach, too slow or answering 5xx, 429 or 408 is the platform's failure: a
// publication meets it again rather than refusing the commit.
async function fetchModuleText(url: string, fetchFn: typeof fetch): Promise<string> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      headers: { "user-agent": "iterate-os" },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw unavailableError(
      timedOut ? "overloaded" : "disconnected",
      `${url}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = await response.text();
  if (response.status !== 200) {
    const kind = httpFailureKind(response);
    const message = `${url} answered ${response.status}`;
    throw isPlatformFailureKind(kind) ? unavailableError(kind, message) : new Error(message);
  }
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("javascript")) throw new Error(`${url} is ${type || "untyped"}, not a module`);
  return text;
}

function prSelfImportOf(specifier: string, importer: URL): string | undefined {
  const pr = importer.pathname.match(/^\/pr\/([^/]+\/[^/]+\/(?:@[^/]+\/)?[^/@]+)@([^/]+)\//);
  if (!pr || !specifier.startsWith(`${pr[1]}/`)) return undefined;
  return `/pr/${pr[1]}@${pr[2]}/${specifier.slice(pr[1]!.length + 1)}`;
}

// esm.sh spells a package's import of its own export bare when the package is external: a platform
// package an alias loads from npm, whose own modules are the aliased version's.
function npmSelfImportOf(specifier: string, importer: URL): string | undefined {
  const own = importer.pathname.match(/^\/((?:@[^/]+\/)?[^/@]+)@([^/]+)\//);
  if (!own || packageName(specifier) !== own[1]) return undefined;
  return `/${own[1]}@${own[2]}${specifier.slice(own[1].length)}`;
}

async function resolveFromEsm(
  lock: { specifiers: string[]; externals: string[] },
  bases: Record<string, string>,
  origin: string,
  opts: ResolveOptions,
): Promise<DependencyGraph> {
  const { where, platform } = opts;
  const query = new URLSearchParams({ target: "es2022", external: lock.externals.join(",") });
  const modules: CodeModules = {};
  const platformModules = new Set<string>();
  const started = new Map<string, string>();
  const aliases = new Map<string, string>();
  const inFlight = new Set<Promise<void>>();
  const failures: Error[] = [];

  // One module per URL: wanted under another name, that name re-exports it, never a second copy,
  // whose classes would be other classes.
  const load = (href: string, name: string): void => {
    const loadedAs = started.get(href);
    if (loadedAs) {
      if (loadedAs !== name) aliases.set(name, loadedAs);
      return;
    }
    started.set(href, name);
    const url = new URL(href);
    const loading = (async () => {
      const code = await fetchModuleText(href, opts.fetch);
      const edits: SpecifierEdit[] = [];
      for (const edit of importsOf(code, href, where)) {
        const { specifier } = edit;
        const builtin = specifier.match(/^\/?(cloudflare:[^?]+)/)?.[1];
        const self = prSelfImportOf(specifier, url) || npmSelfImportOf(specifier, url);
        if (builtin) {
          edits.push({ ...edit, specifier: builtin });
        } else if (specifier.startsWith("node:")) {
          if (opts.nodejsCompat) edits.push({ ...edit, specifier });
          else
            throw new Error(
              `${url.pathname} needs the Node.js builtin ${specifier}, which loaded workers do not have`,
            );
        } else if (specifier.startsWith("/") || isRelative(specifier)) {
          const child = new URL(specifier, url);
          if (child.origin !== origin)
            throw new Error(`${url.pathname} imports ${child.href}, outside esm.sh`);
          const childName = esmModuleName(child);
          load(child.href, childName);
          edits.push({ ...edit, specifier: relativeSpecifier(name, childName) });
        } else if (self) {
          const child = new URL(`${self}?${query}`, origin);
          const childName = esmModuleName(child);
          load(child.href, childName);
          edits.push({ ...edit, specifier: relativeSpecifier(name, childName) });
        } else {
          const platformModule = platformModuleOf(specifier, platform, url.pathname);
          if (!platformModule)
            throw new Error(`${url.pathname} imports ${specifier}, which esm.sh left unresolved`);
          platformModules.add(platformModule);
          edits.push({ ...edit, specifier: relativeSpecifier(name, platformModule) });
        }
      }
      modules[name] = rewriteSpecifiers(code, edits);
    })().catch((error: Error) => void failures.push(error));
    inFlight.add(loading);
    void loading.finally(() => inFlight.delete(loading));
  };

  for (const specifier of lock.specifiers) {
    const name = packageName(specifier);
    const base = bases[name]!;
    load(`${origin}${base}${specifier.slice(name.length)}?${query}`, moduleOfSpecifier(specifier));
  }
  while (inFlight.size) await Promise.all(inFlight);
  if (failures.length) {
    const message = `${where}: resolving ${lock.specifiers.join(", ")} failed: ${failures.map((failure) => failure.message).join("; ")}`;
    const platform = failures.map(failureKind).find(isPlatformFailureKind);
    throw platform ? unavailableError(platform, message) : new Error(message);
  }
  for (const [name, loadedAs] of aliases)
    modules[name] ??= aliasModule(name, loadedAs, modules[loadedAs]!);
  return { modules, platformModules: [...platformModules].sort() };
}

// `export *` leaves a default out
function aliasModule(name: string, loadedAs: string, code: string): string {
  const target = JSON.stringify(relativeSpecifier(name, loadedAs));
  const hasDefault = parse(code)[1].some((exported) => exported.n === "default");
  return `export * from ${target};${hasDefault ? ` export { default } from ${target};` : ""}\n`;
}
