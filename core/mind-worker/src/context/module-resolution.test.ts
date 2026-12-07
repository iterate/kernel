import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";
import PLATFORM_MODULES from "../generated/platform-modules.js";
import {
  createResolutionCache,
  isMatchingModuleIdentity,
  legacyModuleIdentityOfResolved,
  loaderModules,
  moduleIdentityOfResolved,
  platformWithoutEntries,
  readPackage,
  resolveModules,
  type ResolveOptions,
} from "iterate/publication-check";

// A folder import loads every file under the folder as text, code too (a page's). A file there can
// also be imported as code by another module: both must be loaded, in either order.
test.for([
  {
    order: "the folder first",
    worker:
      'import files from "./lib/";\nimport { x } from "./lib/x.ts";\nexport default { files, x };\n',
  },
  {
    order: "the code first",
    worker:
      'import { x } from "./lib/x.ts";\nimport files from "./lib/";\nexport default { files, x };\n',
  },
])(
  "a file imported as code and as part of a folder is both a module and a text ($order)",
  async ({ worker }) => {
    const { modules, files } = await resolveModules(sourceWith(worker), options());
    expect(modules).toMatchObject({
      "lib/x.js": expect.stringContaining("export const x = 1"),
      "lib/x.ts.file.js": `export default ${JSON.stringify("export const x: number = 1;\n")};\n`,
      "worker.js": expect.stringContaining('from "./lib/x.js"'),
    });
    expect(Object.keys(files).sort()).toEqual(["lib/x.ts", "package.json", "worker.ts"]);
  },
);

test("a file of another repo is imported by the repo's name, as code, as a file or as a folder, and is no npm package though package.json lists it", async () => {
  const tree = {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts": [
      'import { init } from "@repos/stdlib/init.ts";',
      'import theme from "@repos/stdlib/theme.css";',
      'import files from "@repos/dash/public/";',
      "export default { init, theme, files };",
    ].join("\n"),
    "stdlib/init.ts": 'import { step } from "./step.ts";\nexport const init = step;\n',
    "stdlib/step.ts": "export const step = () => {};\n",
    "stdlib/theme.css": ":root { color-scheme: light; }\n",
    "dash/public/app.js": "console.log('the Dash');\n",
  };

  const { modules } = await resolveModules(tree, options());

  expect(modules).toMatchObject({
    "config/worker.js": expect.stringContaining('from "../stdlib/init.js"'),
    "stdlib/init.js": expect.stringContaining('from "./step.js"'),
    "stdlib/theme.css.file.js": expect.stringContaining("color-scheme: light"),
    "dash/public.files.js": expect.stringContaining('"app.js"'),
  });
});

test("a name under @repos with no such file says so, and one that climbs out of its repo is refused", async () => {
  const worker = (specifier: string) => ({
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts": `import x from "${specifier}";\nexport default x;\n`,
  });

  await expect(resolveModules(worker("@repos/stdlib/init.ts"), options())).rejects.toThrow(
    "config/worker.ts imports @repos/stdlib/init.ts, and there is no such file",
  );
  await expect(resolveModules(worker("@repos/stdlib/../../x.ts"), options())).rejects.toThrow(
    "config/worker.ts imports @repos/stdlib/../../x.ts, which is no path of a repo",
  );
});

test("a .ts file that is not erasable TypeScript is refused with its file, its line and the construct", async () => {
  const tree = {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts": 'export { N } from "./n.ts";\nexport default {};\n',
    "config/n.ts": "export const a = 1;\nexport namespace N {\n  export const b = 2;\n}\n",
  };

  await expect(resolveModules(tree, options())).rejects.toThrow(
    /config\/n\.ts is TypeScript that is not erasable[^]*config\/n\.ts:2:8 namespace N:/,
  );
});

test("a main module named from the entry repo's root loads that repo's file, in a tree of repos", async () => {
  const tree = {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts": "export default {};\n",
    "config/apps/agents/backend.ts": 'import { step } from "@repos/stdlib/step.ts";\nexport const run = step;\n',
    "stdlib/step.ts": "export const step = () => {};\n",
    "stdlib/agents.ts": "export const agents = 1;\n",
    "config/agents.ts": "export const agents = 2;\n",
  };

  const byRootName = await resolveModules(tree, { ...options(), mainModule: "apps/agents/backend.ts" });
  const byTreeName = await resolveModules(tree, {
    ...options(),
    mainModule: "config/apps/agents/backend.ts",
  });

  expect(byRootName).toMatchObject({
    mainModule: "config/apps/agents/backend.js",
    modules: { "config/apps/agents/backend.js": expect.stringContaining('from "../../../stdlib/step.js"') },
  });
  expect(byRootName.modules).toEqual(byTreeName.modules);
  // a name that two repos have, with no folder, is the entry repo's
  expect(await resolveModules(tree, { ...options(), mainModule: "agents.ts" })).toMatchObject({
    mainModule: "config/agents.js",
  });
  // and with another repo's folder it is that repo's
  expect(await resolveModules(tree, { ...options(), mainModule: "stdlib/agents.ts" })).toMatchObject({
    mainModule: "stdlib/agents.js",
  });
  await expect(resolveModules(tree, { ...options(), mainModule: "apps/none.ts" })).rejects.toThrow(
    'no module "apps/none.ts" to load as the main module',
  );
});

