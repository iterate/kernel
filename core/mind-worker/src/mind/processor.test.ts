import { describe, expect, test, vi } from "vitest";
import type { ItxExpression } from "iterate/expression";
import { codedError } from "iterate/lib";
import { failureKind } from "iterate/platform-retry";
import type { ItxEntrypointScope } from "core-itx";
import { MindContract, type MindState } from "./contract.ts";
import { asksForPublication, MindProcessor, publishConfig } from "./processor.ts";
import { probedConfig, type MindPublisher } from "./publication.ts";
import { admittedElsewhere, ModuleResolution } from "./resolution.ts";

const ENTRY_SHA = "a".repeat(40);
const STDLIB_SHA = "b".repeat(40);
const UI_SHA = "c".repeat(40);
const NEXT_SHA = "d".repeat(40);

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

describe("asksForPublication", () => {
  test("skips commits already published at that exact OID, asks on new commits, reverts, or refused state", () => {
    const state = emptyState();
    // Unborn / unpublished always asks for sibling repos
    expect(asksForPublication(state, "/repos/config", ENTRY_SHA)).toBe(true);
    expect(asksForPublication(state, "/other/config", ENTRY_SHA)).toBe(false);

    const published: MindState = {
      ...state,
      published: { commits: { "/repos/config": ENTRY_SHA, "/repos/stdlib": STDLIB_SHA } },
    };
    // Exact same commits already live (e.g. initial birth pulls) do not re-publish
    expect(asksForPublication(published, "/repos/config", ENTRY_SHA)).toBe(false);
    expect(asksForPublication(published, "/repos/stdlib", STDLIB_SHA)).toBe(false);
    // Unimported repos never ask
    expect(asksForPublication(published, "/repos/ui", UI_SHA)).toBe(false);
    // New commits on config or stdlib ask
    expect(asksForPublication(published, "/repos/config", NEXT_SHA)).toBe(true);
    expect(asksForPublication(published, "/repos/stdlib", NEXT_SHA)).toBe(true);
    // Reverting a queued change back to the live commit must supersede that change.
    const pending = { path: "/repos/config", commitOid: NEXT_SHA, offset: 12 };
    expect(asksForPublication({ ...published, unpublishedCommits: [pending] }, pending.path, ENTRY_SHA)).toBe(true);
    const other = { path: "/repos/stdlib", commitOid: NEXT_SHA, offset: 13 };
    const queued = { ...published, unpublishedCommits: [pending, other] };
    expect(asksForPublication(queued, pending.path, NEXT_SHA)).toBe(false);
    const reverted = { ...pending, commitOid: ENTRY_SHA, offset: 14 };
    queued.unpublishedCommits.push(reverted);
    expect(asksForPublication(queued, pending.path, ENTRY_SHA)).toBe(false);
    expect(asksForPublication(queued, pending.path, NEXT_SHA)).toBe(true);
    expect(asksForPublication({ ...published, publicationRefused: true }, pending.path, ENTRY_SHA)).toBe(true);
  });

  test("racing notifications queue one publication and allow retry after unavailability", () => {
    const processor = new MindProcessor(vi.fn(), vi.fn());
    const payload = { path: "/repos/stdlib", commitOid: NEXT_SHA };
    const ask = (state: MindState, offset: number) => processor.reduce({
      state,
      event: { type: "events.iterate.com/mind/publication-requested", offset, payload } as never,
    })!;
    const first = ask(emptyState(), 10);
    const second = ask(first, 13);
    expect(second.unpublishedCommits.map((c) => c.offset)).toEqual([10]);
    expect(second.newestAsking?.offset).toBe(10);
    expect(ask({ ...second, lastPublicationFactOffset: 14 }, 15).newestAsking?.offset).toBe(15);
  });

  test("a pending config may import a sibling absent from the published tree", () => {
    const state = { ...emptyState(), published: { commits: { "/repos/config": ENTRY_SHA } } };
    expect(asksForPublication(state, "/repos/helper", UI_SHA)).toBe(false);
    state.unpublishedCommits.push({ path: "/repos/config", commitOid: NEXT_SHA, offset: 12 });
    expect(asksForPublication(state, "/repos/helper", UI_SHA)).toBe(true);
  });
});

