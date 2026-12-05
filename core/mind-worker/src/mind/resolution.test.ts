import { env, exports } from "cloudflare:workers";
import { unavailableError } from "core-itx";
import type { ItxExpression } from "iterate/expression";
import { failureKind } from "iterate/platform-retry";
import { beforeEach, expect, test, vi } from "vitest";
import { LOADED_WORKER_MODULE } from "../context/module-resolution.ts";
import { moduleIdentityOf, prepareConfinedWorker } from "../context/worker-loader.ts";
import { probedConfig } from "./publication.ts";
import {
  admittedElsewhere,
  ModuleResolution,
  treeReader,
  type ModuleResolutionService,
} from "./resolution.ts";

// Git holds no built platform modules (scripts/build.ts writes them), and a clean clone runs this
// test: the module that every loaded worker enters through, and the SDK that a module of a mind imports,
// stand for them.
vi.mock("../generated/platform-modules.js", () => ({
  default: {
    modules: {
      "node_modules/.platform/loaded-worker.js": "export {};",
      "node_modules/iterate/sdk.js": "export class StreamProcessorTarget {}",
    },
    imports: {},
  },
}));

// The bindings that a resolution reads: KV for the memo, and a loader that builds what it is asked.
const kv = new Map<string, string>();
const expirations = new Map<string, number>();
const puts: string[] = [];
const built: unknown[] = [];
beforeEach(() => {
  kv.clear();
  expirations.clear();
  puts.length = 0;
  built.length = 0;
  Object.assign(env, {
    MIND_KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string, options?: { expiration?: number }) => {
        puts.push(key);
        kv.set(key, value);
        if (options?.expiration) expirations.set(key, options.expiration);
      },
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...kv.keys()]
          .filter((name) => name.startsWith(prefix))
          .map((name) => ({ name, expiration: expirations.get(name) })),
      }),
    },
    LOADER: {
      get: (_id: string, code: () => Promise<unknown>) => ({
        getEntrypoint: () => ({ probe: async () => void built.push(await code()) }),
      }),
    },
  });
  Object.assign(exports, { LoadedWorkerTail: () => ({}) });
});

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

const REPO_FILES = Object.fromEntries(
  Object.entries(FILES)
    .filter(([path]) => path.startsWith("config/"))
    .map(([path, content]) => [path.slice("config/".length), content]),
);
const COMMIT = "aaaaabbbbbccccc111112222233333aaaaabbbbb";
const ASKED = {
  entry: { repo: "/repos/config", module: "worker.ts" },
  commit: { path: "/repos/config", commitOid: COMMIT },
  repos: ["/repos/config"],
};
const PROBED = {
  configEntrypoint: true,
  constructError: null,
  classes: {},
  missing: [],
};

// What `/` answers an itx expression: the repo's files at the commit, and the probe's load, which
// reaches `workers.get({ source, mainModule })` as the kernel does.
const calls: string[] = [];
beforeEach(() => void (calls.length = 0));
async function invoked(call: ItxExpression): Promise<unknown> {
  const last = call.at(-1) as [string, ...unknown[]];
  const at = call.find((step) => Array.isArray(step) && step[0] === "cd") as [string, string];
  if (last[0] === "files") {
    calls.push(`files ${at[1]} ${(last[1] as { commitOid: string }).commitOid}`);
    return REPO_FILES;
  }
  if (last[0] === "tip") {
    calls.push(`tip ${at[1]}`);
    return COMMIT;
  }
  if (last[0] !== "probe") throw new Error(`the test's root has no ${JSON.stringify(call)}`);
  const [, spec] = call.at(-2) as [string, { source: typeof FILES; mainModule: string }];
  calls.push(`probe ${spec.mainModule}`);
  const { load } = await prepareConfinedWorker({
    kind: "worker",
    owner: "/",
    where: "workers.get",
    source: spec.source,
    mainModule: spec.mainModule,
  } as unknown as Parameters<typeof prepareConfinedWorker>[0]);
  await (load() as unknown as { getEntrypoint(): { probe(): Promise<void> } })
    .getEntrypoint()
    .probe();
  return PROBED;
}

// The entrypoint with the loopback of `/` that `ctx.exports` mints: each scope is released.
const scopes = { opened: 0, released: 0, props: [] as object[] };
beforeEach(() => Object.assign(scopes, { opened: 0, released: 0, props: [] }));
const service = (invoke: typeof invoked = invoked) =>
  // the shim's entrypoint assigns no `ctx`
  Object.assign(new (ModuleResolution as unknown as new () => ModuleResolution)(), {
    ctx: {
      exports: {
        ItxEntrypoint: ({ props }: { props: object }) => ({
          get: () => {
            scopes.opened += 1;
            scopes.props.push(props);
            return {
              invoke,
              [Symbol.dispose]: () => void (scopes.released += 1),
            };
          },
        }),
      },
    },
  });

test("the reader answers each module's identity as the loader names it, and a module that does not resolve as words, never a throw", async () => {
  using tree = await treeReader(invoked).resolution(FILES);
  const identities = await tree.identitiesOf(["config/broken.ts", "config/worker.ts"]);
  expect(identities["config/worker.ts"]).toEqual({
    identity: await moduleIdentityOf(FILES, "config/worker.ts", "the mind's config/worker.ts"),
  });
  expect(identities["config/broken.ts"]).toEqual({
    error: expect.stringContaining("./not-there.ts"),
  });
});