test("a source whose load names its mainModule needs no package.json main", async () => {
  const tree = {
    "package.json": JSON.stringify({ dependencies: {} }),
    "app/facet.ts": 'import { x } from "./x.ts";\nexport default { x };\n',
    "app/x.ts": "export const x = 1;\n",
  };

  expect(await resolveModules(tree, { ...options(), mainModule: "app/facet.ts" })).toMatchObject({
    mainModule: "app/facet.js",
    modules: { "app/x.js": expect.stringContaining("export const x = 1") },
  });
  expect(readPackage(tree, "a facet", "app/facet.ts").entry).toBe("app/facet.ts");
  expect(() => readPackage(tree, "a facet")).toThrow('name the entry module in package.json "main"');
});

test("a relative import of a .wasm file is a Wasm module of the loader, and a folder import still gives its bytes", async () => {
  const base64 = btoa(String.fromCharCode(...ADD_WASM));
  const tree = {
    "package.json": JSON.stringify({ main: "config/worker.ts" }),
    "config/worker.ts":
      'import add from "./bin/add.wasm";\nimport again from "@repos/config/bin/add.wasm";\nimport { other } from "./other.ts";\nimport bin from "./bin/";\nimport notes from "./notes.wasm";\nexport default { add, again, other, bin, notes };\n',
    "config/other.ts": 'import add from "./bin/add.wasm";\nexport const other = add;\n',
    "config/bin/add.wasm": { base64 },
    // text under the name is no binary: it loads as any other file, its text
    "config/notes.wasm": "not a binary\n",
  };
  const { modules, files } = await resolveModules(tree, options());
  expect(modules).toMatchObject({
    "config/bin/add.wasm": { wasm: base64 },
    "config/bin/add.wasm.file.js": expect.stringContaining("export default bytes;"),
    "config/notes.wasm.file.js": `export default ${JSON.stringify("not a binary\n")};\n`,
    "config/other.js": expect.stringContaining('from "./bin/add.wasm"'),
  });
  expect(modules["config/worker.js"]).toContain('import add from "./bin/add.wasm"');
  expect(modules["config/worker.js"]).toContain('import again from "./bin/add.wasm"');
  expect(modules["config/worker.js"]).toContain('import notes from "./notes.wasm.file.js"');
  expect(Object.keys(files)).toContain("config/bin/add.wasm");
  // the loader gets the bytes, which it compiles; code stays text
  const loaded = loaderModules(modules);
  expect(loaded["config/bin/add.wasm"]).toEqual({ wasm: new Uint8Array(ADD_WASM) });
  expect(loaded["config/worker.js"]).toBe(modules["config/worker.js"]);
  // a resolution is JSON, so the resolved memo and the module identity hold a Wasm module too
  expect(JSON.parse(JSON.stringify(modules))).toEqual(modules);
});

// THE REASON FOR THE WASM MODULE: in workerd, loaded code cannot compile bytes ("Wasm code
// generation disallowed by embedder"), so a facet runs Wasm only when the loader hands it over
// compiled. Once the first answer below is a number, a file import's bytes would do.
test(
  "a loaded worker runs the Wasm module it imports, and cannot compile the same bytes itself, in workerd",
  { timeout: 60_000 },
  async () => {
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/wasm-module.ts", import.meta.url).href)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    });
    const source = {
      "package.json": JSON.stringify({ main: "worker.ts" }),
      "worker.ts": [
        'import add from "./bin/add.wasm";',
        'import bin from "./bin/";',
        "export default {",
        "  async fetch(): Promise<Response> {",
        "    const compiledHere = await WebAssembly.compile(bin[\"add.wasm\"]).then(",
        "      (module) => new WebAssembly.Instance(module).exports.add(2, 3),",
        "      (error) => String(error),",
        "    );",
        "    const imported = new WebAssembly.Instance(add).exports.add(2, 3);",
        "    return Response.json({ compiledHere, imported, isModule: add instanceof WebAssembly.Module });",
        "  },",
        "};",
      ].join("\n"),
      "bin/add.wasm": { base64: btoa(String.fromCharCode(...ADD_WASM)) },
    };
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "loader",
            compatibilityDate: COMPATIBILITY_DATE,
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0]!.text } },
            },
            env: {
              LOADER: { type: "worker-loader" },
              SOURCE: { type: "text", value: JSON.stringify(source) },
              COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
            },
          },
        },
      ],
    });
    try {
      await runtime.ready;
      const answer = await runtime.dispatchFetch("http://loader.example/");
      expect(await answer.json()).toEqual({
        compiledHere: expect.stringContaining("Wasm code generation disallowed by embedder"),
        imported: 5,
        isModule: true,
      });
    } finally {
      await runtime.dispose();
    }
  },
);