test.each(["normal", "birth", "existing ingress"])("publishes pointer and fact together (%s)", async mode => {
  const tree = {
    commits: { "/repos/config": ENTRY_SHA },
    mainModule: "config/index.ts",
    modules: { "config/index.ts": { identity: "id:entry", classes: [] } },
    missing: [],
  };
  const append = vi.fn<MindPublisher["appendAsPlatform"]>().mockResolvedValue([]);
  if (mode === "existing ingress") append.mockRejectedValueOnce(codedError("IDEMPOTENCY_CONFLICT", "ingress exists"));
  const publisher = { head: vi.fn(), admitted: vi.fn(), appendAsPlatform: append, bootstrapFromSeed: vi.fn() };
  const trigger = { path: "/repos/config", commitOid: ENTRY_SHA };
  await publishConfig(publisher, baseConfigured().entry, tree, 7, trigger, mode !== "normal");
  expect(append).toHaveBeenCalledTimes(mode === "existing ingress" ? 2 : 1);
  for (const [i, batch] of append.mock.calls.entries()) {
    expect(batch.map(e => e.idempotencyKey)).toEqual([
      "mind/config-modules:tree", "mind/config-pointer:7",
      ...(i === 0 && mode !== "normal" ? ["itx/ingress-configured"] : []),
      "mind/publication:7",
    ]);
  }
});

test.each([false, true])("birth publishes real seeded commits once, pins imports, and pulls apps without waiting for a second publication (resume=%s)", async (resume) => {
  const state = emptyState();
  const tips = { "/repos/config": ENTRY_SHA, "/repos/stdlib": STDLIB_SHA };
  const manifest = JSON.stringify({ dependencies: { "@repos/stdlib": "../stdlib" } });
  const pulls = new Map<string, string | undefined>();
  const importsHold = Promise.withResolvers<void>();
  const uiHold = Promise.withResolvers<void>();
  const appended: string[] = [];
  const background: Promise<unknown>[] = [];
  const read = vi.fn(() => manifest);
  let installed = resume;
  let checks = 0;
  const waits: unknown[] = [];

  // Even if config specified a mutable branch ref, birth pins the exact seeded commit SHA.
  state.configured!.repos[0]!.ref = "refs/heads/main";
  state.configured!.repos[1]!.ref = UI_SHA;
  if (resume) {
    state.published = { commits: tips };
    state.lastPublicationFactOffset = 5;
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
    deliver({ ...state, lastPublicationFactOffset: 5, published: { commits: tips } }, 5);
    return { commits: tips, entryPackageJson: manifest };
  });
  const publisher: MindPublisher = {
    head: async () => null,
    admitted: async () => { throw Error("unexpected second publication"); },
    appendAsPlatform: async () => [],
    bootstrapFromSeed: bootstrap,
  };
  const processor = new MindProcessor(
    () => makeItx(async ([, scope, prop, call]) => {
      if (prop === "rewriteRules") {
        checks++;
        return installed ? [{ match: "itx.repos", target: "ok", byConfig: true }] : [];
      }
      if (Array.isArray(prop) && prop[0] === "waitForEvent") {
        waits.push(prop[1]);
        if (waits.length === 1) return { offset: 6, payload: { match: ["itx", "describe"] } };
        installed = true;
        return { offset: 7, payload: { match: ["itx", "repos"] } };
      }
      if (scope !== "repos" || !Array.isArray(prop) || prop[0] !== "get" || !Array.isArray(call)) return;
      if (call[0] === "readFile") return read();
      if (call[0] === "pull") {
        pulls.set(String(prop[1]), (call[1] as { ref?: string }).ref);
        if (prop[1] === "/repos/ui") await uiHold.promise;
        else if (!resume || prop[1] !== "/repos/config") await importsHold.promise;
      }
    }),
    () => publisher,
  );

  deliver(state, 1);
  await vi.waitFor(() => expect(pulls.size).toBe(2));
  expect(checks).toBe(resume ? 1 : 2);
  expect(waits).toEqual(resume ? [] : [5, 6].map(afterOffset => ({
    type: "events.iterate.com/itx/rewrite-rule-configured",
    afterOffset,
    timeoutMs: expect.any(Number),
  })));
  expect(bootstrap).toHaveBeenCalledTimes(resume ? 0 : 1);
  expect(read).toHaveBeenCalledTimes(resume ? 1 : 0);
  // Both config and stdlib are pinned to the exact 40-hex commit SHAs, even on resume
  expect(pulls.get("/repos/config")).toBe(ENTRY_SHA);
  expect(pulls.get("/repos/stdlib")).toBe(STDLIB_SHA);
  expect(pulls.has("/repos/ui")).toBe(false);

  // Finishing import pulls immediately starts app pulls with NO second publication wait
  importsHold.resolve();
  await vi.waitFor(() => expect(pulls.get("/repos/ui")).toBe(UI_SHA));
  expect(appended).not.toContain("events.iterate.com/mind/created");

  uiHold.resolve();
  await Promise.all(background);
  expect(appended).toContain("events.iterate.com/mind/created");
});

