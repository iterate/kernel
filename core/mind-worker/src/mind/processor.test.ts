import { describe, expect, test, vi } from "vitest";
import type { ItxExpression } from "iterate/expression";
import type { ItxEntrypointScope } from "core-itx";
import type { MindState } from "./contract.ts";
import { MindProcessor } from "./processor.ts";
import { probedConfig, type MindPublisher } from "./publication.ts";

const ENTRY_SHA = "a".repeat(40);
const STDLIB_SHA = "b".repeat(40);
const UI_SHA = "c".repeat(40);

function baseConfigured(): NonNullable<MindState["configured"]> {
  return {
    mindId: "mind-1",
    controlPlaneHostname: "mind.iterate.example",
    zones: ["iterate.example"],
    ownerEmails: ["owner@iterate.example"],
    ownerEmailPatterns: [],
    repos: [
      { path: "/repos/config", origin: "https://git.example/org/config.git" },
      { path: "/repos/ui", origin: "https://git.example/org/ui.git" },
    ],
    entry: { repo: "/repos/config", module: "index.ts" },
    reposRemote: "https://git.example/org",
    kernel: { commit: "0".repeat(40), dirty: false },
  } as unknown as NonNullable<MindState["configured"]>;
}

function emptyState(): MindState {
  return {
    creation: { status: "requested", offset: 1 },
    configured: baseConfigured(),
    identities: {},
    repos: {},
    repoTips: {},
    newestAsking: null,
    unpublishedCommits: [],
    lastPublicationFactOffset: null,
    published: null,
    publicationRefused: false,
  };
}

function makeItx(invoke: (expr: ItxExpression) => Promise<unknown>): ItxEntrypointScope & Disposable {
  return {
    invoke: invoke as ItxEntrypointScope["invoke"],
    [Symbol.dispose]: () => {},
  } as unknown as ItxEntrypointScope & Disposable;
}

test.each(["/repos/stdlib", "/repos/config"])("birth waits for all imports when %s arrives first", first => {
  const processor = new MindProcessor(vi.fn(), vi.fn());
  const state = emptyState();
  state.published = { commits: { "/repos/config": "bootstrap:1", "/repos/stdlib": "bootstrap:1" } };
  const landed = (state: MindState, path: string, offset: number) => processor.reduce({
    state,
    event: {
      type: "events.iterate.com/mind/publication-requested", offset,
      payload: { path, commitOid: path === "/repos/config" ? ENTRY_SHA : STDLIB_SHA },
    } as never,
  })!;
  const partial = landed(state, first, 2);
  expect(partial.unpublishedCommits).toHaveLength(0);
  expect(partial.repoTips[first]?.offset).toBe(2);
  const last = first === "/repos/config" ? "/repos/stdlib" : "/repos/config";
  const ready = landed(partial, last, 3);
  expect(ready.unpublishedCommits.map(c => c.path)).toEqual([last]);
});

