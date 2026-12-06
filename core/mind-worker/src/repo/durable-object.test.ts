// The repo facet follows `repo/pushed`, the boundary's fact of a push to the repo's Artifacts remote
// (core/boundary-worker/src/artifacts-events.ts): a push to main lands the tip's
// `repo/commit-completed` once, so `/repos/config` publishes. The facet runs here on node:sqlite
// storage, with the repo's log and `/`'s log in memory and its git log given by the test.
import type { RepoLogEntry } from "iterate/api";
import {
  committedEvent,
  memoryStream,
  nodeSqliteDurableObjectStorage,
  settle,
} from "iterate/stream/test-support";
import { expect, test, vi } from "vitest";
import { RepoContract } from "./contract.ts";
import { RepoFacet } from "./durable-object.ts";
import {
  buildPack,
  encodeCommit,
  hashObject,
  MAX_INFLATED_BYTES,
  treeObjectsOf,
  type GitObjectType,
} from "./git-wire.ts";

const PATH = "/repos/config";
const TIP = "a".repeat(40);
const PARENT = "b".repeat(40);
const ZERO = "0".repeat(40);

test("a push to main lands one `repo/commit-completed` for the tip, on the repo's path alone, and tells the root of it first", async () => {
  const repo = repoWith([TIP, PARENT]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  // the remote answers no diff: a cut list, which a reader takes as a change of anything
  expect(repo.factsOn(PATH)).toEqual([
    {
      path: PATH,
      commitOid: TIP,
      message: `commit ${TIP}`,
      changedPaths: [],
      changedPathsCut: true,
    },
  ]);
  expect(repo.factsOn("/")).toEqual([]);
  expect(repo.toldRoot).toEqual(repo.factsOn(PATH).map((fact) => fact?.commitOid));
});

test("a push of several commits names what each changed since the fact before it", async () => {
  const history = await commitsOfFiles([
    { message: "three", files: { "a.md": "a", "b.md": "b2" } },
    { message: "two", files: { "a.md": "a", "b.md": "b1" } },
    { message: "one", files: { "a.md": "a0" } },
  ]);
  const main = [history[2]!.oid];
  const repo = repoWith(main);
  const git = serveGit(repo.storage, history, { artifacts: history[2]!.oid });
  await repo.facet.announceTip();
  main.unshift(history[0]!.oid, history[1]!.oid);
  git.tips.artifacts = history[0]!.oid;
  await repo.pushed({ ref: "refs/heads/main", after: history[0]!.oid });
  expect(repo.factsOn(PATH).at(-1)).toMatchObject({
    commitOid: history[0]!.oid,
    changedPaths: ["a.md", "b.md"],
  });
});

test("the same push seen again, as a new incarnation's pass over the log, adds nothing", async () => {
  const repo = repoWith([TIP, PARENT]);
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  await repo.restarted();
  expect(repo.factsOn(PATH)).toHaveLength(1);
  expect(repo.toldRoot).toEqual([TIP]);
});

test("a force push back to a commit pushed before publishes it again, after the mind committed past it", async () => {
  const main = [TIP];
  const repo = repoWith(main);
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  // the mind commits past it (a template update, `commitFiles`)
  main.unshift(PARENT);
  await repo.facet.announceTip();
  // a force push of main back to the commit pushed first
  main.shift();
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  expect(repo.factsOn(PATH).map((fact) => fact?.commitOid)).toEqual([TIP, PARENT, TIP]);
  expect(repo.factsOn("/")).toEqual([]);
  expect(repo.toldRoot).toEqual(repo.factsOn(PATH).map((fact) => fact?.commitOid));
});

test("a `repo/pushed` whose payload does not parse is ignored by the reduce, which never throws", () => {
  const repo = repoWith([TIP]);
  const state = RepoContract.initialState();
  for (const payload of [{ ref: 7 }, null, "refs/heads/main"])
    expect(
      repo.facet.processor.reduce({
        event: committedEvent(1, "events.iterate.com/repo/pushed", payload as never),
        state,
      }),
    ).toBeUndefined();
});

// ── whole-tip fetches: a pack with every file of one commit ──

test("a commit sets a file's mode, a change of the mode alone is a commit, and the list names each file that is not plain", async () => {
  const [commit] = await commitsOf(["echo one"]);
  const repo = repoWith([]);
  // a copy kept before modes were held is not answered from: it would call every file plain
  await repo.storage.put("snapshot-3", { tip: commit!.oid, files: {} });
  const git = serveGit(repo.storage, [commit!], { artifacts: commit!.oid });
  expect(await repo.facet.listFiles()).toEqual({
    commitOid: commit!.oid,
    paths: ["notes.md"],
    modes: {},
  });
  // each path's blob id only when asked for: a listing handed to a model stays as it was
  expect(await repo.facet.listFiles({ oids: true })).toMatchObject({
    oids: { "notes.md": await hashObject("blob", new TextEncoder().encode("echo one")) },
  });
  expect(await repo.storage.get("snapshot-3")).toBeUndefined();
  const { commitOid, changedPaths } = await repo.facet.commitFiles({
    message: "a script, a link, and the notes made executable",
    changes: [
      // its text is as it was: the mode alone changes
      { path: "notes.md", content: "echo one", mode: "100755" },
      { path: "bin/run.sh", content: "#!/bin/sh\n", mode: "100755" },
      { path: "latest", content: "bin/run.sh", mode: "120000" },
      { path: "plain.md", content: "plain\n" },
    ],
  });
  expect(changedPaths).toEqual(["notes.md", "bin/run.sh", "latest", "plain.md"]);
  expect(git.pushes).toMatchObject([{ oldOid: commit!.oid, newOid: commitOid }]);
  expect(await repo.facet.listFiles({ commitOid: commitOid! })).toMatchObject({
    commitOid,
    paths: ["bin/run.sh", "latest", "notes.md", "plain.md"],
    modes: { "bin/run.sh": "100755", latest: "120000", "notes.md": "100755" },
  });
  // the kept copy holds the modes: the next incarnation answers them with no fetch
  expect(await repo.storage.get("snapshot-5")).toMatchObject({
    tip: commitOid,
    modes: { "bin/run.sh": "100755", latest: "120000", "notes.md": "100755" },
  });
  // with no mode a file keeps its own, and the same mode again changes nothing
  expect(
    await repo.facet.commitFiles({
      message: "nothing new",
      changes: [{ path: "notes.md", content: "echo one" }],
    }),
  ).toEqual({ commitOid: commit!.oid, changedPaths: [] });
  await expect(
    repo.facet.commitFiles({
      message: "a folder's mode",
      changes: [{ path: "a.md", content: "a", mode: "40000" as never }],
    }),
  ).rejects.toThrow(/has the mode "40000"/);
});

test("a commit moves the tip in the repo's live state: its oid, message, changed paths and the fact's offset", async () => {
  const [first] = await commitsOf(["one"]);
  const repo = repoWith([]);
  serveGit(repo.storage, [first!], { artifacts: first!.oid });
  expect(await repo.facet.liveSnapshot()).toMatchObject({ state: { tip: null } });
  const tips = [];
  for (const [path, message] of [
    ["more.md", "two"],
    ["last.md", "three"],
  ]) {
    const { commitOid } = await repo.facet.commitFiles({
      message: message!,
      changes: [{ path: path!, content: message! }],
    });
    const fact = repo.own.events.findLast(
      (event) => event.type === "events.iterate.com/repo/commit-completed",
    )!;
    const tip = { commitOid, message, changedPaths: [path], offset: fact.offset };
    expect(fact.payload).toMatchObject({ commitOid });
    expect(await repo.facet.liveSnapshot()).toMatchObject({ state: { tip } });
    tips.push(tip);
  }
  expect(tips[1]!.offset).toBeGreaterThan(tips[0]!.offset);
  // a fact whose payload does not parse moves nothing
  expect(
    repo.facet.processor.reduce({
      event: committedEvent(9, "events.iterate.com/repo/commit-completed", { path: PATH } as never),
      state: RepoContract.initialState(),
    }),
  ).toBeUndefined();
});

test("a birth's pull replaces a main that this mind never wrote, and keeps it as a branch", async () => {
  // the stage's Artifacts namespace outlived an earlier mind: its repo holds that mind's commit,
  // which the template does not contain
  const [theirs, first] = await commitsOf(["two", "one"]);
  const [stale] = await commitsOf(["an earlier mind's"]);
  const remote = "https://origin.example/config.git";
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [theirs!, first!, stale!], {
    artifacts: stale!.oid,
    origin: theirs!.oid,
  });
  // any other pull is refused, as it was
  await expect(repo.facet.pull({ remote }, git.fetch)).rejects.toThrow("not a fast-forward");
  expect(git.pushes).toEqual([]);

  const branch = `leftover-${stale!.oid.slice(0, 12)}`;
  expect(await repo.facet.pull({ remote, overLeftover: true }, git.fetch)).toEqual({
    status: "updated",
    commitOid: theirs!.oid,
    previousOid: stale!.oid,
    keptAs: branch,
  });
  // the old main is a branch before main moves
  expect(git.pushes).toEqual([
    { ref: `refs/heads/${branch}`, oldOid: "0".repeat(40), newOid: stale!.oid },
    { ref: "refs/heads/main", oldOid: stale!.oid, newOid: theirs!.oid },
  ]);
  expect(repo.toldRoot).toEqual([theirs!.oid]);
  expect(repo.factsOn(PATH)).toMatchObject([{ commitOid: theirs!.oid }]);
  await expect(repo.facet.push({ remote, overLeftover: true } as never, git.fetch)).rejects.toThrow(
    "overLeftover is a pull's",
  );
});