test("birth drains failed sibling pulls before retrying the batch", async () => {
  const state = emptyState();
  state.published = { commits: { "/repos/config": ENTRY_SHA } };
  state.repoTips["/repos/config"] = { offset: 1, commitOid: ENTRY_SHA };
  state.configured!.repos.push({ path: "/repos/other", origin: "https://git.example/other" });
  const slow = Promise.withResolvers<void>();
  const attempts: string[] = [];
  const appended: string[] = [];
  const processor = new MindProcessor(
    () => makeItx(async ([, scope, prop, call]) => {
      if (prop === "rewriteRules") return [{ match: "itx.repos", target: "ok", byConfig: true }];
      if (scope !== "repos" || !Array.isArray(prop) || !Array.isArray(call) || call[0] !== "pull") return;
      attempts.push(String(prop[1]));
      if (attempts.length === 1) throw Error("fast failure");
      if (attempts.length === 2) await slow.promise;
    }),
    () => ({ head: async () => null, admitted: vi.fn(), appendAsPlatform: vi.fn(), bootstrapFromSeed: vi.fn() }),
  );
  const deliver = () => {
    const background: Promise<unknown>[] = [];
    processor.processEvent({
      event: { type: "events.iterate.com/mind/create-requested", offset: 1 } as never,
      state, previousState: state, delivery: { caughtUp: true } as never,
      append: async (...events) => { appended.push(...events.map(e => e.type)); return [] as never; },
      runInBackground: fn => { background.push(fn()); },
      blockProcessorWhile: async () => {},
    });
    return Promise.all(background);
  };
  const first = deliver();
  await vi.waitFor(() => expect(attempts).toHaveLength(2));
  expect(appended).toEqual([]);
  slow.reject(Error("late failure"));
  await first;
  expect(appended).toEqual(["events.iterate.com/mind/create-failed"]);
  await deliver();
  expect(attempts).toEqual(["/repos/ui", "/repos/other", "/repos/ui", "/repos/other"]);
  expect(appended.at(-1)).toBe("events.iterate.com/mind/created");
});