test.each([false, true])("birth uses one origin lookup and waits for all pulls (resume=%s)", async (resume) => {
  const state = emptyState();
  const initial = { commits: { "/repos/config": "bootstrap:1", "/repos/stdlib": "bootstrap:2" } };
  const tips = { "/repos/config": ENTRY_SHA, "/repos/stdlib": STDLIB_SHA };
  const manifest = JSON.stringify({ dependencies: { "@repos/stdlib": "../stdlib" } });
  const pulls = new Map<string, string | undefined>();
  const pending = Promise.withResolvers<void>();
  const ui = Promise.withResolvers<void>();
  const appended: string[] = [];
  const background: Promise<unknown>[] = [];
  const read = vi.fn(() => manifest);
  state.configured!.repos[1]!.ref = UI_SHA;
  if (resume) {
    state.published = initial;
    state.configured!.repos[0]!.ref = ENTRY_SHA;
  }

  function deliver(next: MindState, offset: number) {
    processor.processEvent({
      event: { type: offset === 1 ? "events.iterate.com/mind/create-requested" : "events.iterate.com/mind/worker-updated", offset } as never,
      state: next,
      previousState: state,
      delivery: { caughtUp: true } as never,
      append: async (...events) => {
        appended.push(...events.map(e => e.type));
        return [] as never;
      },
      runInBackground: (fn) => { background.push(fn()); },
      blockProcessorWhile: async () => {},
    });
  }
  const bootstrap = vi.fn(async () => {
    deliver({ ...state, published: initial }, 5);
    return { originTips: tips, entryPackageJson: manifest };
  });
  const publisher: MindPublisher = {
    head: async () => null,
    admitted: async () => { throw Error("unexpected admission"); },
    appendAsPlatform: async () => [],
    bootstrapFromOrigins: bootstrap,
  };
  const processor = new MindProcessor(
    () => makeItx(async ([, scope, prop, call]) => {
      if (prop === "rewriteRules") return [{ match: "itx.repos", target: "ok", byConfig: true }];
      if (prop === "subscriptions") return { cursor: { confirmedOffset: 10 } };
      if (scope !== "repos" || !Array.isArray(prop) || prop[0] !== "get" || !Array.isArray(call)) return;
      if (call[0] === "readFile") return read();
      if (call[0] === "pull") {
        pulls.set(String(prop[1]), (call[1] as { ref?: string }).ref);
        // A resumed install needs the entry's package.json before pulling its dependencies.
        if (prop[1] === "/repos/ui") await ui.promise;
        else if (!resume || prop[1] !== "/repos/config") await pending.promise;
      }
    }),
    () => publisher,
  );
  deliver(state, 1);
  await vi.waitFor(() => expect(pulls.size).toBe(2));
  expect(bootstrap).toHaveBeenCalledTimes(resume ? 0 : 1);
  expect(read).toHaveBeenCalledTimes(resume ? 1 : 0);
  expect(pulls.get("/repos/config")).toBe(ENTRY_SHA);
  expect(pulls.has("/repos/ui")).toBe(false);
  expect(pulls.get("/repos/stdlib")).toBe(resume ? undefined : STDLIB_SHA);
  deliver({ ...state, lastPublicationFactOffset: 10, published: { commits: tips } }, 10);
  pending.resolve();
  await vi.waitFor(() => expect(pulls.get("/repos/ui")).toBe(UI_SHA));
  expect(appended).not.toContain("events.iterate.com/mind/created");
  ui.resolve();
  await Promise.all(background);
  expect(appended).toContain("events.iterate.com/mind/created");
});

describe("probedConfig", () => {
  test("calls keepModules once with entry followed by facet modules", async () => {
    const keepCalls: string[][] = [];
    const files = {
      "package.json": JSON.stringify({ main: "config/index.ts" }),
      "config/index.ts": "export default () => ({ fetch() {}, processEvent() {} });",
      "stdlib/facet-a.ts": "export class A {}",
      "stdlib/facet-b.ts": "export class B {}",
      "stdlib/helper.ts": "export const x = 1;",
    };
    await probedConfig(files, {
      resolution: async () => ({
        identitiesOf: async (modules) =>
          Object.fromEntries(modules.map((m) => [m, { identity: `id:${m}` }])),
        keepProbeResolved: async () => {},
        keepModules: async (...mods) => {
          keepCalls.push(mods);
        },
        [Symbol.dispose]: () => {},
      }),
      probe: async () => ({
        configEntrypoint: true,
        constructError: null,
        classes: {
          "config/index.ts": [],
          "stdlib/facet-a.ts": ["A"],
          "stdlib/facet-b.ts": ["B"],
          "stdlib/helper.ts": [],
        },
        missing: [],
        threw: {},
      }),
    });
    expect(keepCalls).toEqual([["config/index.ts", "stdlib/facet-a.ts", "stdlib/facet-b.ts"]]);
  });
});