test("a birth's pull never replaces a main that this mind wrote", async () => {
  const [theirs] = await commitsOf(["one"]);
  const [mine] = await commitsOf(["this mind's"]);
  const remote = "https://origin.example/config.git";
  // a commit that the facet landed
  let repo = repoWith([mine!.oid]);
  let git = serveGit(repo.storage, [theirs!, mine!], { artifacts: mine!.oid, origin: theirs!.oid });
  await repo.facet.announceTip();
  await expect(repo.facet.pull({ remote, overLeftover: true }, git.fetch)).rejects.toThrow(
    "not a fast-forward",
  );
  // a push to main that Cloudflare told of, whose fact has not landed yet
  repo = repoWith([mine!.oid]);
  git = serveGit(repo.storage, [theirs!, mine!], { artifacts: mine!.oid, origin: theirs!.oid });
  repo.gitLogFailures = 100;
  await repo.pushed({ ref: "refs/heads/main", after: mine!.oid });
  expect(repo.toldRoot).toEqual([]);
  await expect(repo.facet.pull({ remote, overLeftover: true }, git.fetch)).rejects.toThrow();
  expect(git.pushes).toEqual([]);
});

/** A created repo at PATH whose main holds `oids`, newest first, and a facet that hosts it. */
function repoWith(oids: string[]) {
  const own = memoryStream(PATH);
  const root = memoryStream("/");
  const storage = facetStorage();
  const state = { gitLogFailures: 0, gitLogError: "Artifacts did not answer", logReads: 0 };
  let pushes = 0;
  // what the facet handed its `waitUntil`
  const behind: Promise<unknown>[] = [];
  // what the mind's facet on `/` was told (`commitLanded`), each by its key: a debt tells again
  const told = new Map<string, string>();
  const scope = {
    append: (...events: Parameters<typeof own.stream.append>) => own.stream.append(...events),
    readEvents: (after: number, limit: number) => own.stream.read(after, limit),
    processors: { claim: async () => {} },
    // a test that serves no git: the diff of a pushed tip is not read
    builtins: {
      cfArtifacts: {
        get: () => ({
          remote: async () => Promise.reject(new Error("no Artifacts remote in this test")),
          createToken: async () => Promise.reject(new Error("no Artifacts remote in this test")),
        }),
      },
    },
    cd: () => ({
      append: (...events: Parameters<typeof root.stream.append>) => root.stream.append(...events),
      invoke: async (expression: unknown[]) => {
        expect(expression.slice(0, 4)).toEqual(["itx", "builtins", "facets", ["get", "mind"]]);
        const [verb, commit] = expression[4] as [string, { commitOid: string; key: string }];
        expect(verb).toBe("commitLanded");
        // the root is told before the fact is on the repo's own log
        expect(own.events.some((event) => event.idempotencyKey === commit.key)).toBe(false);
        told.set(commit.key, commit.commitOid);
        return { asked: true };
      },
    }),
  };
  class Repo extends RepoFacet {
    protected override readonly pushRetryWaitsMs = [1, 1];
    override async log(): Promise<RepoLogEntry[]> {
      state.logReads += 1;
      if (state.gitLogFailures > 0) {
        state.gitLogFailures -= 1;
        throw new Error(state.gitLogError);
      }
      return oids.slice(0, 1).map((oid, at) => ({
        oid,
        message: `commit ${oid}`,
        author: { name: "probe", email: "probe@example.com" },
        committer: { name: "probe", email: "probe@example.com" },
        timestamp: 0,
        parents: oids.slice(at + 1, at + 2),
      }));
    }
  }
  const host = () => {
    // The casts: the Durable Object state and the env, as far as the facet reads them.
    const facet = new Repo(
      {
        props: { iterateContextName: PATH },
        storage,
        waitUntil: (work: Promise<unknown>) => void behind.push(work),
      } as unknown as DurableObjectState,
      { ITX: { get: () => scope } } as never,
    );
    own.engines.splice(0, own.engines.length, facet as never);
    return facet;
  };
  own.stream.append({ type: "events.iterate.com/repo/created", payload: { path: PATH } });
  const repo = {
    facet: host(),
    own,
    storage,
    set gitLogError(words: string) {
      state.gitLogError = words;
    },
    set gitLogFailures(failures: number) {
      state.gitLogFailures = failures;
    },
    get toldRoot() {
      return [...told.values()];
    },
    get logReads() {
      return state.logReads;
    },
    async pushed(push: { ref: string | null; after: string }) {
      const [event] = await own.stream.append({
        type: "events.iterate.com/repo/pushed",
        // as the boundary keys it: by the message, so two pushes of one commit are two facts
        idempotencyKey: `repo/pushed:${push.ref}:${push.after}:${(pushes += 1)}`,
        payload: {
          ref: push.ref,
          before: PARENT,
          after: push.after,
          commits: [],
          totalCommitsCount: 0,
          commitsTruncated: false,
        },
      });
      await repo.facet.waitUntilProcessed({ offset: event!.offset });
      await repo.settled();
    },
    /** A new incarnation on the same storage: its revive reads the log and runs the pass at the head. */
    async restarted() {
      repo.facet = host();
      await repo.facet.revive();
      await repo.settled();
    },
    /** A new incarnation on the same storage that nothing has called yet. */
    rested() {
      repo.facet = host();
    },
    /** Waits until the facet's background work (a push's tries, on real timers) is done: the
     *  engine's marker of work in flight is set when the first starts and deleted when the last
     *  settles. Not a fixed time, which a slow runner can outlast. */
    async settled() {
      await vi.waitFor(() => expect(storage.kv.get("processor-work-started")).toBeUndefined());
    },
    /** Waits for what the facet does behind an answer (`ctx.waitUntil`). */
    async behindAnswers() {
      await Promise.all(behind.splice(0));
    },
    notPublished() {
      return own.events
        .filter((event) => event.type === "events.iterate.com/repo/push-not-published")
        .map(({ idempotencyKey, payload }) => ({ idempotencyKey, payload }));
    },
    factsOn(path: string) {
      return (path === "/" ? root : own).events
        .filter((event) => event.type === "events.iterate.com/repo/commit-completed")
        .map((event) => event.payload);
    },
  };
  return repo;
}

