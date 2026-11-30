import { env } from "cloudflare:workers";
import { failureKind } from "iterate/platform-retry";
import { beforeEach, expect, test, vi } from "vitest";
import { moduleIdentityOf, prepareConfinedWorker } from "../context/worker-loader.ts";
import { probedConfig } from "./publication.ts";
import {
  ModuleResolution,
  resolvedElsewhere,
  type ModuleResolutionService,
} from "./resolution.ts";
import { gatheredTree } from "./tree.ts";

// Git holds no built platform modules (scripts/build.ts writes them), and a clean clone runs this
// test: the module that every loaded worker enters through, and the one that the probe imports,
// stand for them.
vi.mock("../generated/platform-modules.js", () => ({
  default: {
    modules: {
      "node_modules/.platform/loaded-worker.js": "export {};",
      "node_modules/iterate/sdk.js": "export class IterateConfigEntrypoint {}",
    },
    imports: {},
  },
}));

// The bindings that a resolution reads: KV for the memo, and a loader that builds what it is asked.
const kv = new Map<string, string>();
const built: unknown[] = [];
beforeEach(() => {
  kv.clear();
  built.length = 0;
  Object.assign(env, {
    MIND_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
    },
    LOADER: {
      get: (_id: string, code: () => Promise<unknown>) => ({
        getEntrypoint: () => ({ probe: async () => void built.push(await code()) }),
      }),
    },
  });
});

const service = () => new ModuleResolution({} as never, env as never);

const FILES = {
  "package.json": JSON.stringify({ main: "config/worker.ts" }),
  "config/worker.ts": [
    `import { greeting } from "./words.ts";`,
    `export default class { greeting: string = greeting; }`,
  ].join("\n"),
  "config/words.ts": `export const greeting: string = "hello";`,
  "config/logo.png": { base64: "aGVsbG8=" },
  "config/broken.ts": `import { nothing } from "./not-there.ts"; export const n = nothing;`,
};

test("the entrypoint answers each module's identity as the loader names it, and a module that does not resolve as words, never a throw", async () => {
  using tree = await resolvedElsewhere(service()).resolution(FILES);
  const identities = await tree.identitiesOf(["config/broken.ts", "config/worker.ts"]);
  expect(identities["config/worker.ts"]).toEqual({
    identity: await moduleIdentityOf(FILES, "config/worker.ts", "the mind's config/worker.ts"),
  });
  expect(identities["config/broken.ts"]).toEqual({
    error: expect.stringContaining("./not-there.ts"),
  });
});

test("the probe's load reads the graph that the entrypoint resolved ahead: it transpiles no file", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  await probedConfig(FILES, {
    ...resolvedElsewhere(service()),
    // as the mind facet's `probe` reaches `workers.get({ source, mainModule })` in `/`
    probe: async (source, mainModule) => {
      const { load } = await prepareConfinedWorker({
        kind: "worker",
        owner: "/",
        where: "workers.get",
        source,
        mainModule,
      } as unknown as Parameters<typeof prepareConfinedWorker>[0]);
      await (load() as unknown as { getEntrypoint(): { probe(): Promise<void> } })
        .getEntrypoint()
        .probe();
      return { configEntrypoint: true, constructError: null, classes: {}, missing: [] };
    },
  });
  expect(built).toHaveLength(1);
  expect(info.mock.calls.map(([line]) => line).filter((line) => line.event === "worker-loader.built"))
    .toEqual([expect.objectContaining({ modules: "resolved-memo" })]);
});

