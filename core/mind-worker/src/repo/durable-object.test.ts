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

test("a git push names the paths that its commit changed: a change, an addition and a delete", async () => {
  const [pushed, before] = await commitsOfFiles([
    { message: "two", files: { "a.md": "a2", "dir/new.md": "new", "same.md": "same" } },
    { message: "one", files: { "a.md": "a1", "gone.md": "gone", "same.md": "same" } },
  ]);
  const repo = repoWith([pushed!.oid, before!.oid]);
  serveGit(repo.storage, [pushed!, before!], { artifacts: pushed!.oid });
  await repo.pushed({ ref: "refs/heads/main", after: pushed!.oid });
  expect(repo.factsOn(PATH)).toEqual([
    {
      path: PATH,
      commitOid: pushed!.oid,
      message: `commit ${pushed!.oid}`,
      changedPaths: ["a.md", "dir/new.md", "gone.md"],
    },
  ]);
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

test("a push that changed more paths than a fact lists names the first of them and says that the list is cut", async () => {
  const many = Object.fromEntries(
    Array.from({ length: 1_001 }, (_, at) => [`f${String(at).padStart(4, "0")}.md`, `${at}`]),
  );
  const [pushed, before] = await commitsOfFiles([
    { message: "many", files: many },
    { message: "one", files: {} },
  ]);
  const repo = repoWith([pushed!.oid, before!.oid]);
  serveGit(repo.storage, [pushed!, before!], { artifacts: pushed!.oid });
  await repo.pushed({ ref: "refs/heads/main", after: pushed!.oid });
  const [fact] = repo.factsOn(PATH);
  expect(fact).toMatchObject({ commitOid: pushed!.oid, changedPathsCut: true });
  expect(fact!.changedPaths).toEqual(Object.keys(many).slice(0, 1_000));
});

test("the same push seen again, as a new incarnation's pass over the log, adds nothing", async () => {
  const repo = repoWith([TIP, PARENT]);
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  await repo.restarted();
  expect(repo.factsOn(PATH)).toHaveLength(1);
  expect(repo.toldRoot).toEqual([TIP]);
});

test("a push of a commit whose fact the facet landed itself adds nothing", async () => {
  const repo = repoWith([TIP, PARENT]);
  // `announceTip`, as `commitFiles` and `pull`, lands its fact before its push's event arrives
  await repo.facet.announceTip();
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  expect(repo.factsOn(PATH)).toHaveLength(1);
  expect(repo.toldRoot).toEqual([TIP]);
});

test("a push that a later push overtook lands the newest commit: the tip is what publishes", async () => {
  const repo = repoWith([TIP, PARENT]);
  await repo.pushed({ ref: "refs/heads/main", after: PARENT });
  expect(repo.factsOn(PATH)).toMatchObject([{ commitOid: TIP }]);
});

test.for([
  ["a push to another branch", { ref: "refs/heads/probe-branch", after: TIP }],
  ["a delete of main", { ref: "refs/heads/main", after: ZERO }],
  ["a push with no ref", { ref: null, after: TIP }],
] as const)("%s lands nothing", async ([, push]) => {
  const repo = repoWith([TIP, PARENT]);
  await repo.pushed(push);
  expect(repo.factsOn(PATH)).toEqual([]);
  expect(repo.toldRoot).toEqual([]);
});

test("a push that could not be published is one fact on the repo's log, and the next pass publishes it", async () => {
  const repo = repoWith([TIP, PARENT]);
  repo.gitLogFailures = Infinity;
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  // Publishing runs in the background: wait for the exhausted round's fact before restarting.
  await expect
    .poll(() => repo.notPublished())
    .toEqual([
      {
        idempotencyKey: `repo/push-not-published:${PATH}:${TIP}`,
        payload: { commitOid: TIP, error: "Artifacts did not answer" },
      },
    ]);
  expect(repo.factsOn(PATH)).toEqual([]);
  // a second failed round, with other words, adds no second fact and reports the push's error
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  repo.gitLogError = "Artifacts answered 503";
  await repo.restarted();
  await expect
    .poll(() => reported.mock.calls.map(([line]) => line.error?.message))
    .toContain("Artifacts answered 503");
  expect(repo.notPublished()).toHaveLength(1);
  expect(JSON.stringify(reported.mock.calls)).not.toMatch(/idempotency/i);
  expect(repo.factsOn(PATH)).toEqual([]);
  // the git log answers again: the next pass publishes the tip
  repo.gitLogFailures = 0;
  await repo.restarted();
  await expect.poll(() => repo.factsOn(PATH)).toHaveLength(1);
  expect(repo.notPublished()).toHaveLength(1);
});

test("a git log read that fails twice and then answers lands the fact, with no further event", async () => {
  const repo = repoWith([TIP, PARENT]);
  repo.gitLogFailures = 2;
  await repo.pushed({ ref: "refs/heads/main", after: TIP });
  expect(repo).toMatchObject({ logReads: 3 });
  expect(repo.factsOn(PATH)).toHaveLength(1);
});

test("a settled push is not read again: a new incarnation's pass reads no git log", async () => {
  const repo = repoWith([TIP, PARENT]);
  await repo.facet.announceTip();
  // the push of an older commit, settled by the newer tip's fact
  await repo.pushed({ ref: "refs/heads/main", after: PARENT });
  const reads = repo.logReads;
  await repo.restarted();
  expect(repo).toMatchObject({ logReads: reads });
  expect(repo.factsOn(PATH)).toHaveLength(1);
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

test.for([
  { name: "a read of the tip and a read of its oid, made at once, make one whole-tip fetch" },
  {
    name: "a read of the tip's oid joins the tip read whose whole-tip fetch is in flight",
    oidReadAfterFetch: true,
  },
])("$name", async ({ oidReadAfterFetch }) => {
  const [newest] = await commitsOf(["one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newest!], { artifacts: newest!.oid });
  const release = git.hold();
  const tipRead = repo.facet.files();
  if (oidReadAfterFetch) await vi.waitFor(() => expect(git).toMatchObject({ packs: 1 }));
  const oidRead = repo.facet.files({ commitOid: newest!.oid });
  await vi.waitFor(() => expect(git).toMatchObject({ lsRefs: 1 }));
  // outlasts each read's steps from its last answer to a whole-tip fetch of its own
  await settle(25);
  release();
  expect(await Promise.all([tipRead, oidRead])).toEqual([
    { "notes.md": "one" },
    { "notes.md": "one" },
  ]);
  expect(git).toMatchObject({ packs: 1 });
});

test("reads of two commits, made at once, never have two whole-tip fetches in flight", async () => {
  const [newer, older] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newer!, older!], { artifacts: newer!.oid });
  expect(
    await Promise.all([
      repo.facet.files({ commitOid: newer!.oid }),
      repo.facet.files({ commitOid: older!.oid }),
    ]),
  ).toEqual([{ "notes.md": "two" }, { "notes.md": "one" }]);
  expect(git).toMatchObject({ packs: 2, mostPacksInFlight: 1 });
});

test("a whole-tip fetch that fails does not stop the next: the read queued behind answers", async () => {
  const [newer, older] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newer!, older!], { artifacts: newer!.oid });
  git.failPacks = 1;
  expect(
    await Promise.allSettled([
      repo.facet.files({ commitOid: newer!.oid }),
      repo.facet.files({ commitOid: older!.oid }),
    ]),
  ).toMatchObject([
    { status: "rejected", reason: { message: expect.stringContaining("responded 400") } },
    { status: "fulfilled", value: { "notes.md": "one" } },
  ]);
  expect(git).toMatchObject({ packs: 2, mostPacksInFlight: 1 });
});

test("a commit's files are held as their bytes: a read decodes its file, and the kept copy is bytes", async () => {
  const [commit] = await commitsOf(["žluťoučký — one"]);
  const repo = repoWith([]);
  await repo.storage.put("snapshot-4", { tip: "c".repeat(40), files: { "notes.md": "old" } });
  const git = serveGit(repo.storage, [commit!], { artifacts: commit!.oid });
  expect(await repo.facet.readFile("notes.md")).toBe("žluťoučký — one");
  const kept = (await repo.storage.get("snapshot-5")) as { files: Record<string, unknown> };
  expect(kept.files["notes.md"]).toEqual(new TextEncoder().encode("žluťoučký — one"));
  expect(await repo.storage.get("snapshot-4")).toBeUndefined();
  // a commit of a file that is not text, and of one that is: both read back with no fetch
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0, 1, 2);
  const { commitOid } = await repo.facet.commitFiles({
    message: "two files",
    changes: [
      { path: "pixel.png", bytes: png },
      { path: "more.md", content: "more — text" },
    ],
  });
  // by its oid: the served remote's main stays where the test put it
  const at = { commitOid: commitOid! };
  const packs = git.packs;
  expect(await repo.facet.files(at)).toEqual({
    "notes.md": "žluťoučký — one",
    "more.md": "more — text",
    "pixel.png": { base64: btoa(String.fromCharCode(...png)) },
  });
  expect(await repo.facet.modules(at)).toEqual({
    "notes.md": "žluťoučký — one",
    "more.md": "more — text",
  });
  await expect(repo.facet.readFile("pixel.png", at)).rejects.toThrow("is not text");
  const bytes = await repo.facet.readBytes("pixel.png", at);
  expect(new Uint8Array(await new Response(bytes!.data).arrayBuffer())).toEqual(png);
  expect(bytes).toMatchObject({ size: png.byteLength });
  expect(git).toMatchObject({ packs });
  // FOR AN IMPORTER a package of its own comes as its package.json alone (core/lib/src/publication-check/tree.ts
  // `leftOutOfAnImporter`); every other read has each of its files, and so has a read of the folder
  expect(await repo.facet.files({ ...at, forImporter: true })).toEqual(await repo.facet.files(at));
  const ownPackage = JSON.stringify({ iterate: { importable: false } });
  const withPackage = await repo.facet.commitFiles({
    message: "a package of its own",
    changes: [
      { path: "ui/react/package.json", content: ownPackage },
      { path: "ui/react/src/app.tsx", content: "export const App = () => null;" },
      { path: "ui/react/logo.png", bytes: png },
      { path: "ui/live.js", content: "export const live = 1;" },
    ],
  });
  const later = { commitOid: withPackage.commitOid! };
  expect(Object.keys(await repo.facet.files({ ...later, forImporter: true })).sort()).toEqual([
    "notes.md",
    "ui/live.js",
    "ui/react/package.json",
  ]);
  expect(Object.keys(await repo.facet.files({ ...later, forImporter: true, dir: "ui" }))).toEqual(
    expect.arrayContaining(["live.js", "react/package.json"]),
  );
  expect(Object.keys(await repo.facet.files(later))).toContain("ui/react/src/app.tsx");
  expect(Object.keys(await repo.facet.modules({ ...later, dir: "ui/react" })).sort()).toEqual([
    "package.json",
    "src/app.tsx",
  ]);
  expect(await repo.facet.readFile("ui/react/src/app.tsx", later)).toContain("App");
});

test("a new incarnation reads a file at the commit that it keeps with no token and no request", async () => {
  const [commit] = await commitsOf(["one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [commit!], { artifacts: commit!.oid });
  expect(await repo.facet.readFile("notes.md")).toBe("one");
  repo.rested();
  // a mint would be refused here (`repoWith`), and the remote answers nothing
  await repo.storage.delete("git-token:read");
  git.down = true;
  const { lsRefs, packs } = git;
  expect(await repo.facet.readFile("notes.md", { commitOid: commit!.oid })).toBe("one");
  expect(git).toMatchObject({ lsRefs, packs });
});

test("a read of an older commit keeps the tip's copy: a new incarnation reads the tip with no token and no request", async () => {
  const [newer, older] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newer!, older!], { artifacts: newer!.oid });
  expect(await repo.facet.readFile("notes.md")).toBe("two");
  // a page that still runs the older commit asks for its files
  expect(await repo.facet.readFile("notes.md", { commitOid: older!.oid })).toBe("one");
  repo.rested();
  await repo.storage.delete("git-token:read");
  git.down = true;
  const { lsRefs, packs } = git;
  expect(await repo.facet.readFile("notes.md", { commitOid: newer!.oid })).toBe("two");
  expect(git).toMatchObject({ lsRefs, packs });
});

test("a rested facet whose first call reads an older commit keeps the tip's copy", async () => {
  const [newer, older] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newer!, older!], { artifacts: newer!.oid });
  expect(await repo.facet.readFile("notes.md")).toBe("two");
  repo.rested();
  expect(await repo.facet.readFile("notes.md", { commitOid: older!.oid })).toBe("one");
  repo.rested();
  await repo.storage.delete("git-token:read");
  git.down = true;
  const { lsRefs, packs } = git;
  expect(await repo.facet.readFile("notes.md", { commitOid: newer!.oid })).toBe("two");
  expect(git).toMatchObject({ lsRefs, packs });
});