/** A Durable Object's storage as the facet uses it: its SQL, its synchronous KV, and the async
 *  key-value calls. */
function facetStorage() {
  const values = new Map<string, unknown>();
  const kv = new Map<string, unknown>();
  return {
    ...nodeSqliteDurableObjectStorage(),
    kv: {
      get: (key: string) => kv.get(key),
      put: (key: string, value: unknown) => void kv.set(key, value),
      delete: (key: string) => kv.delete(key),
    },
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => void values.set(key, value),
    delete: async (key: string | string[]) => [key].flat().map((k) => values.delete(k)),
  };
}

/** The facet's own `log`: the facet that `repoWith` hosts answers `log` from the oids the test
 *  gave it, so the git log itself is read through the class. */
function gitLog(facet: RepoFacet, options: { from?: string; limit: number }) {
  return RepoFacet.prototype.log.call(facet, options);
}

type Commit = { oid: string; objects: { payload: Uint8Array; type: GitObjectType }[] };

/** Commits of one file each, newest first, each the child of the next: `notes.md` is its word. */
function commitsOf(words: string[]): Promise<Commit[]> {
  return commitsOfFiles(words.map((word) => ({ message: word, files: { "notes.md": word } })));
}

/** Commits of the files given, by their paths, newest first, each the child of the next. */
async function commitsOfFiles(
  commits: { message: string; files: Record<string, string> }[],
): Promise<Commit[]> {
  const made: Commit[] = [];
  let parent: string | undefined;
  for (const { message, files } of commits.toReversed()) {
    const manifest = new Map<string, { oid: string; mode: string }>();
    const blobs: { payload: Uint8Array; type: "blob" }[] = [];
    for (const [path, content] of Object.entries(files)) {
      const blob = new TextEncoder().encode(content);
      manifest.set(path, { oid: await hashObject("blob", blob), mode: "100644" });
      blobs.push({ payload: blob, type: "blob" });
    }
    const { rootOid, trees } = await treeObjectsOf(manifest);
    const probe = { name: "probe", email: "probe@example.com" };
    const commit = encodeCommit({
      author: { ...probe, date: new Date(0) },
      committer: probe,
      message,
      parents: parent ? [parent] : [],
      tree: rootOid,
    });
    parent = await hashObject("commit", commit);
    made.unshift({
      oid: parent,
      objects: [
        { payload: commit, type: "commit" },
        ...trees.map(({ payload }) => ({ payload, type: "tree" as const })),
        ...blobs,
      ],
    });
  }
  return made;
}

