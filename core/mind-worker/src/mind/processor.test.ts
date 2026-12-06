// The mind's processor: how a mind is born from the repos its config names, and how a commit of
// one of them publishes the mind's code. The processor runs here with repos and a publisher that
// record what they are asked.
import type { ItxExpression } from "iterate/expression";
import { identityHashOf, type SignedRecord } from "iterate/mind-identity";
import { sha256Hex } from "core-itx";
import { ProcessorEngine, type StreamEvent, type StreamEventInput } from "iterate/stream/processor";
import { memoryStorage, memoryStream } from "iterate/stream/test-support";
import { expect, test, vi } from "vitest";
import { newIdentityLog } from "../../../lib/src/test-support/identity-log.ts";
import { MindContract, type MindState } from "./contract.ts";
import { MindProcessor } from "./processor.ts";
import { importedTopFolders } from "iterate/publication-check";
import { admittedTree, type MindPublisher, type TreeReader } from "./publication.ts";

test("a commit of a repo that the mind's code imports from publishes the newest commit of every repo of the tree, and names them", async () => {
  const mind = mindOf({
    owes: false,
    probed: aConfig,
    repos: {
      "/repos/config": {
        "worker.ts": `import { init } from "@repos/stdlib/init.ts"; export default class { ready = init(); }`,
      },
      "/repos/stdlib": { "init.ts": "export const init = () => true;" },
      // nothing imports from it: a publication never reads it
      "/repos/kernel": { "README.md": "what only a deploy can change" },
    },
  });
  // a push to stdlib: its commit's fact asks for a publication
  const pushed = { path: "/repos/stdlib", commitOid: "stdlib@1", offset: 9 };
  mind.deliver({ ...mind.state, newestAsking: pushed, unpublishedCommits: [pushed] });
  await mind.settled();

  expect(mind.published).toEqual([
    "files /repos/config",
    "files /repos/stdlib",
    "identity stdlib/init.ts",
    "identity config/worker.ts",
    "probe",
    "keep config/worker.ts",
    "append",
    "append",
  ]);
  const [modules, pointer, updated] = mind.platformFacts;
  const commits = { "/repos/config": "seed", "/repos/stdlib": "stdlib@1" };
  expect(updated).toMatchObject({
    type: "events.iterate.com/mind/worker-updated",
    payload: { trigger: { path: "/repos/stdlib", commitOid: "stdlib@1" }, commits, generation: 9 },
  });
  // the pointer names the tree by its commits, so a load reads the same files every time
  expect(modules).toMatchObject({ payload: { match: "itx.config.modules" } });
  expect(pointer).toMatchObject({
    payload: {
      match: "itx.config",
      target: [
        "itx",
        "builtins",
        "workers",
        [
          "get",
          {
            source: [
              "itx",
              "config",
              ["modules", { commits, entry: { repo: "/repos/config", module: "worker.ts" } }],
            ],
            mainModule: "config/worker.ts",
          },
        ],
      ],
    },
  });
  expect(mind.current).toMatchObject({ published: { commits }, unpublishedCommits: [] });
});