test("a read of a commit that main reaches before the facet knows it is kept when the facet learns that it is the tip", async () => {
  const [newer, older] = await commitsOf(["two", "one"]);
  const repo = repoWith([newer!.oid, older!.oid]);
  const tips = { artifacts: older!.oid };
  const git = serveGit(repo.storage, [newer!, older!], tips);
  expect(await repo.facet.readFile("notes.md")).toBe("one");
  // a push from outside: a reader asks for the new commit before the facet has heard of it
  tips.artifacts = newer!.oid;
  expect(await repo.facet.readFile("notes.md", { commitOid: newer!.oid })).toBe("two");
  await repo.pushed({ ref: "refs/heads/main", after: newer!.oid });
  // the next reader asks the tip first (stdlib app-tree.ts `appSourceOf`), and the facet learns it
  expect(await repo.facet.tip()).toBe(newer!.oid);
  await repo.behindAnswers();
  repo.rested();
  await repo.storage.delete("git-token:read");
  git.down = true;
  const { lsRefs, packs } = git;
  expect(await repo.facet.readFile("notes.md", { commitOid: newer!.oid })).toBe("two");
  expect(git).toMatchObject({ lsRefs, packs });
});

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

test("a commit whose files are more than one answer carries is read as its trees: each file is fetched by its id when it is read", async () => {
  const [newest, first] = await commitsOfFiles([
    { message: "two", files: { "notes.md": "two", "app/a.ts": "a", "app/b.ts": "b", "c.md": "c" } },
    { message: "one", files: { "notes.md": "one" } },
  ]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newest!, first!], {
    artifacts: newest!.oid,
    filesTooLarge: true,
  });
  expect((await repo.facet.listFiles()).paths).toEqual(["app/a.ts", "app/b.ts", "c.md", "notes.md"]);
  // the whole fetch was asked once; from then on a tip is read as its trees at once
  expect(git).toMatchObject({ packs: 1, treeFetches: 1, blobFetches: 0 });
  expect(await repo.facet.readFile("notes.md")).toBe("two");
  expect(await repo.facet.readFile("missing.md")).toBeNull();
  expect(await repo.facet.files({ dir: "app" })).toEqual({ "a.ts": "a", "b.ts": "b" });
  expect(git).toMatchObject({ blobFetches: 2 });
  expect(await repo.facet.readFile("notes.md", { commitOid: first!.oid })).toBe("one");
  expect(git).toMatchObject({ packs: 1, treeFetches: 2, blobFetches: 3 });
  // a commit onto it pushes only what it wrote, and holds those bytes
  const { commitOid } = await repo.facet.commitFiles({
    message: "three",
    changes: [{ path: "c.md", content: "three" }],
  });
  expect(git.pushes).toMatchObject([{ oldOid: newest!.oid, newOid: commitOid }]);
  const at = { commitOid: commitOid! };
  expect(await repo.facet.readFile("c.md", at)).toBe("three");
  expect(git).toMatchObject({ blobFetches: 3 });
  expect(await repo.facet.files(at)).toEqual({
    "app/a.ts": "a",
    "app/b.ts": "b",
    "c.md": "three",
    "notes.md": "two",
  });
  // and the log reads no file
  expect((await gitLog(repo.facet, { limit: 2 })).map((commit) => commit.message)).toEqual([
    "two",
    "one",
  ]);
  expect(git).toMatchObject({ packs: 1 });
});