test("the probe's load reads the graph that the reader resolved ahead: it transpiles no file", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  await probedConfig(FILES, treeReader(invoked));
  expect(built).toHaveLength(1);
  expect(info.mock.calls.map(([line]) => line).filter((line) => line.event === "worker-loader.built"))
    .toEqual([expect.objectContaining({ modules: "resolved-memo" })]);
});

test("a load of the published entry reads the graph that the publisher resolved ahead: no isolate transpiles it, and none calls the producer", async () => {
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  using tree = await treeReader(invoked).resolution(FILES);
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

test("the entrypoint reads, resolves and probes the tree itself, as the platform at `/`, and answers the facet no file", async () => {
  vi.spyOn(console, "info").mockImplementation(() => {});
  const answer = await service().admitted(ASKED);
  expect(answer).toEqual({
    admitted: {
      commits: { "/repos/config": COMMIT },
      mainModule: "config/worker.ts",
      modules: {
        "config/worker.ts": { identity: expect.any(String), classes: [] },
        "config/words.ts": { identity: expect.any(String), classes: [] },
      },
      missing: [],
    },
  });
  // the commit that asked is read as itself: no tip is read for it
  expect(calls).toEqual([`files /repos/config ${COMMIT}`, "probe .iterate-publication-probe.js"]);
  expect(JSON.stringify(answer)).not.toContain("greeting");
  expect(scopes.props[0]).toEqual({ iterateContextName: "/", platform: true });
  expect(scopes).toMatchObject({ opened: 2, released: 2 });
});

test("a refusal is the entrypoint's answer, and the facet throws it as the commit's own", async () => {
  const refusing = service(async (call) =>
    (call.at(-1) as string[])[0] === "files"
      ? { "package.json": "{}", "worker.ts": `import "./not-there.ts";` }
      : invoked(call),
  );
  expect(await refusing.admitted(ASKED)).toEqual({
    error: expect.stringContaining("./not-there.ts"),
  });
  const refusal = await admittedElsewhere(refusing)(ASKED).catch((error) => error);
  expect(refusal.message).toContain("./not-there.ts");
  expect(failureKind(refusal)).toBe("failed");
  expect(await service().admitted({ entry: ASKED.entry })).toEqual({
    error: expect.any(String),
  });
});

test("a failure that is the platform's is thrown as the platform's, so the publication is tried again and no commit is refused for it", async () => {
  const overloaded = service(async () => {
    throw unavailableError("overloaded", "the repo did not answer");
  });
  const lost: ModuleResolutionService = {
    admitted: () => {
      throw new Error("Network connection lost.");
    },
  };
  const broken: ModuleResolutionService = {
    admitted: () => {
      throw new TypeError("not a function");
    },
  };
  const kindOf = async (failing: ModuleResolutionService) =>
    failureKind(await admittedElsewhere(failing)(ASKED).catch((error) => error));
  expect(await overloaded.admitted(ASKED)).toEqual({
    error: expect.stringContaining("the repo did not answer"),
    unavailable: "overloaded",
  });
  expect(await kindOf(overloaded)).toBe("overloaded");
  expect(await kindOf(lost)).toBe("disconnected");
  expect(await kindOf(broken)).toBe("disconnected");
});

test("a module's graph is kept where its load reads it, and one that is kept for half a day more is not written again", async () => {
  using tree = await treeReader(invoked).resolution(FILES);
  await tree.keepModules("config/worker.ts", "config/words.ts");
  const kept = puts.filter((key) => key.startsWith("produced-modules-2/"));
  expect(kept).toHaveLength(2);
  expect(JSON.parse(kv.get(kept[1]!)!)).toMatchObject({
    "config/words.ts": FILES["config/words.ts"],
  });
  const all = puts.length;
  await tree.keepModules("config/worker.ts", "config/words.ts");
  // neither the files nor the resolved memo
  expect(puts).toHaveLength(all);
  // under half its day left, it is written again
  expirations.set(kept[0]!, Math.floor(Date.now() / 1000) + 3600);
  await tree.keepModules("config/worker.ts", "config/words.ts");
  expect(puts.filter((key) => key.startsWith("produced-modules-2/"))).toEqual([...kept, kept[0]]);
});

test("loads that are prepared at once in a new isolate serialise the platform's modules once: a context's birth starts every facet at once", async () => {
  vi.resetModules();
  const fresh = await import("../context/worker-loader.ts");
  const serialised = vi.spyOn(JSON, "stringify");
  try {
    const prepared = await Promise.all(
      Array.from({ length: 250 }, () =>
        fresh.prepareConfinedWorker({
          kind: "facet",
          owner: "/",
          where: "facets.get",
          source: FILES,
          cacheKey: "one",
        } as unknown as Parameters<typeof prepareConfinedWorker>[0]),
      ),
    );
    expect(new Set(prepared.map(({ loaderId }) => loaderId)).size).toBe(1);
    // by a name of theirs: git holds no built platform modules for this test to import (above)
    const areTheModules = (value: unknown) =>
      typeof value === "object" && value !== null && Object.hasOwn(value, LOADED_WORKER_MODULE);
    const holdsTheModules = (value: unknown) =>
      areTheModules(value) || (Array.isArray(value) && value.some(areTheModules));
    expect(serialised.mock.calls.filter(([value]) => holdsTheModules(value))).toHaveLength(1);
  } finally {
    serialised.mockRestore();
  }
});