test("a commit asks for a publication when its repo is part of what the mind runs; any repo's commit does before the first publication and after a refused one", async () => {
  const root = memoryStream("/");
  const committed = (path: string, commitOid: string) => ({
    type: "events.iterate.com/repo/commit-completed",
    payload: { path, commitOid, message: "a commit", changedPaths: [] },
  });
  // A new engine on new storage reduces the whole log, through the contract's own `consumes`.
  // It answers the commits whose publication is owed, each by the offset of its fact.
  const owedAfter = async (...events: StreamEventInput[]) => {
    root.stream.append(...events);
    const engine = new ProcessorEngine(reducingProcessor(), {
      stream: root.stream,
      storage: memoryStorage(),
    });
    const { unpublishedCommits } = (await engine.snapshot()).state;
    return Object.fromEntries(
      unpublishedCommits.map(({ path, commitOid, offset }) => [`${path} ${commitOid}`, offset]),
    );
  };
  /** The outcome of the publication that the commit fact at offset `generation` asked for. */
  const outcome = (type: string, generation: number, payload: object) => ({
    type: `events.iterate.com/mind/${type}`,
    payload: { trigger: { path: "/repos/config", commitOid: "c1" }, generation, ...payload },
  });

  // nothing runs yet: every repo's commit may be what makes the first publication possible
  const first = await owedAfter(
    configuredEvent({}),
    committed("/repos/stdlib", "s1"),
    committed("/repos/config", "c1"),
  );
  expect(Object.keys(first)).toEqual(["/repos/stdlib s1", "/repos/config c1"]);

  // the publication that the config's commit asked for runs config and stdlib
  const published = outcome("worker-updated", first["/repos/config c1"]!, {
    commits: { "/repos/config": "c1", "/repos/stdlib": "s1" },
    modules: {},
  });
  // The kernel's repo is not part of what runs, and a repo deeper than /repos/<name> never is:
  // their commits ask for nothing. Stdlib's does.
  const running = await owedAfter(
    published,
    committed("/repos/kernel", "k1"),
    committed("/repos/github.com/iterate/core", "g1"),
    committed("/repos/stdlib", "s2"),
  );
  // stdlib's first commit, from before that publication, is published by it and owed no more
  expect(Object.keys(running)).toEqual(["/repos/stdlib s2"]);

  // after a refused publication, a commit of a repo outside the tree may be what mends it
  const refused = outcome("worker-update-failed", running["/repos/stdlib s2"]!, {
    error: "config/worker.ts imports from /repos/words, which has no commit on main",
  });
  expect(Object.keys(await owedAfter(refused, committed("/repos/words", "w1")))).toEqual([
    "/repos/words w1",
  ]);
});

test("a mind is born by making the repos that its config names and cloning the ones with an origin, once; its first publication is what creates it", async () => {
  const mind = mindOf({ owes: false });
  const unborn: MindState = {
    ...mind.state,
    creation: { status: "requested", offset: 2 },
    configured: configuredEvent({
      repos: [
        { path: "/repos/config", origin: null },
        { path: "/repos/stdlib", origin: "https://git.example.org/repos/stdlib" },
      ],
    }).payload as MindState["configured"],
    repos: {},
    repoTips: {},
    newestAsking: null,
    published: null,
    lastPublicationFactOffset: null,
  };
  mind.deliver(unborn);
  await mind.settled();
  // a second pass of the same incarnation, before the repos' facts reached the state
  mind.deliver(unborn);
  await mind.settled();

  expect(mind.root.did).toEqual([
    "create /repos/config",
    "create /repos/stdlib",
    "setOrigin /repos/stdlib https://git.example.org/repos/stdlib",
    'pull /repos/stdlib {"remote":"https://git.example.org/repos/stdlib",\"overLeftover\":true}',
  ]);
  // its repos are there and nothing runs yet: the mind is not created
  expect(mind.facts).toEqual([]);

  // the first publication landed: the next pass creates the mind
  mind.deliver({
    ...unborn,
    published: { commits: { "/repos/config": "seed" } },
    lastPublicationFactOffset: 7,
  });
  await mind.settled();
  expect(mind.facts.map((fact) => fact.type)).toEqual([
    "events.iterate.com/itx/ingress-configured",
    "events.iterate.com/mind/created",
  ]);
});

test("a publication keeps the entry module's files after its probe passed and before it appends the pointer", async () => {
  const mind = mindOf({ owes: true, head: "seed", probed: aConfig });
  mind.deliver(mind.state);
  await mind.settled();
  expect({
    published: mind.published,
    facts: mind.platformFacts.map((fact) => fact.type),
  }).toEqual({
    published: [
      "files /repos/config",
      "identity config/worker.ts",
      "probe",
      "keep config/worker.ts",
      "append",
      "append",
    ],
    facts: [
      "events.iterate.com/itx/rewrite-rule-configured",
      "events.iterate.com/itx/rewrite-rule-configured",
      "events.iterate.com/mind/worker-updated",
    ],
  });
});

