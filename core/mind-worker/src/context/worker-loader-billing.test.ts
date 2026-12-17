// BILLING. Ordinary and guarded loads share an id. Only a stalled load can add one
// prepared id for the same generation. A keyed source's key is a name (a commit, a build id). Many
// commits of a repo leave an app's reachable code as it was, and each must keep the app's id
// (./worker-loader.ts `codeIdOfName`). A test here that fails means a bill that grows with commits.
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, test } from "vitest";
import { prepareConfinedWorker } from "./worker-loader.ts";

// the code's hash is remembered by name in MIND_KV, which a unit test has not got
const stored = new Map<string, { value: string; metadata: unknown }>();
const kv = {
  get: async (key: string) => stored.get(key)?.value ?? null,
  getWithMetadata: async (key: string) =>
    stored.get(key) ?? { value: null, metadata: null },
  put: async (key: string, value: string, options?: { metadata?: unknown }) => {
    stored.set(key, { value, metadata: options?.metadata ?? null });
  },
  delete: async (key: string) => {
    stored.delete(key);
  },
  list: async () => ({ keys: [] }),
};
const previous = (env as { MIND_KV?: unknown }).MIND_KV;
beforeAll(() => {
  Object.assign(env, { MIND_KV: kv });
});
afterAll(() => {
  Object.assign(env, { MIND_KV: previous });
});

const app = (body: string, unreached = "") => ({
  "package.json": '{"main":"worker.js"}',
  "worker.js": `import { answer } from "./answer.js";\nexport default () => ({ answer });`,
  "answer.js": `export const answer = () => ${body};`,
  ...(unreached && { "unreached.js": unreached }),
});
const idOf = async (
  key: string,
  files: Record<string, string>,
  who: {
    iterateContextName?: string;
    keyScope?: string;
    vouched?: boolean;
  } = {},
) =>
  (
    await prepareConfinedWorker({
      iterateContextName: "/billing",
      ...who,
      source: `itx.billing.files(${JSON.stringify(key)})`,
      cacheKey: key,
      invoke: async () => files,
      where: "test",
    })
  ).loaderId;

test("forty commits that leave the code as it was are one billed worker", async () => {
  const ids = new Set<string>();
  for (let commit = 0; commit < 40; commit++)
    ids.add(await idOf(`/repos/app:same-code-${commit}`, app("1")));
  expect(ids.size).toBe(1);
});

test("guarded and ordinary opens share one identity and retire together", async () => {
  const original = env.LOADER;
  const keys: string[] = [];
  let probes = 0;
  Object.assign(env, {
    LOADER: {
      get(key: string) {
        keys.push(key);
        return {
          getEntrypoint: () => ({
            loaderReady: async () => {
              probes++;
              return true;
            },
          }),
        };
      },
    },
  });
  try {
    const make = (commit: number) =>
      prepareConfinedWorker({
        iterateContextName: "/billing",
        source: "itx.billing.files()",
        cacheKey: "swap-" + commit,
        invoke: async () => app("7"),
        where: "test",
      });
    const first = await make(0);
    const open = async (commit: number) => {
      const regular = await make(commit);
      const swap = await make(commit);
      regular.load();
      const calls = probes;
      await swap.prepareCode();
      await swap.prepareCode();
      expect(probes).toBe(calls + 1);
      const after = keys.length;
      expect(swap.load()).not.toBe(swap.load());
      expect(keys).toHaveLength(after + 2);
      expect(keys.slice(-2)).toEqual(Array(2).fill("tail-2:" + regular.loaderId));
      expect(swap.loaderId).toBe(regular.loaderId);
      return regular.loaderId;
    };
    for (let i = 0; i < 40; i++) expect(await open(i)).toBe(first.loaderId);
    expect(keys[0]).toBe("tail-2:" + first.loaderId);
    expect(keys[1]).toBe(keys[0]);
    expect(keys).toEqual(Array(160).fill(keys[0]));
    first.retire();
    expect(await open(0)).not.toBe(first.loaderId);
    expect(new Set(keys).size).toBe(2);
  } finally {
    Object.assign(env, { LOADER: original });
  }
});