// THE ONE TYPE STRIPPER: a loaded Worker that serves a repo's TypeScript (an app's view) strips it
// as the tree loader strips the same file for a module.
test(
  "a loaded worker's stripTypes of iterate/strip-types answers what the tree loader made of the same file, in workerd",
  { timeout: 60_000 },
  async () => {
    const view = [
      "import type { Props } from './props.ts';",
      "export interface Row { id: string; count?: number }",
      "const Size = { Small: 0, Large: 1 } as const;",
      "export const rows = (props: Props): Row[] => [{ id: props.id as string }];",
      "export function size<T extends Row>(row: T): (typeof Size)[keyof typeof Size] { return row.count! > 9 ? Size.Large : Size.Small; }",
      "",
    ].join("\n");
    const source = {
      "package.json": JSON.stringify({ main: "worker.ts" }),
      "worker.ts": [
        'import { stripTypes } from "iterate/strip-types";',
        'import "./view/rows.ts";',
        'import view from "./view/";',
        "export default {",
        "  async fetch(): Promise<Response> {",
        '    return new Response(await stripTypes(view["rows.ts"], "view/rows.ts"));',
        "  },",
        "};",
      ].join("\n"),
      "view/rows.ts": view,
      "view/props.ts": "export type Props = { id: unknown };\n",
    };
    const resolved = await resolveModules(source, { ...options(), platform: PLATFORM_MODULES });
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/loaded-modules.ts", import.meta.url).href)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      conditions: ["workerd"],
      target: "es2022",
      external: ["cloudflare:*", "node:*"],
    });
    const runtime = new Miniflare({
      workers: [
        {
          config: {
            name: "loader",
            compatibilityDate: COMPATIBILITY_DATE,
            manifest: {
              mainModule: "worker.js",
              modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0]!.text } },
            },
            env: {
              LOADER: { type: "worker-loader" },
              RESOLVED: { type: "text", value: JSON.stringify(resolved) },
              COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
            },
          },
        },
      ],
    });
    try {
      await runtime.ready;
      const stripped = await (await runtime.dispatchFetch("http://loader.example/")).text();
      expect(stripped).toBe(resolved.modules["view/rows.js"]);
      expect(stripped).toContain("export const rows = (props) => [{ id: props.id  }];");
    } finally {
      await runtime.dispose();
    }
  },
);

test("a shared resolution cache produces identical output, reuses parsed modules across entries, and invalidates changed files", async () => {
  const source = {
    "package.json": JSON.stringify({ main: "a.ts" }),
    "a.ts": 'import { shared } from "./shared.ts";\nimport note from "./note.txt";\nexport default [shared, note];\n',
    "b.ts": 'import { shared } from "./shared.ts";\nexport default shared;\n',
    "shared.ts": "export const shared: string = import.meta.url;\n",
    "note.txt": "hello",
  };
  const cache = createResolutionCache();

  const [aCached, bCached] = [
    await resolveModules(source, { ...options(), mainModule: "a.ts", cache }),
    await resolveModules(source, { ...options(), mainModule: "b.ts", cache }),
  ];
  const [aFresh, bFresh] = [
    await resolveModules(source, { ...options(), mainModule: "a.ts" }),
    await resolveModules(source, { ...options(), mainModule: "b.ts" }),
  ];

  expect(aCached).toEqual(aFresh);
  expect(bCached).toEqual(bFresh);
  expect(aCached.modules["shared.js"]).toContain('import.meta.url = "file:///shared.ts"');
  expect(cache.parsed.has("shared.ts")).toBe(true);
  expect(cache.fileModules.has("note.txt")).toBe(true);

  const updated = { ...source, "shared.ts": "export const shared: number = 42;\n" };
  const afterEdit = await resolveModules(updated, { ...options(), mainModule: "b.ts", cache });
  expect(afterEdit.modules["shared.js"]).not.toContain("import.meta.url");
  expect(afterEdit.modules["shared.js"]).toContain("42");
});