test("a publication whose probe is refused keeps nothing", async () => {
  const mind = mindOf({
    owes: true,
    head: "seed",
    probed: { ...aConfig, configEntrypoint: false },
  });
  mind.deliver(mind.state);
  await mind.settled();
  expect(mind).toMatchObject({
    published: ["files /repos/config", "identity config/worker.ts", "probe", "append"],
    platformFacts: [{ type: "events.iterate.com/mind/worker-update-failed" }],
  });
});

test("the state keeps the mind's config as the latest `mind/configured` says it: its repos, its entry and the kernel's commit", async () => {
  // a new engine on new storage reduces the whole log, through the contract's own `consumes`
  const root = memoryStream("/");
  const configuredAfter = async (events: StreamEventInput[]) => {
    root.stream.append(...events);
    const engine = new ProcessorEngine(reducingProcessor(), {
      stream: root.stream,
      storage: memoryStorage(),
    });
    return (await engine.snapshot()).state.configured;
  };
  expect(await configuredAfter([])).toBeNull();
  expect(await configuredAfter([configuredEvent({})])).toMatchObject({
    zones: ["example.com"],
    signingKey: "REDACTED",
    repos: [{ path: "/repos/config", origin: null }],
    entry: { repo: "/repos/config", module: "worker.ts" },
    kernel: { commit: "a".repeat(40), dirty: false },
  });
  // a deploy from a newer kernel commit: the state says the newer one
  const newer = { commit: "b".repeat(40), dirty: true };
  expect(await configuredAfter([configuredEvent({ kernel: newer })])).toMatchObject({
    kernel: newer,
  });
});

test("the root keeps a log for each mind id and never empties one: after one id's genesis, another id's genesis and a further record of the first, it holds both logs, whatever the deploys named", async () => {
  const [first, other] = [await newIdentityLog(), await newIdentityLog()];
  const second = await first.next(first.genesis, { alsoKnownAs: ["did:example:ada"] });
  const third = await first.next(second, { alsoKnownAs: [] });
  const deployed = (mindId: string, _versionId: string) => [configuredEvent({ mindId })];
  const accepted = async (signed: SignedRecord, mind: string) => ({
    type: "events.iterate.com/mind/identity-record-accepted",
    // as the append boundary stamps the platform's own append
    source: { platform: true as const },
    payload: {
      mind,
      hash: await identityHashOf(signed.record),
      record: signed.record,
      signatures: signed.signatures,
      signedBy: [],
    },
  });
  const root = memoryStream("/");
  // a new engine on new storage reduces the whole log, through the contract's own `consumes`
  const identitiesAfter = async (...events: StreamEventInput[]) => {
    root.stream.append(...events);
    const processor = reducingProcessor();
    const engine = new ProcessorEngine(processor, {
      stream: root.stream,
      storage: memoryStorage(),
    });
    return (await engine.snapshot()).state.identities;
  };
  const born = {
    head: first.mind,
    position: 1,
    current: JSON.parse(first.genesis.record),
    refused: null,
  };
  // a record folds into the log of its own mind id, with no deploy before it
  expect(await identitiesAfter(await accepted(first.genesis, first.mind))).toEqual({
    [first.mind]: born,
  });
  // A deploy names the first id, then the other id, then the first again by the Worker's first
  // version, whose record the log holds already. None of that touches a log.
  const otherBorn = {
    head: other.mind,
    position: 1,
    current: JSON.parse(other.genesis.record),
    refused: null,
  };
  expect(
    await identitiesAfter(
      ...deployed(first.mind, "version-1"),
      ...deployed(other.mind, "version-2"),
      await accepted(other.genesis, other.mind),
      ...deployed(first.mind, "version-1"),
    ),
  ).toEqual({ [first.mind]: born, [other.mind]: otherBorn });
  // the third record before the second is not the next: it stays in the log, and is not folded
  expect(await identitiesAfter(await accepted(third, first.mind))).toMatchObject({
    [first.mind]: { position: 1 },
  });
  const grown = {
    head: await identityHashOf(second.record),
    position: 2,
    current: JSON.parse(second.record),
    refused: null,
  };
  expect(await identitiesAfter(await accepted(second, first.mind))).toEqual({
    [first.mind]: grown,
    [other.mind]: otherBorn,
  });
  // an event of either type that the platform did not write is passed over
  const { source: _stamp, ...unstamped } = await accepted(third, first.mind);
  expect(
    await identitiesAfter(unstamped, {
      type: "events.iterate.com/mind/identity-record-refused",
      payload: { mind: first.mind, reason: "forged", message: "a sentence" },
    }),
  ).toEqual({ [first.mind]: grown, [other.mind]: otherBorn });
  const [refusedEvent] = await root.stream.append({
    type: "events.iterate.com/mind/identity-record-refused",
    source: { platform: true },
    payload: { mind: first.mind, reason: "not-next", message: "a sentence" },
  });
  expect(await identitiesAfter()).toEqual({
    [first.mind]: { ...grown, refused: { offset: refusedEvent!.offset, reason: "not-next" } },
    [other.mind]: otherBorn,
  });
  // the same record again, as an append that was not said to be stored: nothing changes
  expect(await identitiesAfter(await accepted(second, first.mind))).toMatchObject({
    [first.mind]: { position: 2 },
  });
});