/**
 * Git's wire protocol v2 for `history` (newest first), as the facet's transport speaks it: the
 * repo's Artifacts remote is the stubbed global fetch, and `fetch` is an origin's egress. A
 * whole-tip fetch (`deepen 1`) is counted while it is in flight; `hold` keeps them open.
 */
function serveGit(
  storage: ReturnType<typeof facetStorage>,
  history: Commit[],
  tips: {
    artifacts: string;
    origin?: string;
    branches?: Record<string, string>;
    /** The origin's history, when it is asked for whole, is longer than a parse reads. */
    originHistoryTooLong?: true;
    /** The origin's history, when it is asked for whole, is a pack that no one answer carries. */
    originHistoryOverOneAnswer?: true;
    /** A commit's files, asked for with the commit, are more than one answer carries. */
    filesTooLarge?: true;
    /** The origin's advertisement offers no `filter`, and it refuses a fetch that sends one. */
    originRefusesFilter?: true;
  },
) {
  const until = Date.now() + 3_600_000;
  void storage.put("git-remote", "https://artifacts.example/config.git");
  void storage.put("git-token:read", { token: "read-token", until });
  void storage.put("git-token:write", { token: "write-token", until });
  let held = Promise.resolve();
  let heldRefs = Promise.resolve();
  const git = {
    /** What the remotes serve: a test moves `artifacts` to push. */
    tips,
    lsRefs: 0,
    packs: 0,
    packsInFlight: 0,
    mostPacksInFlight: 0,
    failPacks: 0,
    /** Fetches that asked for no file (`filter blob:none`), and fetches of files by their ids. */
    treeFetches: 0,
    blobFetches: 0,
    advertisements: 0,
    /** The Artifacts remote answers nothing. */
    down: false,
    /** Each push that the Artifacts remote took, in order. The served tips stay where the test
     *  put them. */
    pushes: [] as { ref: string; oldOid: string; newOid: string }[],
    /** The last pack that the origin sent, and the pack of each push that the Artifacts remote took. */
    packSent: new Uint8Array(0) as Uint8Array,
    packsPushed: [] as Uint8Array[],
    hold() {
      let release!: () => void;
      held = new Promise((resolve) => (release = resolve));
      return release;
    },
    /** Holds each answer to an ls-refs that was asked before the release: what it names is read
     *  when it is asked. */
    holdRefs() {
      let release!: () => void;
      heldRefs = new Promise((resolve) => (release = resolve));
      return () => {
        heldRefs = Promise.resolve();
        release();
      };
    },
    async fetch(request: Request): Promise<Response> {
      const sent = new Uint8Array(await request.arrayBuffer());
      const body = new TextDecoder().decode(sent.subarray(0, 65_536));
      if (git.down) return new Response("no answer", { status: 503 });
      if (request.url.endsWith("/git-receive-pack")) {
        // after the push's one line and its flush
        git.packsPushed.push(sent.subarray(Number.parseInt(body.slice(0, 4), 16) + 4));
        // the first line of a push: the ref's old commit, its new one, and the ref
        const [, oldOid, newOid, ref] = /([0-9a-f]{40}) ([0-9a-f]{40}) (refs\/[^\0\n]+)/.exec(body)!;
        git.pushes.push({ ref: ref!, oldOid: oldOid!, newOid: newOid! });
        return gitAnswer([pktLine("unpack ok"), pktLine(`ok ${ref}`)]);
      }
      const atOrigin = new URL(request.url).hostname === "origin.example";
      const tip = atOrigin ? tips.origin : tips.artifacts;
      if (request.url.endsWith("/info/refs?service=git-upload-pack")) {
        git.advertisements += 1;
        const offered = atOrigin && tips.originRefusesFilter ? "shallow" : "shallow filter";
        return gitAnswer([
          pktLine("# service=git-upload-pack"),
          new TextEncoder().encode("0000"),
          pktLine("version 2"),
          pktLine("ls-refs"),
          pktLine(`fetch=${offered}`),
        ]);
      }
      if (atOrigin && tips.originRefusesFilter && body.includes("filter "))
        return new Response("unexpected line: filter blob:none", { status: 400 });
      if (body.includes("command=ls-refs")) {
        git.lsRefs += 1;
        const others = Object.entries(tips.branches || {}).map(([name, oid]) =>
          pktLine(`${oid} refs/heads/${name}`),
        );
        const main = tip ? [pktLine(`${tip} refs/heads/main`)] : [];
        await heldRefs;
        return gitAnswer([...main, ...others]);
      }
      const want = history.findIndex(({ oid }) => body.includes(`want ${oid}`));
      const noFiles = body.includes("filter blob:none\n");
      if (noFiles) git.treeFetches += 1;
      if (want === -1) {
        // files wanted by their ids: each blob of the history that is named
        const wanted = new Set([...body.matchAll(/want ([0-9a-f]{40})/g)].map((match) => match[1]));
        const blobs = [];
        for (const object of history.flatMap(({ objects }) => objects))
          if (object.type === "blob" && wanted.has(await hashObject("blob", object.payload)))
            blobs.push(object);
        git.blobFetches += 1;
        const pack = await buildPack(blobs);
        return gitAnswer([pktLine("packfile"), pktBytes(Uint8Array.of(1, ...pack))]);
      }
      if (tips.filesTooLarge && !noFiles) {
        git.packs += 1;
        return new Response(new Uint8Array(16 * 1024 * 1024 + 1));
      }
      if (body.includes("deepen 1\n") && !noFiles) {
        git.packs += 1;
        git.packsInFlight += 1;
        git.mostPacksInFlight = Math.max(git.mostPacksInFlight, git.packsInFlight);
        try {
          await held;
          // an answer a moment later, so a second fetch made meanwhile is in flight with it
          await settle(1);
          if (git.failPacks > 0) {
            git.failPacks -= 1;
            return new Response("upload-pack failed", { status: 400 });
          }
        } finally {
          git.packsInFlight -= 1;
        }
      }
      const objects = history
        .slice(want)
        .flatMap(({ objects }) => objects)
        .filter((object) => !noFiles || object.type !== "blob");
      if (tips.originHistoryTooLong && tip === tips.origin && !body.includes("deepen 1\n"))
        for (const fill of [1, 2])
          objects.push({
            payload: new Uint8Array(MAX_INFLATED_BYTES / 2 + 1).fill(fill),
            type: "blob",
          });
      if (tips.originHistoryOverOneAnswer && tip === tips.origin && !noFiles) {
        // bytes that no deflate makes smaller
        const noise = new Uint8Array(17 * 1024 * 1024);
        for (let at = 0; at < noise.length; at += 65_536)
          crypto.getRandomValues(noise.subarray(at, at + 65_536));
        objects.push({ payload: noise, type: "blob" });
      }
      const pack = await buildPack(objects);
      if (atOrigin) git.packSent = pack;
      // sideband frames of the size git sends
      const frames = [];
      for (let at = 0; at < pack.length; at += 65_515)
        frames.push(pktBytes(Buffer.concat([Uint8Array.of(1), pack.subarray(at, at + 65_515)])));
      return gitAnswer([pktLine("packfile"), ...frames]);
    },
  };
  vi.stubGlobal("fetch", git.fetch);
  return git;
}