test("code named under platform entries A loads as named under entries A+capnweb", async () => {
  const source = {
    "package.json": JSON.stringify({
      main: "worker.ts",
      dependencies: { capnweb: "0.1.0", marked: "14.0.0" },
    }),
    "worker.ts": [
      'import { RpcTarget } from "capnweb";',
      'import { marked } from "marked";',
      'import { z } from "zod";',
      'import { local } from "./node_modules/local.ts";',
      'import { esmLocal } from "./node_modules/.esm/local.ts";',
      "export default { RpcTarget, marked, z, local, esmLocal };",
    ].join("\n"),
    "node_modules/local.ts": "export const local = 1;\n",
    "node_modules/.esm/local.ts": "export const esmLocal = 2;\n",
  };
  const fakeEsmFetch: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const ext = url.searchParams.get("external") ?? "";
    const body = url.pathname.includes("capnweb")
      ? `export class RpcTarget {} // ${url.pathname} ${ext}\n`
      : `export const marked = (s) => s; // ${url.pathname} ${ext}\n`;
    return new Response(body, { headers: { "content-type": "application/javascript" } });
  };
  const entriesA = {
    modules: { "node_modules/zod.js": "export const z = {};\n" },
    imports: {},
  };
  const entriesAPlusCapnweb = {
    modules: {
      ...entriesA.modules,
      "node_modules/capnweb.js": "export class RpcTarget {}\n",
    },
    imports: {},
  };
  const baseOpts = {
    store: { get: async () => null, put: async () => {} },
    fetch: fakeEsmFetch,
    where: "test",
  };
  const optsB = { ...baseOpts, platform: entriesAPlusCapnweb };
  const legacyOpts = {
    resolveOptions: optsB,
    previousPlatforms: [platformWithoutEntries(entriesAPlusCapnweb, ["capnweb"])],
  };
  const resolvedA = await resolveModules(source, { ...baseOpts, platform: entriesA });
  const resolvedB = await resolveModules(source, optsB);

  expect(resolvedA.modules["node_modules/marked.js"]).not.toBe(
    resolvedB.modules["node_modules/marked.js"],
  );
  const idA = await moduleIdentityOfResolved(resolvedA);
  const idB = await moduleIdentityOfResolved(resolvedB);
  expect(idB).toBe(idA);
  expect(await isMatchingModuleIdentity(idA, resolvedB, legacyOpts)).toEqual({ match: true });

  const legacyIdA = await legacyModuleIdentityOfResolved(resolvedA, entriesA);
  expect(await isMatchingModuleIdentity(legacyIdA, resolvedB, legacyOpts)).toEqual({ match: true });

  const changedCode = await resolveModules(
    { ...source, "worker.ts": `${source["worker.ts"]}\nexport const extra = 1;\n` },
    optsB,
  );
  expect((await isMatchingModuleIdentity(idA, changedCode, legacyOpts)).match).toBe(false);
  expect((await isMatchingModuleIdentity(legacyIdA, changedCode, legacyOpts)).match).toBe(false);

  const changedLocalNodeModule = await resolveModules(
    { ...source, "node_modules/local.ts": "export const local = 99;\n" },
    optsB,
  );
  expect((await isMatchingModuleIdentity(idA, changedLocalNodeModule, legacyOpts)).match).toBe(false);
  expect((await isMatchingModuleIdentity(legacyIdA, changedLocalNodeModule, legacyOpts)).match).toBe(
    false,
  );

  const changedLocalEsmFile = await resolveModules(
    { ...source, "node_modules/.esm/local.ts": "export const esmLocal = 99;\n" },
    optsB,
  );
  expect((await isMatchingModuleIdentity(idA, changedLocalEsmFile, legacyOpts)).match).toBe(false);

  const changedDep = await resolveModules(
    {
      ...source,
      "package.json": JSON.stringify({
        main: "worker.ts",
        dependencies: { capnweb: "0.1.0", marked: "15.0.0" },
      }),
    },
    optsB,
  );
  expect((await isMatchingModuleIdentity(idA, changedDep, legacyOpts)).match).toBe(false);
  expect((await isMatchingModuleIdentity(legacyIdA, changedDep, legacyOpts)).match).toBe(false);

  const forgedLegacy = "9bbab73c00000000000000000000000000000000000000000000000000000000";
  expect((await isMatchingModuleIdentity(forgedLegacy, resolvedB, legacyOpts)).match).toBe(false);
});

// (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const ADD_WASM = [
  0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 7, 7, 1, 3, 97, 100,
  100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11,
];

/** A config whose worker.ts is `worker`, beside one code file in a folder. */
function sourceWith(worker: string) {
  return {
    "package.json": JSON.stringify({ main: "worker.ts" }),
    "worker.ts": worker,
    "lib/x.ts": "export const x: number = 1;\n",
  };
}

/** No platform module, no npm package, no network: the resolution of relative imports alone. */
function options(): ResolveOptions {
  return {
    platform: { modules: {}, imports: {} },
    store: { get: async () => null, put: async () => {} },
    fetch: () => Promise.reject(new Error("no network in this test")),
    where: "test",
  };
}