function rootWithRow(consumes: string[]) {
  const row = { consumes, did: [] as string[], written: 0, down: false };
  const root = memoryStream("/");
  const storage = memoryStorage();
  /** Appends `events` as one span and delivers it through the row. */
  const pushed = async (
    { engine }: Pick<Incarnation, "engine">,
    events: StreamEventInput[],
  ): Promise<void> => {
    const committed = (await root.stream.append(...events)) as StreamEvent[];
    await engine.processEventBatch(
      committed.filter(({ type }) => row.consumes.includes(type)),
      { after: committed[0]!.offset - 1, through: committed.at(-1)!.offset },
    );
  };
  return { root, storage, row, pushed };
}

type Incarnation = { engine: ProcessorEngine<MindState>; settled: () => Promise<void> };

/** ONE INCARNATION OF THE ROOT'S MIND PROCESSOR on the root's log and checkpoint: a new
 *  processor and a new engine, as after a restart. `settled` waits for the work it started in
 *  the background. */
function incarnationOf({
  root,
  storage,
  row,
}: Pick<ReturnType<typeof rootWithRow>, "root" | "storage" | "row">): Incarnation {
  const invoke = async (expression: ItxExpression) => {
    const [registry, last] = [expression[2], expression.at(-1)];
    const [verb, name] = Array.isArray(last) ? last : [];
    if (registry !== "processors" || verb !== "enable" || name !== "mind")
      throw new Error(`the test's root has no ${JSON.stringify(expression)}`);
    if (row.down) throw new Error("the root was not reached");
    row.did.push("processors.enable mind");
    // as the kernel's `processors.enable` does: the row is written when its types are not the
    // contract's (core/itx src/context/built-ins.ts)
    const consumes = [...MindContract.consumes, "events.iterate.com/itx/woken"];
    if (JSON.stringify(row.consumes) === JSON.stringify(consumes)) return { name };
    row.consumes = consumes;
    row.written += 1;
    return { name };
  };
  return {
    engine: new ProcessorEngine(
      new MindProcessor(
        () => ({ invoke, [Symbol.dispose]() {} }) as unknown as ReturnType<ItxScope>,
        () => ({}) as MindPublisher,
      ),
      { stream: root.stream, storage, fedByPushes: true },
    ),
    // the engine's own background work
    settled: () => new Promise((resolve) => setTimeout(resolve, 20)),
  };
}