function gitAnswer(lines: Uint8Array[]): Response {
  return new Response(new Blob([...lines, new TextEncoder().encode("0000")]));
}

function pktLine(line: string): Uint8Array {
  return pktBytes(new TextEncoder().encode(`${line}\n`));
}

function pktBytes(payload: Uint8Array): Uint8Array {
  const length = new TextEncoder().encode((payload.length + 4).toString(16).padStart(4, "0"));
  return Buffer.concat([length, payload]);
}

// ── a repo is archived, never deleted ──

test("a repo is archived and restored by its facts, and a request to delete it does nothing", () => {
  const { processor } = repoWith([TIP]).facet;
  const after = (state: ReturnType<typeof RepoContract.initialState>, offset: number, fact: string) =>
    processor.reduce({
      event: committedEvent(offset, `events.iterate.com/repo/${fact}`, { path: PATH }),
      state,
    });
  const born = after(RepoContract.initialState(), 1, "created")!;
  expect(after(born, 2, "delete-requested")).toBeUndefined();
  const archived = after(born, 2, "archived")!;
  expect(archived).toMatchObject({ archived: { offset: 2 }, deletion: null });
  expect(after(archived, 3, "archived")).toBeUndefined();
  expect(after(archived, 3, "restored")).toMatchObject({ archived: null, restoredAt: 3 });
  // a repo that was never made, and one that is not archived
  expect(after(RepoContract.initialState(), 1, "archived")).toBeUndefined();
  expect(after(born, 2, "restored")).toBeUndefined();
});

test("an archived repo is read and not written, and a restored one is written again", async () => {
  const repo = repoWith([TIP]);
  await repo.facet.setOrigin("https://example.com/a.git");
  repo.own.stream.append({ type: "events.iterate.com/repo/archived", payload: { path: PATH } });
  expect(await repo.facet.origin()).toBe("https://example.com/a.git");
  await expect(repo.facet.setOrigin(null)).rejects.toThrow(
    'repo /repos/config: archived — itx.repos.create("/repos/config") restores it',
  );
  await expect(
    repo.facet.commitFiles({ message: "m", changes: [{ path: "a", content: "a" }] }),
  ).rejects.toThrow(/archived/);
  repo.own.stream.append({ type: "events.iterate.com/repo/restored", payload: { path: PATH } });
  expect(await repo.facet.setOrigin(null)).toEqual({ origin: null });
});