test("a failed readiness check leaves no prepared binding", async () => {
  const original = env.LOADER;
  const warm = { getEntrypoint: () => ({ loaderReady: async () => true }) };
  let probes = 0;
  const cold = {
    getEntrypoint: () => ({
      loaderReady: async () => {
        probes++;
        if (probes === 1) throw new Error("not loaded");
        return false;
      },
    }),
  };
  Object.assign(env, { LOADER: { get: () => (probes < 2 ? cold : warm) } });
  try {
    const swap = await prepareConfinedWorker({
      iterateContextName: "/billing",
      source: app("42"),
      where: "test",
      invoke: async () => {
        throw new Error("unexpected code callback");
      },
    });
    await expect(swap.prepareCode()).rejects.toThrow("not loaded");
    await expect(swap.prepareCode()).rejects.toThrow("did not confirm loading");
    await swap.prepareCode();
    expect(swap.load()).toBe(warm);
    expect(probes).toBe(2);
  } finally {
    Object.assign(env, { LOADER: original });
  }
});

test("a commit that changes only a file the worker never loads keeps its id", async () => {
  expect(
    await idOf("/repos/app:unreached-a", app("2", "export const a = 1;")),
  ).toBe(await idOf("/repos/app:unreached-b", app("2", "export const b = 2;")));
});

test("a commit that changes the loaded code is a new id, and never runs under the old one", async () => {
  expect(await idOf("/repos/app:changed-a", app("3"))).not.toBe(
    await idOf("/repos/app:changed-b", app("4")),
  );
});

test("one name keeps one id across asks", async () => {
  expect(await idOf("/repos/app:asked-twice", app("5"))).toBe(
    await idOf("/repos/app:asked-twice", app("5")),
  );
});

test("the same code is shared exactly as far as its key was: a key scope, a vouched key, one context", async () => {
  const files = app("6");
  // a key scope is `<where it is published>/<which call>`, and the call holds the commit: an app
  // at two commits is two calls, which Garple showed as three billed workers for three commits
  const inScope = (key: string, call: string) =>
    idOf(key, files, { keyScope: `published-at-root/${call}` });
  expect(await inScope("/repos/app:scope-a", "call-a")).toBe(
    await inScope("/repos/app:scope-b", "call-b"),
  );
  expect(await inScope("/repos/app:scope-a", "call-a")).not.toBe(
    await idOf("/repos/app:scope-a", files, {
      keyScope: "published-elsewhere/call-a",
    }),
  );
  const vouched = (key: string, iterateContextName: string) =>
    idOf(key, files, { vouched: true, iterateContextName });
  expect(await vouched("/repos/app:vouched-a", "/one")).toBe(
    await vouched("/repos/app:vouched-b", "/two"),
  );
  // an unvouched context's code keeps an isolate of its own: one billed worker for each context
  expect(
    await idOf("/repos/app:context-a", files, { iterateContextName: "/one" }),
  ).not.toBe(
    await idOf("/repos/app:context-a", files, { iterateContextName: "/two" }),
  );
});

test("a source that cannot be produced keeps its name as its id", async () => {
  const failing = (key: string) =>
    prepareConfinedWorker({
      iterateContextName: "/billing",
      source: `itx.billing.files(${JSON.stringify(key)})`,
      cacheKey: key,
      invoke: async () => {
        throw new Error("no such commit");
      },
      where: "test",
    });
  const a = await failing("/repos/app:missing-a");
  expect(a.loaderId).toBe((await failing("/repos/app:missing-a")).loaderId);
  expect(a.loaderId).not.toBe((await failing("/repos/app:missing-b")).loaderId);
});

test("a blocked sibling uses a bounded prepared key, and a late check cannot replace it", async () => {
  const original = env.LOADER;
  const late = Promise.withResolvers<boolean>();
  const keys: string[] = [];
  const outcomes: number[] = [];
  const held = { getEntrypoint: () => ({ loaderReady: () => late.promise }) };
  const prepared = {};
  Object.assign(env, {
    LOADER: {
      get(key: string) {
        keys.push(key);
        return key.startsWith("prepared:") ? prepared : held;
      },
    },
  });
  try {
    const swap = await prepareConfinedWorker({
      iterateContextName: "/billing",
      source: app("43"),
      where: "test",
      onLoaderReady: (_, outcome) => outcomes.push(outcome),
      invoke: async () => { throw new Error("unexpected code callback"); },
    });
    await swap.prepareCode();
    expect(swap.load()).toBe(prepared);
    expect(keys).toEqual(["tail-2:" + swap.loaderId, "prepared:tail-2:" + swap.loaderId]);
    late.resolve(true);
    await late.promise;
    await swap.prepareCode();
    expect(swap.load()).toBe(prepared);
    expect(outcomes).toEqual([1]);
  } finally {
    Object.assign(env, { LOADER: original });
  }
});