function mindOf({
  owes,
  head = "seed",
  there = {},
  probed = {},
  repos = { "/repos/config": { "worker.ts": "export default class {}\n" } },
  pointerAnswers,
}: {
  owes: boolean;
  /** The files of each repo of the mind. A repo but `/repos/config` has one commit,
   *  `<name>@1`. A publication reads these for their imports; what loads them is the
   *  publisher's own, given here. */
  repos?: Record<string, Record<string, string>>;
  /** What each read of main's head answers, in turn; the last answer stays. */
  head?: string | string[];
  /** What the publication's probe answers: by default nothing of a config, so it is refused. */
  probed?: unknown;
  /** What the root holds already under the daily refresh's key and name. The schedule is the
   *  mind's own, every six hours; `failed`: its last fire failed, so it is parked. */
  there?: { schedule?: true | "failed"; row?: true };
  /** When the root answers an append that changes its rules: it has committed it at once, and
   *  answers once every older snapshot of its rules has ended (`/`'s revocation fence). */
  pointerAnswers?: Promise<void>;
}) {
  const asked: string[] = [];
  /** What the publication asked of its publisher, in order. */
  const published: string[] = [];
  const facts: StreamEventInput[] = [];
  const platformFacts: StreamEventInput[] = [];
  const background: Promise<unknown>[] = [];
  let headReads = 0;
  const state: MindState = MindContract.stateSchema.parse({
    creation: { status: "created", offset: 2 },
    configured: configuredEvent({}).payload,
    repos: Object.fromEntries(
      Object.keys(repos).map((path) => [path, { createdAt: "2026-11-24T00:00:00.000Z" }]),
    ),
    repoTips: { "/repos/config": { commitOid: "seed", offset: 5 } },
    newestAsking: SEED,
    unpublishedCommits: owes ? [SEED] : [],
    lastPublicationFactOffset: owes ? null : 6,
    published: owes ? null : { commits: { "/repos/config": "seed" } },
  });
  // The root's own schedules and rows, as the daily refresh of the grants asks for them: what it
  // read and what it wrote, in order.
  // `refusals`: what the next call of a repo's `create` or `pull` throws, as "<verb>: <error>"
  const root = {
    schedule: there.schedule,
    row: there.row,
    did: [] as string[],
    refusals: [] as string[],
  };
  const ofTheRoot = (expression: ItxExpression): { answer: unknown } | undefined => {
    const [registry, last] = [expression[2], expression.at(-1)];
    const [verb, argument] = Array.isArray(last) ? last : [];
    // the root's own row, which every incarnation compares with the contract once
    if (registry === "processors" && verb === "enable") return { answer: { name: argument } };
    if (registry === "subscriptions" && verb === "get") return { answer: root.row ? {} : null };
    if (registry === "schedules" && verb === "get")
      return {
        answer: root.schedule
          ? {
              key: "grant-refresh",
              when: { everyMs: 6 * 3_600_000 },
              events: [{ type: "events.iterate.com/secret/grants-refresh-due", payload: {} }],
              ...(root.schedule === "failed" && {
                failure: { error: "the append was refused", offset: 9 },
              }),
            }
          : null,
      };
    if (registry === "schedules" && verb === "set") {
      const { key, when, events } = argument as {
        key: string;
        when: { everyMs: number };
        events: { type: string }[];
      };
      root.did.push(`schedule ${key} every ${when.everyMs / 3_600_000} h: ${events[0]?.type}`);
      return { answer: { key } };
    }
    if (verb === "append") {
      const { payload } = argument as {
        payload: { name: string; consumes: string[]; ordered: boolean; target: string[] };
      };
      root.did.push(
        `row ${payload.name} for ${payload.consumes.join(",")}, ordered ${payload.ordered}: ${payload.target.join(".")}`,
      );
      return { answer: [] };
    }
    return undefined;
  };
  // The processor asks the root for its own row and schedules alone: a publication reads the
  // repos through its publisher.
  const invoke = async (expression: ItxExpression) => {
    // A repo is made, and cloned, through the mind's collection (`itx.builtins.repos`): a pull
    // goes out through its caller's egress, which the collection hands the repo. A pull asked of
    // the repo's own facet (`cd(path).facets.get("repo")`) is one that a real repo refuses.
    const [verb, ...args] = expression.at(-1) as [string, ...unknown[]];
    const at = expression[2];
    if (at === "repos" && root.refusals[0]?.startsWith(`${verb}: `))
      throw new Error(root.refusals.shift()!.slice(verb.length + 2));
    if (at === "repos" && verb === "create") {
      root.did.push(`create ${args[0]}`);
      return { path: args[0] };
    }
    const got = expression[3];
    if (at === "repos" && Array.isArray(got) && got[0] === "get" && verb === "readFile")
      return repos[String(got[1])]?.[String(args[0])] || null;
    if (at === "repos" && Array.isArray(got) && got[0] === "get") {
      root.did.push(
        [verb, got[1], ...args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))].join(" "),
      );
      return {};
    }
    if (Array.isArray(at) && at[0] === "cd" && String(at[1]).startsWith("/repos/") && verb === "pull")
      throw new Error(`repo ${at[1]}: a pull or push goes through its caller's egress`);
    const rootsOwn = ofTheRoot(expression);
    if (rootsOwn) return rootsOwn.answer;
    throw new Error(`the test's root has no ${JSON.stringify(expression)}`);
  };
  // the state last delivered, which the platform's facts reduce onto, each at the next offset
  let current = state;
  let nextOffset = 100;
  const deliver = (delivered: MindState) =>
    (current = delivered) &&
    processor.processEvent({
      state: delivered,
      delivery: { caughtUp: true },
      append: async (...events: StreamEventInput[]) => {
        facts.push(...events);
      },
      runInBackground: (work: () => Promise<unknown>) => void background.push(work()),
    } as unknown as Parameters<MindProcessor["processEvent"]>[0]);
  const reader: TreeReader = {
    // A commit that main is at does not load here unless `probed` says so: by default the probe
    // answers nothing of a config, and the publication is refused, an outcome like any other.
    head: async (repoPath) => {
      if (repoPath !== "/repos/config") return `${repoPath.slice("/repos/".length)}@1`;
      headReads += 1;
      return typeof head === "string" ? head : head[Math.min(headReads, head.length) - 1]!;
    },
    files: async (repoPath) => {
      published.push(`files ${repoPath}`);
      return repos[repoPath]!;
    },
    importedFolders: async (files, entry, where) => importedTopFolders(files, entry, where),
    resolution: async () => ({
      identitiesOf: async (modules) =>
        Object.fromEntries(
          modules.map((module) => {
            published.push(`identity ${module}`);
            return [module, { identity: "identity" }];
          }),
        ),
      keepProbeResolved: async () => {},
      keepModules: async (mainModule) => void published.push(`keep ${mainModule}`),
      [Symbol.dispose]: () => {},
    }),
    probe: async () => {
      published.push("probe");
      return probed;
    },
  };
  const publisher: MindPublisher = {
    head: reader.head,
    // in the test's own process; in a mind the stateless entrypoint runs it (resolution.ts)
    admitted: (asked) => admittedTree(asked, reader),
    // The platform's fact lands on `/` and is delivered to this processor before the publication's
    // own work returns: the order a root's log gives.
    appendAsPlatform: async (...events: StreamEventInput[]) => {
      published.push("append");
      platformFacts.push(...events);
      asked.push("publication:outcome delivered while it runs");
      let reduced = current;
      for (const event of events)
        reduced =
          processor.reduce({
            event: { ...event, offset: nextOffset++ } as unknown as Parameters<
              MindProcessor["reduce"]
            >[0]["event"],
            state: reduced,
          } as Parameters<MindProcessor["reduce"]>[0]) || reduced;
      deliver(reduced);
      if (events.some(({ type }) => type === "events.iterate.com/itx/rewrite-rule-configured"))
        await pointerAnswers;
    },
  };
  const incarnation = () =>
    new MindProcessor(
      () => ({ invoke, [Symbol.dispose]() {} }) as unknown as ReturnType<ItxScope>,
      () => publisher,
    );
  let processor = incarnation();
  return {
    state,
    asked,
    published,
    facts,
    platformFacts,
    root,
    deliver,
    /** The state once the fact of commit `commitOid` arrived at `offset`: its publication is owed.
     *  `newer`: the fact of a commit after it arrived too. */
    owing: (
      commitOid: string,
      offset: number,
      newer?: { commitOid: string; offset: number },
    ): MindState => {
      const [first, ...later] = [{ commitOid, offset }, ...(newer ? [newer] : [])].map(
        (commit) => ({ path: "/repos/config", ...commit }),
      );
      const newest = later.at(-1) || first!;
      return {
        ...state,
        repoTips: { "/repos/config": { commitOid: newest.commitOid, offset: newest.offset } },
        newestAsking: newest,
        unpublishedCommits: [first!, ...later],
      };
    },
    /** The state last delivered, with the platform's facts reduced onto it. */
    get current() {
      return current;
    },
    /** A new incarnation of the root: a new processor over the same repo, publisher and storage. */
    restart() {
      processor = incarnation();
    },
    /** How many times a publication read main's head. */
    get headReads() {
      return headReads;
    },
    /** Every piece of background work the processor started has ended, with what it started. */
    async settled() {
      for (let seen = 0; seen < background.length; seen = background.length)
        await Promise.all(background);
    },
  };
}

