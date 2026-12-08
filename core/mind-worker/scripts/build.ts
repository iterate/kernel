// Writes the git-ignored modules under src/generated: core/alchemy's `deploy` runs it first,
// so the Worker that Alchemy bundles carries this checkout's SDK. It carries no code of a mind:
// a mind's code comes from its repos.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { build as esbuild } from "esbuild";
import { createCli } from "trpc-cli";
import { PLATFORM_ENTRIES } from "iterate/publication-check";

const root = path.resolve(import.meta.dirname, "..");

/** One split esbuild graph, so `iterate/sdk` and `iterate/stream/processor` share one zod and one
 *  kernel; the resolver hands a loaded worker only what its imports reach. */
async function platformModules() {
  // Resolved from the SDK's own directory: `require.resolve("zod")` would pick zod's CJS build while
  // the SDK links its ESM one, two zods in one graph.
  const sdkDir = path.dirname(createRequire(import.meta.url).resolve("iterate/sdk"));
  const entryPoints = {
    ...Object.fromEntries(
      PLATFORM_ENTRIES.map((specifier) => [
        `node_modules/${specifier}`,
        `platform-entry:${specifier}`,
      ]),
    ),
    // what every loaded worker evaluates first (core/lib/src/publication-check/module-resolution.ts)
    "node_modules/.platform/loaded-worker": path.join(sdkDir, "loaded-worker.ts"),
  };
  const outdir = path.join(root, "src/generated/.platform-modules");
  const bundled = await esbuild({
    entryPoints,
    plugins: [
      {
        name: "platform-entry",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^platform-entry:/ }, (args) => ({
            path: args.path.slice("platform-entry:".length),
            namespace: "platform-entry",
          }));
          pluginBuild.onLoad({ filter: /.*/, namespace: "platform-entry" }, (args) => ({
            contents:
              (args.path === "zod" ? `export { default } from "zod";` : "") +
              ` export * from ${JSON.stringify(args.path)};`,
            resolveDir: args.path.startsWith("@modelcontextprotocol/") ? root : sdkDir,
            loader: "js",
          }));
        },
      },
    ],
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "browser"],
    target: "es2022",
    minify: true,
    write: false,
    metafile: true,
    outdir,
    chunkNames: "node_modules/.platform/[name]-[hash]",
    external: ["cloudflare:workers", "node:async_hooks"],
  });
  const moduleName = (file: string) => path.relative(outdir, file).split(path.sep).join("/");
  const modules: Record<string, string> = {};
  for (const file of bundled.outputFiles) modules[moduleName(file.path)] = file.text;
  const imports: Record<string, string[]> = {};
  for (const [file, output] of Object.entries(bundled.metafile.outputs)) {
    const name = moduleName(path.resolve(file));
    imports[name] = output.imports
      .filter((imported) => !imported.external)
      .map((imported) => moduleName(path.resolve(imported.path)));
  }
  return { modules, imports };
}

/** Minimal kernel Layer-0 browser SDK (`iterate/browser-sdk`, served at `SDK_MODULE_PATH`). */
async function sdkModule() {
  const bundled = await esbuild({
    entryPoints: [createRequire(import.meta.url).resolve("iterate/browser-sdk")],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
  });
  return bundled.outputFiles[0]!.text;
}

/** The Cap'n Web that the SDK bundles, as one classic script that sets `globalThis.__capnweb`
 *  (served at `CAPNWEB_SCRIPT_PATH`): a srcdoc frame's bootstrap must have it before any module runs. */
async function capnwebScript() {
  const sdkDir = path.dirname(createRequire(import.meta.url).resolve("iterate/browser-sdk"));
  const bundled = await esbuild({
    stdin: { contents: 'export * from "capnweb";', resolveDir: sdkDir },
    bundle: true,
    format: "iife",
    globalName: "__capnweb",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
  });
  return bundled.outputFiles[0]!.text;
}

export default async function build() {
  mkdirSync(path.join(root, "src/generated"), { recursive: true });
  writeFileSync(
    path.join(root, "src/generated/platform-modules.js"),
    `export default ${JSON.stringify(await platformModules())};\n`,
  );
  writeFileSync(
    path.join(root, "src/generated/sdk-module.js"),
    `export default ${JSON.stringify(await sdkModule())};\n`,
  );
  writeFileSync(
    path.join(root, "src/generated/capnweb-script.js"),
    `export default ${JSON.stringify(await capnwebScript())};\n`,
  );
}

void createCli(import.meta).run();