test("a repo lists its branches, each with its newest commit, and reads the history of any of them", async () => {
  const [proposal, newest, first] = await commitsOf(["a proposal", "two", "one"]);
  const repo = repoWith([]);
  serveGit(repo.storage, [proposal!, newest!, first!], {
    artifacts: newest!.oid,
    branches: { "a-proposal": proposal!.oid },
  });

  expect(await repo.facet.branches()).toEqual([
    { name: "a-proposal", commitOid: proposal!.oid },
    { name: "main", commitOid: newest!.oid },
  ]);
  // from the branch's tip: its own commit, then main's that it stands on
  expect(await gitLog(repo.facet, { from: proposal!.oid, limit: 2 })).toMatchObject([
    { oid: proposal!.oid, message: "a proposal", parents: [newest!.oid] },
    { oid: newest!.oid, message: "two", parents: [first!.oid] },
  ]);
  // with no `from`, main's
  expect(await gitLog(repo.facet, { limit: 1 })).toMatchObject([{ oid: newest!.oid }]);
});

// ── main's tip is kept: `tip()` asks the remote nothing ──

test("a tip is read from the remote once: each call after, and a new incarnation's, is answered with no request", async () => {
  const [newest] = await commitsOf(["one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newest!], { artifacts: newest!.oid });
  expect(await repo.facet.tip()).toBe(newest!.oid);
  expect(await repo.facet.tip()).toBe(newest!.oid);
  expect(await Promise.all([repo.facet.tip(), repo.facet.tip()])).toEqual([
    newest!.oid,
    newest!.oid,
  ]);
  expect(git).toMatchObject({ lsRefs: 1 });
  // a new incarnation answers what the last one stored, and reads the remote behind its answer
  await repo.restarted();
  git.down = true;
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await repo.facet.tip()).toBe(newest!.oid);
  await repo.behindAnswers();
  // the transport says each failed try too
  expect(warned.mock.calls.map(([words]) => words)).toContain(
    "[repo] main's tip was not read again",
  );
  warned.mockRestore();
});

test("a new incarnation answers the stored tip before it has read the log, and reads the log and the remote behind the answer", async () => {
  const [pushed, first] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const tips = { artifacts: first!.oid };
  const git = serveGit(repo.storage, [pushed!, first!], tips);
  expect(await repo.facet.tip()).toBe(first!.oid);
  tips.artifacts = pushed!.oid;
  repo.rested();
  const reads = repo.own.reads;
  expect(await Promise.all([repo.facet.tip(), repo.facet.tip()])).toEqual([
    first!.oid,
    first!.oid,
  ]);
  expect(repo.own.reads).toBe(reads);
  expect(git).toMatchObject({ lsRefs: 1 });
  await repo.behindAnswers();
  expect(repo.own.reads).toBeGreaterThan(reads);
  expect(git).toMatchObject({ lsRefs: 2 });
  expect(await repo.facet.tip()).toBe(pushed!.oid);
});

test("a repo deleted while its facet rested is named once more by its stored tip, and the call after is refused", async () => {
  const [newest] = await commitsOf(["one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [newest!], { artifacts: newest!.oid });
  expect(await repo.facet.tip()).toBe(newest!.oid);
  repo.rested();
  repo.own.events.push(
    committedEvent(repo.own.events.length + 1, "events.iterate.com/repo/deleted", { path: PATH }),
  );
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await repo.facet.tip()).toBe(newest!.oid);
  await repo.behindAnswers();
  warned.mockRestore();
  await expect(repo.facet.tip()).rejects.toThrow(/deleted/);
  expect(git).toMatchObject({ lsRefs: 1 });
});

test("two first calls made at once share one read, and an unborn main is a tip that is known too", async () => {
  const repo = repoWith([]);
  const tips = { artifacts: "" };
  const git = serveGit(repo.storage, [], tips);
  expect(await Promise.all([repo.facet.tip(), repo.facet.tip()])).toEqual([null, null]);
  expect(await repo.facet.tip()).toBeNull();
  expect(git).toMatchObject({ lsRefs: 1 });
});

test("a commit and a pull through the facet move the tip that it answers, with no read of the remote", async () => {
  const [theirs, ours] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  // the served remote's main stays where the test put it, so a tip past it is the facet's own word
  const git = serveGit(repo.storage, [theirs!, ours!], {
    artifacts: ours!.oid,
    origin: theirs!.oid,
  });
  expect(await repo.facet.tip()).toBe(ours!.oid);
  await repo.facet.pull({ remote: "https://origin.example/config.git" }, git.fetch);
  const read = git.lsRefs;
  expect(await repo.facet.tip()).toBe(theirs!.oid);
  const { commitOid } = await repo.facet.commitFiles({
    message: "three",
    changes: [{ path: "more.md", content: "three" }],
  });
  // the commit read main itself, and found it where the served remote keeps it
  expect(git.pushes.at(-1)).toMatchObject({ oldOid: ours!.oid, newOid: commitOid });
  const afterCommit = git.lsRefs;
  expect(afterCommit).toBe(read + 1);
  expect(await repo.facet.tip()).toBe(commitOid);
  expect(git).toMatchObject({ lsRefs: afterCommit });
  // the facts name the tip that the facet answers
  expect(repo.factsOn(PATH).map((fact) => fact?.commitOid)).toEqual([theirs!.oid, commitOid]);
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

test("a push that Cloudflare tells the facet of is read by the next call, and a push of the commit it knows is not", async () => {
  const [pushed, first] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const tips = { artifacts: first!.oid };
  const git = serveGit(repo.storage, [pushed!, first!], tips);
  expect(await repo.facet.tip()).toBe(first!.oid);
  tips.artifacts = pushed!.oid;
  // the facet has not heard of it yet
  expect(await repo.facet.tip()).toBe(first!.oid);
  await repo.pushed({ ref: "refs/heads/proposal", after: pushed!.oid });
  expect(await repo.facet.tip()).toBe(first!.oid);
  expect(git).toMatchObject({ lsRefs: 1 });
  await repo.pushed({ ref: "refs/heads/main", after: pushed!.oid });
  expect(await repo.facet.tip()).toBe(pushed!.oid);
  expect(git).toMatchObject({ lsRefs: 2 });
  // the same push told again, and a delete of main
  await repo.pushed({ ref: "refs/heads/main", after: pushed!.oid });
  expect(await repo.facet.tip()).toBe(pushed!.oid);
  expect(git).toMatchObject({ lsRefs: 2 });
  tips.artifacts = "";
  await repo.pushed({ ref: "refs/heads/main", after: ZERO });
  expect(await repo.facet.tip()).toBeNull();
  expect(git).toMatchObject({ lsRefs: 3 });
});

test("a push that nothing told the facet of is named by the call after the first one made two seconds later", async () => {
  const [pushed, first] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const tips = { artifacts: first!.oid };
  const git = serveGit(repo.storage, [pushed!, first!], tips);
  expect(await repo.facet.tip()).toBe(first!.oid);
  tips.artifacts = pushed!.oid;
  const read = Date.now();
  const now = vi.spyOn(Date, "now");
  try {
    now.mockReturnValue(read + 1_000);
    expect(await repo.facet.tip()).toBe(first!.oid);
    await repo.behindAnswers();
    expect(git).toMatchObject({ lsRefs: 1 });
    now.mockReturnValue(read + 3_000);
    // answered at once with what it knows, and read behind the answer
    expect(await Promise.all([repo.facet.tip(), repo.facet.tip()])).toEqual([
      first!.oid,
      first!.oid,
    ]);
    await repo.behindAnswers();
    expect(git).toMatchObject({ lsRefs: 2 });
    expect(await repo.facet.tip()).toBe(pushed!.oid);
    expect(git).toMatchObject({ lsRefs: 2 });
    // a read of the branches or of the log is a read of main too
    tips.artifacts = first!.oid;
    await repo.facet.branches();
    expect(await repo.facet.tip()).toBe(first!.oid);
    tips.artifacts = pushed!.oid;
    await gitLog(repo.facet, { limit: 1 });
    expect(await repo.facet.tip()).toBe(pushed!.oid);
    expect(git).toMatchObject({ lsRefs: 4 });
  } finally {
    now.mockRestore();
  }
});

test("a read of the remote that began before a push never replaces what the push told", async () => {
  const [pushed, first] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const tips = { artifacts: first!.oid };
  const git = serveGit(repo.storage, [pushed!, first!], tips);
  // the first read has its answer, the old tip, and is held on its way back
  const release = git.holdRefs();
  const early = repo.facet.tip();
  await vi.waitFor(() => expect(git).toMatchObject({ lsRefs: 1 }));
  tips.artifacts = pushed!.oid;
  await repo.pushed({ ref: "refs/heads/main", after: pushed!.oid });
  const late = repo.facet.tip();
  release();
  expect(await early).toBe(first!.oid);
  expect(await late).toBe(pushed!.oid);
  expect(await repo.facet.tip()).toBe(pushed!.oid);
  expect(git).toMatchObject({ lsRefs: 2 });
});

test("a pull's merge reads its two tips' trees, and no file of either", async () => {
  const [theirs, ours] = await commitsOf(["two", "one"]);
  const repo = repoWith([]);
  const git = serveGit(repo.storage, [theirs!, ours!], {
    artifacts: ours!.oid,
    origin: theirs!.oid,
  });
  expect(await repo.facet.pull({ remote: "https://origin.example/config.git" }, git.fetch)).toEqual(
    { status: "updated", commitOid: theirs!.oid, previousOid: ours!.oid },
  );
  expect(git).toMatchObject({ packs: 0, treeFetches: 2 });
});

test("a remote that offers no filter is sent none: a pull from it reads its tip whole", async () => {
  for (const originRefusesFilter of [true, undefined] as const) {
    const [theirs, ours] = await commitsOf(["two", "one"]);
    const repo = repoWith([]);
    const git = serveGit(repo.storage, [theirs!, ours!], {
      artifacts: ours!.oid,
      origin: theirs!.oid,
      originRefusesFilter,
    });
    expect(
      await repo.facet.pull({ remote: "https://origin.example/config.git" }, git.fetch),
    ).toMatchObject({ status: "updated", commitOid: theirs!.oid });
    // the origin's advertisement is read once; Artifacts' is known
    expect(git).toMatchObject({ advertisements: 1, treeFetches: originRefusesFilter ? 1 : 2 });
  }
});

test("a pull that names a ref brings that branch of the remote, or that one commit, into main", async () => {
  const [proposal, theirs, ours] = await commitsOf(["a proposal", "two", "one"]);
  const remote = "https://origin.example/config.git";
  const served = () =>
    serveGit(repo.storage, [proposal!, theirs!, ours!], {
      artifacts: ours!.oid,
      origin: theirs!.oid,
      branches: { "ada/try-it": proposal!.oid },
    });
  let repo = repoWith([]);
  let git = served();
  // the branch's tip, not main's
  expect(await repo.facet.pull({ remote, ref: "refs/heads/ada/try-it" }, git.fetch)).toEqual({
    status: "updated",
    commitOid: proposal!.oid,
    previousOid: ours!.oid,
  });
  // a commit is asked for by its id: the remote is not asked what its refs are
  repo = repoWith([]);
  git = served();
  expect(await repo.facet.pull({ remote, ref: proposal!.oid }, git.fetch)).toEqual({
    status: "updated",
    commitOid: proposal!.oid,
    previousOid: ours!.oid,
  });
  await expect(repo.facet.pull({ remote, ref: "refs/heads/none" }, git.fetch)).rejects.toThrow(
    "has no refs/heads/none to pull",
  );
  // a ref is a branch's whole ref or a whole id: a short id and a bare name are refused
  await expect(repo.facet.pull({ remote, ref: "next" }, git.fetch)).rejects.toThrow();
  await expect(
    repo.facet.pull({ remote, ref: proposal!.oid.slice(0, 12) }, git.fetch),
  ).rejects.toThrow();
  await expect(repo.facet.push({ remote, ref: proposal!.oid } as never, git.fetch)).rejects.toThrow(
    "a push sends main, and takes no ref",
  );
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

test("a birth's pull sets a leftover aside without reading the origin's history, however long it is", async () => {
  const [theirs] = await commitsOf(["one"]);
  const [stale] = await commitsOf(["an earlier mind's"]);
  const remote = "https://origin.example/config.git";
  const tips = { artifacts: stale!.oid, origin: theirs!.oid, originHistoryTooLong: true as const };
  let repo = repoWith([]);
  let git = serveGit(repo.storage, [theirs!, stale!], tips);
  // a pull that must know whether it is a fast-forward reads the pack, and cannot
  await expect(repo.facet.pull({ remote }, git.fetch)).rejects.toThrow("pack objects exceed");
  expect(await repo.facet.pull({ remote, overLeftover: true }, git.fetch)).toEqual({
    status: "updated",
    commitOid: theirs!.oid,
    previousOid: stale!.oid,
    keptAs: `leftover-${stale!.oid.slice(0, 12)}`,
  });
  expect(git.pushes.map(({ ref }) => ref)).toEqual([
    `refs/heads/leftover-${stale!.oid.slice(0, 12)}`,
    "refs/heads/main",
  ]);
  expect(repo.toldRoot).toEqual([theirs!.oid]);

  // a main that this mind wrote is no leftover: its pull reads the pack, as any other
  repo = repoWith([stale!.oid]);
  git = serveGit(repo.storage, [theirs!, stale!], tips);
  await repo.facet.announceTip();
  await expect(repo.facet.pull({ remote, overLeftover: true }, git.fetch)).rejects.toThrow(
    "pack objects exceed",
  );
  expect(git.pushes).toEqual([]);
});

test("a birth's pull takes a history that no one answer carries: onto an unborn main, and over a leftover", { timeout: 60_000 }, async () => {
  const [theirs] = await commitsOf(["one"]);
  const [stale] = await commitsOf(["an earlier mind's"]);
  const remote = "https://origin.example/config.git";
  const large = { origin: theirs!.oid, originHistoryOverOneAnswer: true as const };
  let repo = repoWith([]);
  let git = serveGit(repo.storage, [theirs!], { ...large, artifacts: "" });
  expect(await repo.facet.pull({ remote, overLeftover: true }, git.fetch)).toEqual({
    status: "updated",
    commitOid: theirs!.oid,
    previousOid: null,
  });
  expect(git.packSent.length).toBeGreaterThan(16 * 1024 * 1024);
  // the push carries the origin's pack, byte for byte
  expect(git.packsPushed).toHaveLength(1);
  expect(Buffer.compare(git.packsPushed[0]!, git.packSent)).toBe(0);
  expect(repo.toldRoot).toEqual([theirs!.oid]);
  expect(repo.factsOn(PATH)).toMatchObject([
    { commitOid: theirs!.oid, message: "one", changedPaths: ["notes.md"] },
  ]);

  repo = repoWith([]);
  git = serveGit(repo.storage, [theirs!, stale!], { ...large, artifacts: stale!.oid });
  expect(await repo.facet.pull({ remote, overLeftover: true }, git.fetch)).toMatchObject({
    status: "updated",
    keptAs: `leftover-${stale!.oid.slice(0, 12)}`,
  });
  expect(Buffer.compare(git.packsPushed[1]!, git.packSent)).toBe(0);

  // a main that this mind wrote: its pull reads the pack, which one answer must carry
  repo = repoWith([stale!.oid]);
  git = serveGit(repo.storage, [theirs!, stale!], { ...large, artifacts: stale!.oid });
  await repo.facet.announceTip();
  await expect(repo.facet.pull({ remote, overLeftover: true }, git.fetch)).rejects.toThrow(
    "answered more than 16777216 bytes",
  );
  expect(git.pushes).toEqual([]);
});

test("a birth's pull leaves a branch that an earlier try made, and lands the fact of a leftover that is the template's commit", async () => {
  const [theirs] = await commitsOf(["one"]);
  const [stale] = await commitsOf(["an earlier mind's"]);
  const remote = "https://origin.example/config.git";
  let repo = repoWith([]);
  let git = serveGit(repo.storage, [theirs!, stale!], {
    artifacts: stale!.oid,
    origin: theirs!.oid,
    branches: { [`leftover-${stale!.oid.slice(0, 12)}`]: stale!.oid },
  });
  expect(await repo.facet.pull({ remote, overLeftover: true }, git.fetch)).toMatchObject({
    status: "updated",
    keptAs: `leftover-${stale!.oid.slice(0, 12)}`,
  });
  expect(git.pushes.map(({ ref }) => ref)).toEqual(["refs/heads/main"]);

  // the earlier mind was born of the same template: nothing to move, and the root has no word of
  // the commit yet, without which the birth waits for good
  repo = repoWith([theirs!.oid]);
  git = serveGit(repo.storage, [theirs!], { artifacts: theirs!.oid, origin: theirs!.oid });
  expect(await repo.facet.pull({ remote }, git.fetch)).toMatchObject({ status: "up-to-date" });
  expect(repo.toldRoot).toEqual([]);
  expect(await repo.facet.pull({ remote, overLeftover: true }, git.fetch)).toEqual({
    status: "up-to-date",
    commitOid: theirs!.oid,
    previousOid: theirs!.oid,
  });
  expect(git.pushes).toEqual([]);
  expect(repo.toldRoot).toEqual([theirs!.oid]);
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