test("a load of the published entry reads the graph that the publisher resolved ahead: no isolate transpiles it, and none calls the producer", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  using tree = await resolvedElsewhere(service()).resolution(FILES);
  await tree.keepModules("config/worker.ts");
  const invoke = vi.fn();
  // as a context loads `itx.config` after the publication's pointer: by the entry's identity
  const { load } = await prepareConfinedWorker({
    kind: "worker",
    owner: "/",
    where: "workers.get",
    source: ["itx", "config", "modules"],
    moduleIdentity: await moduleIdentityOf(FILES, "config/worker.ts", "the mind's config/worker.ts"),
    mainModule: "config/worker.ts",
    invoke,
  } as unknown as Parameters<typeof prepareConfinedWorker>[0]);
  await (load() as unknown as { getEntrypoint(): { probe(): Promise<void> } })
    .getEntrypoint()
    .probe();
  expect(built).toHaveLength(1);
  expect(info.mock.calls.map(([line]) => line).filter((line) => line.event === "worker-loader.built"))
    .toEqual([expect.objectContaining({ modules: "resolved-memo" })]);
  expect(invoke).not.toHaveBeenCalled();
});

// A service that records what crosses, in front of the real one.
function recorded(parts: string[][]): ModuleResolutionService {
  const real = service().tree();
  return {
    tree: () => ({
      add: (files) => {
        parts.push(Object.keys(files));
        real.add(files);
      },
      importedFolders: (entry, where) => real.importedFolders(entry, where),
      identitiesOf: (modules) => real.identitiesOf(modules),
      keepProbeResolved: (module, code) => real.keepProbeResolved(module, code),
      keepModules: (mainModule) => real.keepModules(mainModule),
    }),
  };
}

test("a tree crosses in parts no larger than a call may be, in the tree's own order", async () => {
  const parts: string[][] = [];
  using tree = await resolvedElsewhere(recorded(parts), 100).resolution(FILES);
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.flat()).toEqual(Object.keys(FILES));
  expect(await tree.identitiesOf(["config/worker.ts"])).toEqual({
    "config/worker.ts": { identity: expect.any(String) },
  });
});

test("the scan for the repos that the code imports from is handed the code alone, and its refusal is the publication's", async () => {
  const parts: string[][] = [];
  const mind = {
    "/repos/config": {
      "package.json": "{}",
      "worker.ts": `import "@repos/stdlib/init.ts";`,
      "logo.png": { base64: "aGVsbG8=" },
      "notes.md": "words",
    },
    "/repos/stdlib": { "init.ts": `import "../config/worker.ts";` },
  };
  const gathered = gatheredTree({
    entry: { repo: "/repos/config", module: "worker.ts" },
    commitOf: async () => "aaaaabbbbbccccc111112222233333aaaaabbbbb",
    filesOf: async (repoPath) => mind[repoPath as keyof typeof mind],
    importedFolders: resolvedElsewhere(recorded(parts)).importedFolders,
  });
  const refusal = await gathered.catch((error) => error);
  expect(refusal.message).toContain("write @repos/config/worker.ts");
  expect(failureKind(refusal)).toBe("failed");
  expect(parts).toEqual([["config/worker.ts"], ["config/worker.ts", "stdlib/init.ts"]]);
});

test("a failure that is the platform's is thrown as the platform's, so the publication is tried again and no commit is refused for it", async () => {
  const overloaded: ModuleResolutionService = {
    tree: () => ({
      ...recorded([]).tree(),
      identitiesOf: async () => ({
        "config/worker.ts": { error: "the module lock was not read", unavailable: "overloaded" },
      }),
    }),
  };
  const lost: ModuleResolutionService = {
    tree: () => {
      throw new Error("Network connection lost.");
    },
  };
  const broken: ModuleResolutionService = {
    tree: () => ({
      ...recorded([]).tree(),
      add: () => {
        throw new TypeError("not a function");
      },
    }),
  };
  const kindOf = async (failing: ModuleResolutionService) =>
    failureKind(
      await probedConfig(FILES, { ...resolvedElsewhere(failing), probe: async () => ({}) }).catch(
        (error) => error,
      ),
    );
  expect(await kindOf(overloaded)).toBe("overloaded");
  expect(await kindOf(lost)).toBe("disconnected");
  expect(await kindOf(broken)).toBe("disconnected");
});