test("resumed birth skips pulling repos that already exist with a commit", async () => {
  const state = emptyState();
  state.published = { commits: { "/repos/config": ENTRY_SHA, "/repos/stdlib": STDLIB_SHA } };
  state.lastPublicationFactOffset = 5;
  state.repos = {
    "/repos/config": { createdAt: "2026-12-30T00:00:00Z" },
    "/repos/stdlib": { createdAt: "2026-12-30T00:00:00Z" },
  };
  const pulls: string[] = [];
  const appended: string[] = [];
  const background: Promise<unknown>[] = [];
  const publisher: MindPublisher = {
    head: async (path) => (path === "/repos/config" ? ENTRY_SHA : null),
    admitted: async () => { throw Error("unexpected admission"); },
    appendAsPlatform: async () => [],
    bootstrapFromSeed: vi.fn(),
  };
  const processor = new MindProcessor(
    () => makeItx(async ([, scope, prop, call]) => {
      if (prop === "rewriteRules") return [{ match: "itx.repos", target: "ok", byConfig: true }];
      if (scope !== "repos" || !Array.isArray(prop) || prop[0] !== "get" || !Array.isArray(call)) return;
      if (call[0] === "readFile") return JSON.stringify({ dependencies: { "@repos/stdlib": "../stdlib" } });
      if (call[0] === "pull") pulls.push(String(prop[1]));
    }),
    () => publisher,
  );
  processor.processEvent({
    event: { type: "events.iterate.com/mind/create-requested", offset: 1 } as never,
    state,
    previousState: state,
    delivery: { caughtUp: true } as never,
    append: async (...events) => { appended.push(...events.map(e => e.type)); return [] as never; },
    runInBackground: (fn) => { background.push(fn()); },
    blockProcessorWhile: async () => {},
  });
  await Promise.all(background);
  expect(pulls).toEqual(["/repos/stdlib", "/repos/ui"]);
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

test("repo restarts cross resolution RPC as unavailable, real refusals stay refused", async () => {
  const asked = {
    entry: baseConfigured().entry,
    commit: { path: "/repos/stdlib", commitOid: NEXT_SHA },
    repos: ["/repos/config", "/repos/stdlib"],
  };
  const restart = 'facet "repos" was restarted (loaded identity changed) — its next call runs on the new instance';
  const service = new ModuleResolution({} as never, {} as never);
  const rules = [{ match: "itx.repos", target: "ok", byConfig: true }];
  const invoke = vi.fn(async () => rules);
  const ItxEntrypoint = () => ({ get: () => makeItx(invoke) });
  Object.assign(service, { env: {}, ctx: { exports: { ItxEntrypoint } } });
  const admit = admittedElsewhere(service);
  for (const error of [codedError("FACET_RESTARTED", restart), new Error(restart)]) {
    invoke.mockResolvedValueOnce(rules).mockRejectedValueOnce(error);
    await expect(admit(asked)).rejects.toSatisfy((e: unknown) => failureKind(e) === "disconnected");
  }
  invoke.mockResolvedValueOnce([]);
  await expect(admit(asked)).rejects.toThrow("publication refused");
});

test("MindContract and MindProcessor do not schedule or consume brokered grant-refresh sweeps", async () => {
  expect(MindContract.consumes).not.toContain("events.iterate.com/secret/grants-refresh-due");
  const calls: ItxExpression[] = [];
  const background: Promise<unknown>[] = [];
  const processor = new MindProcessor(
    () =>
      makeItx(async (expr) => {
        calls.push(expr);
        return null;
      }),
    () => ({
      head: async () => null,
      admitted: vi.fn(),
      appendAsPlatform: vi.fn(),
      bootstrapFromSeed: vi.fn(),
    }),
  );
  const createdState: MindState = {
    ...emptyState(),
    creation: { status: "created", offset: 2 },
  };
  processor.processEvent({
    event: { type: "events.iterate.com/mind/created", offset: 2 } as never,
    state: createdState,
    previousState: emptyState(),
    delivery: { caughtUp: true } as never,
    append: async () => [] as never,
    runInBackground: (fn) => {
      background.push(fn());
    },
    blockProcessorWhile: async () => {},
  });
  await Promise.all(background);
  expect(calls).toEqual([["itx", "builtins", "processors", ["enable", "mind"]]]);
});