type ItxScope = ConstructorParameters<typeof MindProcessor>[0];

// what the probe answers of a config whose entry is an RpcTarget class that constructs
const aConfig = { configEntrypoint: true, constructError: null, classes: {} };

// the refusal of a commit that a newer commit superseded
const superseded = (commitOid: string, generation: number, by: string) => ({
  type: "events.iterate.com/mind/worker-update-failed",
  idempotencyKey: `mind/publication:${generation}`,
  payload: {
    trigger: { path: "/repos/config", commitOid },
    generation,
    error: `/repos/config moved on to ${by} before this commit was published`,
    superseded: true,
  },
});

/** The config repo's commit that every mind of `mindOf` starts with, and the fact that asked for
 *  its publication. */
const SEED = { path: "/repos/config", commitOid: "seed", offset: 5 };

/** `mind/configured`, as the mind Worker appends it: one repo that is the mind's code, unless
 *  `changed` says otherwise. */
function configuredEvent(changed: object) {
  return {
    type: "events.iterate.com/mind/configured",
    payload: {
      mindId: "a".repeat(64),
      controlPlaneHostname: "iterate.example.com",
      zones: ["example.com"],
      ownerEmails: ["ada@elsewhere.example"],
      topology: "full-cloudflare",
      signingKey: "REDACTED",
      repos: [{ path: "/repos/config", origin: null }],
      entry: { repo: "/repos/config", module: "worker.ts" },
      kernel: { commit: "a".repeat(40), dirty: false },
      ...changed,
    },
  };
}

test("an archived repo leaves the mind's catalog, and a restored one is listed again", () => {
  const processor = reducingProcessor();
  const after = (state: MindState, fact: string, offset: number) =>
    processor.reduce({
      event: {
        type: `events.iterate.com/repo/${fact}`,
        offset,
        payload: { path: "/repos/x" },
        createdAt: `2026-12-0${offset}T00:00:00.000Z`,
      },
      state,
    } as unknown as Parameters<MindProcessor["reduce"]>[0]) as MindState;
  const born = after(MindContract.initialState(), "created", 1);
  expect(born.repos).toEqual({ "/repos/x": { createdAt: "2026-12-01T00:00:00.000Z" } });
  const archived = after(born, "archived", 2);
  expect(archived.repos).toEqual({});
  expect(after(archived, "restored", 3).repos).toEqual({
    "/repos/x": { createdAt: "2026-12-03T00:00:00.000Z" },
  });
});

/** A processor that only reduces: it reaches no context and no publisher. */
const reducingProcessor = () =>
  new MindProcessor(
    () => {
      throw new Error("the reduce reaches no context");
    },
    () => ({}) as MindPublisher,
  );
