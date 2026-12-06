// `pull` and `push` forward the pack one side's upload-pack answers, unchanged, to the other side's
// receive-pack, so commits keep their oids. The remote is reached through the caller's egress, so a
// secret placeholder in its userinfo is substituted there and never enters this facet.
import { z } from "zod";
import { StreamProcessorDurableObject, type ItxEntrypointService } from "iterate/sdk";
import type {
  CfArtifactRepoApi,
  CfArtifactsApi,
  RepoFileChange,
  RepoLogEntry,
  RepoSyncResult,
} from "iterate/api";
import { codedError, errorCode } from "iterate/lib";
import { SECRET_PLACEHOLDER } from "iterate/secret-placeholder";
import type { EventInput, ProcessEventArgs, ReduceArgs } from "iterate/stream/processor";
import {
  DurableObjectNameCodec,
  refuseActPastLimit,
  runningCause,
  type Cause,
  type ItxEntrypointScope,
  verifyOnBehalfOf,
} from "core-itx";
import { env } from "cloudflare:workers";
import { mindWorkerConfigOf } from "../config.ts";
import { assertCreated, EntityLifecycleProcessor } from "../mind/entity-lifecycle.ts";
import { isSiblingRepo, leftOutOfAnImporter } from "iterate/publication-check";
import {
  ZERO_OID,
  buildPack,
  basicAuthorization,
  commitReaches,
  createGitWireTransport,
  encodeCommit,
  hashObject,
  manifestOf,
  gitRemoteOf,
  MAX_INFLATED_BYTES,
  PackTooLargeError,
  readBlobs,
  readLog,
  parseCommit,
  parsePack,
  parseTree,
  redactRemote,
  treeObjectsOf,
  type GitObjectType,
  type RawGitObject,
  type RepoManifest,
} from "./git-wire.ts";
import {
  CommitCompleted,
  OriginSet,
  RepoContract,
  RepoPushed,
  type RepoState,
  PLATFORM_AUTHOR,
} from "./contract.ts";
import { blobOf, filePath, modeOf } from "./remote-commit.ts";

const REF = "refs/heads/main";
/** What a pull may name of its remote: a branch as its ref, or one commit by its whole id. */
const PulledRef = z.string().regex(/^(refs\/heads\/\S+|[a-f0-9]{40})$/);
/** The commit whose `repo/commit-completed` landed last (`#commitFact`). */
const LANDED_KEY = "commit-fact-landed";
/** The offset of the push to main whose fact is settled: landed for it, or for a newer tip
 *  (`#landPushedTip`). A push is its offset, so a push again of the same commit is owed again. */
const SETTLED_PUSH_KEY = "push-settled";
/** Main's tip as the facet last read or wrote it (`#noteTip`): `{ oid }`, null for an unborn main. */
const MAIN_TIP_KEY = "main-tip";
/** `tip()` answers the tip it knows at once. One that was read longer ago than this is also read
 *  again behind the answer, which is what covers a push that the facet never hears of. */
const TIP_READ_AGAIN_AFTER_MS = 2_000;
const TOKEN_TTL_SECONDS = 300;
// a fact's list of changed paths, at most: a birth's pull changes every file
const LISTED_CHANGES = 1_000;
/** An operation must not outlive its token. */
const TOKEN_REUSE_MARGIN_MS = 60_000;

type Transport = ReturnType<typeof createGitWireTransport>;
type StoredToken = { token: string; until: number };
type TipSnapshot = { manifest: RepoManifest; objects: Map<string, RawGitObject> };
// A file is its text when it is text, else its bytes.
type FileContent = string | Uint8Array;
// A commit's files are held as their blobs' bytes, the very arrays the pack gave, and a read
// decodes the file it answers. Decoded, a whole tip was held a second time, at two bytes a
// character for any file with one character outside Latin-1: 26 MiB for a tip of 11 MiB.
// `modes` names each file that is not plain (executable, a symlink): a path it leaves out is 100644.
// `oids` names every file by its blob, and `files` holds the bytes that the read brought: every
// file's, or for a commit too large for one fetch only those that a commit wrote (`#tipSnapshot`).
// A read fetches a file whose bytes are not held.
type Snapshot = {
  tip: string | null;
  oids: Record<string, string>;
  files: Record<string, Uint8Array>;
  modes: Record<string, string>;
};
// "snapshot" held every file decoded as text, a binary one mangled; "snapshot-2" held text as text;
// "snapshot-3" held no modes; "snapshot-4" no oids.
const KEPT_SNAPSHOT = "snapshot-5";
const OLDER_KEPT_SNAPSHOTS = ["snapshot", "snapshot-2", "snapshot-3", "snapshot-4"];
const strictTextDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

// Git's own test first (a NUL byte), then whether the bytes are UTF-8 at all.
function contentOf(payload: Uint8Array): FileContent {
  if (payload.includes(0)) return payload;
  try {
    return strictTextDecoder.decode(payload);
  } catch {
    return payload;
  }
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
// a submodule pointer has no text
const SUBMODULE_MODE = "160000";
const PLAIN_MODE = "100644";
type Egress = (request: Request) => Promise<Response>;
// Owed from the moment its push is sent until both appends have landed, under the key of that one
// update of main: main can return to a commit published before, and each update is published again.
type OwedFact = CommitCompleted & { key?: string };

export const repoVerbs = [
  "tip",
  "announceTip",
  "readFile",
  "readBytes",
  "modules",
  "files",
  "listFiles",
  "commitFiles",
  "writeFile",
  "log",
  "branches",
  "origin",
  "setOrigin",
  "pull",
  "push",
] as const;

/** How the processor lands a push's fact: the facet's `#landPushedTip`, and the waits between tries. */
/** A push to main: its commit, and its offset on the repo's log, which makes each push its own. */
type Push = { oid: string; at: number };
type PushLanding = {
  /** A `repo/pushed` of main arrived: main is at `after`, or at no commit (null). */
  moved: (after: string | null) => void;
  land: (pushed: Push) => Promise<void>;
  notPublished: (pushed: string, error: unknown) => Promise<void>;
  retryWaitsMs: () => readonly number[];
};

class RepoProcessor extends EntityLifecycleProcessor<RepoState> {
  readonly #push: PushLanding;
  constructor(
    push: PushLanding,
    ...lifecycle: ConstructorParameters<typeof EntityLifecycleProcessor<RepoState>>
  ) {
    super(...lifecycle);
    this.#push = push;
  }

  override reduce(args: ReduceArgs<RepoState>): RepoState | undefined {
    if (args.event.type === "events.iterate.com/repo/pushed") {
      const pushed = RepoPushed.safeParse(args.event.payload);
      if (!pushed.success) return undefined;
      const { ref, after } = pushed.data;
      // a push to another branch, or a delete of main, publishes nothing
      if (ref !== REF || !after || after === ZERO_OID) return undefined;
      return { ...args.state, mainPushedTo: after, mainPushedAt: args.event.offset };
    }
    if (args.event.type === "events.iterate.com/repo/commit-completed") {
      const commit = CommitCompleted.safeParse(args.event.payload);
      if (!commit.success) return undefined;
      const { path: _, ...tip } = commit.data;
      return { ...args.state, tip: { ...tip, offset: args.event.offset } };
    }
    // Archiving is the repo's whole delete: a request to delete does nothing, so nothing is torn
    // down. A log from before holds its `repo/deleted`, which stays a death.
    if (args.event.type === "events.iterate.com/repo/delete-requested") return undefined;
    if (args.event.type === "events.iterate.com/repo/archived")
      return args.state.creation?.status !== "created" || args.state.deletion || args.state.archived
        ? undefined
        : { ...args.state, archived: { offset: args.event.offset } };
    if (args.event.type === "events.iterate.com/repo/restored")
      return args.state.archived
        ? { ...args.state, archived: null, restoredAt: args.event.offset }
        : undefined;
    if (args.event.type !== "events.iterate.com/repo/origin-set") return super.reduce(args);
    const { origin } = OriginSet.parse(args.event.payload);
    // a fact appended around `setOrigin` is held to its rules
    if (origin && originRefusal(origin)) return undefined;
    return { ...args.state, origin };
  }

  // per incarnation: the push last seen at the head, and the one whose fact is settled
  #pushedTo: Push | null = null;
  #settledPush: number | null = null;
  #landingPush = false;

  // In the background, so a failure holds no later event. Each push is tried three times; after the
  // third failure the repo's log says so (`repo/push-not-published`, once for each commit), the
  // engine reports the error, the push stays owed in state, and the next pass at the head tries it
  // again. The fact's own pass may start one more round; that round's fact has the same key, so
  // it adds no event and no further pass.
  override processEvent(args: ProcessEventArgs<RepoState>): undefined {
    super.processEvent(args);
    const { event, state, delivery, runInBackground } = args;
    if (event?.type === "events.iterate.com/repo/pushed") {
      const pushed = RepoPushed.safeParse(event.payload);
      if (pushed.success && pushed.data.ref === REF)
        this.#push.moved(
          pushed.data.after && pushed.data.after !== ZERO_OID ? pushed.data.after : null,
        );
    }
    // an archived repo lands no push: the push stays owed, and lands when the repo is restored
    if (
      !delivery.caughtUp ||
      state.creation?.status !== "created" ||
      state.deletion ||
      state.archived
    )
      return;
    this.#pushedTo =
      state.mainPushedTo && state.mainPushedAt !== null
        ? { oid: state.mainPushedTo, at: state.mainPushedAt }
        : null;
    if (this.#landingPush || !this.#pushedTo || this.#pushedTo.at === this.#settledPush) return;
    this.#landingPush = true;
    runInBackground(async () => {
      try {
        for (
          let owed = this.#pushedTo;
          owed && owed.at !== this.#settledPush;
          owed = this.#pushedTo
        ) {
          await this.#landWithRetries(owed);
          this.#settledPush = owed.at;
        }
      } finally {
        this.#landingPush = false;
      }
    });
  }

  async #landWithRetries(pushed: Push): Promise<void> {
    let failure: unknown;
    for (const wait of [0, ...this.#push.retryWaitsMs()]) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        return await this.#push.land(pushed);
      } catch (error) {
        failure = error;
      }
    }
    // a failed append of this fact goes to the engine in place of the push's error
    await this.#push.notPublished(pushed.oid, failure);
    throw failure;
  }
}

// An origin lives on the log, so its credential is never a token. The reason never quotes the origin.
function originRefusal(origin: string): string | null {
  let userinfo: { user: string; password: string } | null;
  try {
    ({ userinfo } = gitRemoteOf(origin));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (
    userinfo &&
    !(/^[a-z][a-z0-9-]{0,31}$/.test(userinfo.user) && isSecretPlaceholder(userinfo.password))
  )
    return `an origin's credential is a plain user name and a secret placeholder (x-access-token:getSecret("/secrets/…")), never a token`;
  return null;
}

// THE STORE IS NAMED AT THE FIXED POINT, `itx.builtins.cfArtifacts`: the facet fetches the remote
// that the store names, with the Worker's own fetch, and sends the repo's token there. A rule of
// the repo's context that gives `itx.cfArtifacts` another meaning must not choose that address.
type RepoScope = ItxEntrypointScope & {
  builtins: {
    cfArtifacts: Omit<CfArtifactsApi, "get"> & { get(path: string): CfArtifactRepoApi };
  };
};

export class RepoFacet extends StreamProcessorDurableObject<
  RepoState,
  { ITX?: ItxEntrypointService },
  RepoScope
> {
  /** The waits between the three tries of a push's fact. */
  protected readonly pushRetryWaitsMs: readonly number[] = [2_000, 10_000];

  processor = new RepoProcessor(
    {
      moved: (after) => this.#mainMoved(after),
      land: (pushed) => this.#landPushedTip(pushed),
      notPublished: (pushed, error) => this.#pushNotPublished(pushed, error),
      retryWaitsMs: () => this.pushRetryWaitsMs,
    },
    RepoContract,
    () => this.getItx(),
    () => this.#path,
    {
      // No teardown: a repo is archived, never deleted (the contract's `repo/archived`).
      provision: async (path) => {
        using itx = this.getItx();
        return await itx.builtins.cfArtifacts.create(path);
      },
    },
  );

  get #path(): string {
    return DurableObjectNameCodec.parse(this.ctx.props.iterateContextName).path;
  }

  // The git credentials live in storage too: a context is evicted soon after it goes idle. Writes
  // are `allowUnconfirmed`: a credential lost with one is only asked for again.

  #remoteRead?: string;
  async #remote(): Promise<string> {
    this.#remoteRead ||= await this.ctx.storage.get<string>("git-remote");
    if (this.#remoteRead) return this.#remoteRead;
    const path = this.#path;
    using itx = this.getItx();
    const remote = await itx.builtins.cfArtifacts.get(path).remote();
    await this.ctx.storage.put("git-remote", remote, { allowUnconfirmed: true });
    return (this.#remoteRead = remote);
  }

  // A token's life counts from before the mint was asked, so it never outlives the real one.
  #tokens: Partial<Record<"read" | "write", StoredToken>> = {};
  async #transport(scope: "read" | "write"): Promise<Transport> {
    const key = `git-token:${scope}`;
    const known = (this.#tokens[scope] ||= await this.ctx.storage.get<StoredToken>(key));
    if (known && Date.now() < known.until - TOKEN_REUSE_MARGIN_MS)
      return createGitWireTransport({
        remote: await this.#remote(),
        authorization: basicAuthorization(`x:${known.token}`),
      });
    const path = this.#path;
    const asked = Date.now();
    using itx = this.getItx();
    const [remote, minted] = await Promise.all([
      this.#remote(),
      itx.builtins.cfArtifacts.get(path).createToken(scope, TOKEN_TTL_SECONDS),
    ]);
    const token = { token: minted.plaintext, until: asked + TOKEN_TTL_SECONDS * 1000 };
    this.#tokens[scope] = token;
    await this.ctx.storage.put(key, token, { allowUnconfirmed: true });
    return createGitWireTransport({
      remote,
      authorization: basicAuthorization(`x:${minted.plaintext}`),
    });
  }

  // MAIN'S TIP IS KEPT, in memory and in storage, so `tip()` asks the remote nothing. The facet
  // notes it wherever it reads main's ref of the Artifacts remote or moves it (a commit, a pull,
  // the log that `announceTip` and a push's landing read), and forgets it when Cloudflare says
  // that a push moved main elsewhere. A PUSH THAT THE FACET NEVER HEARS OF (a push to the
  // Artifacts remote itself, of a repo with no event subscription or whose event is late or lost;
  // every push in a home lab that names no `announceTip`) is covered by `tip()` itself: a tip read
  // more than `TIP_READ_AGAIN_AFTER_MS` ago is read again behind the answer, so the call after
  // names the new commit.
  //
  // `undefined`: storage is not read yet. `null`: not known. `at` is 0 for a tip that an earlier
  // incarnation stored.
  #mainTip: { oid: string | null; at: number } | null | undefined;
  // Each read of the ref takes a number when it starts, and each write when it is noted. What is
  // noted is never replaced by an older read's answer, which may be from before a push.
  #tipClock = 0;
  #tipNotedAt = 0;
  #tipRead?: Promise<string | null>;

  async #tipOf(transport: Transport): Promise<string | null> {
    const started = (this.#tipClock += 1);
    const oid = (await transport.tipOf(REF)) || null;
    this.#noteTip(oid, started);
    return oid;
  }

  #noteTip(oid: string | null, started: number = (this.#tipClock += 1)): void {
    if (started < this.#tipNotedAt) return;
    this.#tipNotedAt = started;
    const changed = this.#mainTip?.oid !== oid;
    this.#mainTip = { oid, at: Date.now() };
    // a read of this commit came before the facet knew it as main's
    const memo = this.#snapshotMemo;
    if (changed && oid && memo?.tip === oid && this.#keptTip !== oid) void this.#keep(memo);
    // an earlier incarnation's tip is in storage until this one stores its own, hence `undefined`
    // and `null` both write
    if (changed) this.#storeTip(this.ctx.storage.put(MAIN_TIP_KEY, { oid }));
  }

  #forgetTip(): void {
    this.#tipNotedAt = this.#tipClock += 1;
    this.#mainTip = null;
    // a read in flight may answer from before the move: the next `tip()` starts its own
    this.#tipRead = undefined;
    this.#storeTip(this.ctx.storage.delete(MAIN_TIP_KEY));
  }

  // not awaited: a Durable Object's writes land in the order they were made
  #storeTip(write: Promise<unknown>): void {
    write.catch((error: unknown) =>
      console.warn("[repo] main's tip was not stored", { path: this.#path, error }),
    );
  }

  // A push of the commit that the facet knows main at tells it nothing new: its own commit's, or
  // one that `announceTip` read already.
  #mainMoved(after: string | null): void {
    if (this.#mainTip?.oid !== after) this.#forgetTip();
  }

  #readTip(): Promise<string | null> {
    if (this.#tipRead) return this.#tipRead;
    const read: Promise<string | null> = this.#transport("read")
      .then((transport) => this.#tipOf(transport))
      .finally(() => {
        if (this.#tipRead === read) this.#tipRead = undefined;
      });
    return (this.#tipRead = read);
  }

  // One whole-tip fetch at a time: each holds every file of a commit several times over for a
  // moment (the pack, its objects, then the files), and the isolate has one memory limit for all
  // of them. The next fetch chains on this one, whether it fails or not.
  #tipFetches = Promise.resolve();
  // Once a tip was too large for one fetch, the next tip is read as its trees at once.
  #tipTooLarge = false;

  // The commit, its trees and, when they fit in one fetch, its files (`whole`). A commit whose
  // files do not is read as its trees: each read then fetches the files that it answers.
  async #tipSnapshot(
    transport: Transport,
    tip: string,
  ): Promise<TipSnapshot & { whole: boolean }> {
    if (!this.#tipTooLarge) {
      const fetched = this.#tipFetches.then(() =>
        transport.fetchObjects({ wants: [tip], deepen: 1 }),
      );
      // only that it ended: a tail that kept the answer would hold the commit's objects until the
      // next fetch
      this.#tipFetches = fetched.then(
        () => undefined,
        () => undefined,
      );
      try {
        return { ...this.#treesOf(tip, await fetched), whole: true };
      } catch (error) {
        if (!(error instanceof PackTooLargeError)) throw error;
        console.warn("[repo] the tip is read as its trees: its files pass one fetch", {
          path: this.#path,
          tip,
          error: error.message,
        });
        this.#tipTooLarge = true;
      }
    }
    return { ...(await this.#tipTrees(transport, tip)), whole: false };
  }

  /** The commit and its trees, with no file's bytes: what a diff of two commits reads. */
  async #tipTrees(transport: Transport, tip: string): Promise<TipSnapshot> {
    return this.#treesOf(
      tip,
      await transport.fetchObjects({ wants: [tip], deepen: 1, filter: "blob:none" }),
    );
  }

  // git drops wants for missing oids silently, so receipt is verified here: an omitted commit or tree
  // is an outage, not an empty tree.
  #treesOf(tip: string, fetched: RawGitObject[]): TipSnapshot {
    const objects = new Map<string, RawGitObject>(fetched.map((o) => [o.oid, o]));
    const commit = objects.get(tip);
    if (commit?.type !== "commit")
      throw new Error(`repo: the pack omitted the tip commit ${tip} of ${REF}`);
    const tree = objects.get(parseCommit(commit.payload).tree);
    if (tree?.type !== "tree")
      throw new Error(`repo: the pack omitted the tree of the tip commit ${tip}`);
    return { manifest: manifestOf(parseTree(tree.payload), objects), objects };
  }

  // A commit's files never change, so the memo answers a read at its commit without asking the remote.
  #snapshotMemo: Snapshot | null = null;
  // One read in flight per commitOid and one for the tip (""), dropped when it settles. A tip read
  // that fetches is also under its commit's oid once it knows it.
  #snapshotReads = new Map<string, Promise<Snapshot>>();
  async #fresh(commitOid?: string): Promise<Snapshot> {
    if (commitOid && this.#snapshotMemo?.tip === commitOid) return this.#snapshotMemo;
    const key = commitOid || "";
    let read = this.#snapshotReads.get(key);
    if (!read) {
      read = this.#fetchSnapshot(commitOid).finally(() => this.#snapshotReads.delete(key));
      this.#snapshotReads.set(key, read);
    }
    return read;
  }
  async #loadStoredTip(): Promise<void> {
    if (this.#mainTip !== undefined) return;
    const stored = await this.ctx.storage.get<{ oid: string | null }>(MAIN_TIP_KEY);
    // noted or forgotten meanwhile: that is newer than what storage held
    if (this.#mainTip === undefined) this.#mainTip = stored ? { oid: stored.oid, at: 0 } : null;
  }

  #keptAnswer(kept: Snapshot): Snapshot {
    this.#keptTip = kept.tip;
    // a kept copy that holds fewer files than it names is of a tip too large for one fetch
    if (Object.keys(kept.files).length < Object.keys(kept.oids).length) this.#tipTooLarge = true;
    return (this.#snapshotMemo = kept);
  }
  async #fetchSnapshot(commitOid?: string): Promise<Snapshot> {
    // before the transport: a facet that rested mints a token for it, 300 ms that the kept copy
    // of this commit does not need
    const kept = commitOid ? await this.ctx.storage.get<Snapshot>(KEPT_SNAPSHOT) : undefined;
    if (commitOid && kept?.tip === commitOid) return this.#keptAnswer(kept);
    const transport = await this.#transport("read");
    const tip = commitOid || (await this.#tipOf(transport));
    if (this.#snapshotMemo && this.#snapshotMemo.tip === tip) return this.#snapshotMemo;
    // A read of the tip and a read of its commit by oid share one fetch, whichever came first. A
    // tip read that joins does not fetch, so it never waits in the queue in front of the read it
    // joined.
    if (commitOid || !tip) return this.#readSnapshot(transport, tip, commitOid ? null : undefined);
    const sameCommit = this.#snapshotReads.get(tip);
    if (sameCommit) return sameCommit;
    const read = this.#readSnapshot(transport, tip);
    this.#snapshotReads.set(tip, read);
    const drop = () => {
      if (this.#snapshotReads.get(tip) === read) this.#snapshotReads.delete(tip);
    };
    read.then(drop, drop);
    return read;
  }
  // `known`: null when the caller read the kept copy already and it was another commit's
  async #readSnapshot(transport: Transport, tip: string | null, known?: null): Promise<Snapshot> {
    const kept = tip && known !== null ? await this.ctx.storage.get<Snapshot>(KEPT_SNAPSHOT) : undefined;
    if (kept?.tip === tip) return this.#keptAnswer(kept);
    const oids: Snapshot["oids"] = {};
    const files: Snapshot["files"] = {};
    const modes: Snapshot["modes"] = {};
    if (tip) {
      // the whole-tip fetch in flight may bring this very commit
      await this.#tipFetches;
      if (this.#snapshotMemo?.tip === tip) return this.#snapshotMemo;
      const { manifest, objects, whole } = await this.#tipSnapshot(transport, tip);
      for (const [file, entry] of manifest) {
        if (entry.mode === SUBMODULE_MODE) continue;
        oids[file] = entry.oid;
        if (entry.mode !== PLAIN_MODE) modes[file] = entry.mode;
        if (!whole) continue;
        const blob = objects.get(entry.oid);
        if (blob?.type !== "blob")
          throw new Error(`repo: the pack omitted the blob of ${file} (${entry.oid})`);
        files[file] = blob.payload;
      }
    }
    return this.#remember({ tip, oids, files, modes });
  }

  /** The bytes of each of `paths`, files of `snapshot`: those it holds, and the others fetched by
   *  their blobs, up to what one answer carries. */
  async #bytesOf(snapshot: Snapshot, paths: string[]): Promise<Record<string, Uint8Array>> {
    const out: Record<string, Uint8Array> = {};
    const unheld: string[] = [];
    for (const path of paths)
      if (Object.hasOwn(snapshot.files, path)) out[path] = snapshot.files[path]!;
      else unheld.push(path);
    if (unheld.length === 0) return out;
    const blobs = await readBlobs(
      await this.#transport("read"),
      unheld.map((path) => snapshot.oids[path]!),
      MAX_INFLATED_BYTES,
    ).catch((error: unknown) => {
      if (!(error instanceof PackTooLargeError)) throw error;
      throw new PackTooLargeError(
        unheld.length === 1
          ? `repo ${this.#path}: ${unheld[0]} alone is more than one read answers (${error.message})`
          : `repo ${this.#path}: ${unheld.length} files are more than one read answers (${error.message}): read a folder (\`dir\`) or a file at a time`,
      );
    });
    for (const path of unheld) out[path] = blobs.get(snapshot.oids[path]!)!;
    return out;
  }

  // The stored copy lets the next incarnation answer a read with one ls-refs instead of a fetch of
  // the whole tip (1.6–2.7 s measured). IT IS MAIN'S TIP'S: a read of another commit (a page that
  // still runs an older one) is answered and not stored, so it never throws the tip's copy away.
  async #remember(snapshot: Snapshot): Promise<Snapshot> {
    this.#snapshotMemo = snapshot;
    await this.#loadStoredTip();
    const tip = this.#mainTip?.oid;
    if (tip && snapshot.tip !== tip) {
      console.info({ event: "repo.kept-copy-left", path: this.#path, commit: snapshot.tip, tip, kept: this.#keptTip ?? null });
      return snapshot;
    }
    await this.#keep(snapshot);
    return snapshot;
  }

  // the commit whose copy this incarnation stored or read from storage, when it knows one
  #keptTip?: string | null;
  async #keep(snapshot: Snapshot): Promise<void> {
    // a stored value is at most 2 MB: up to two bytes a character of a path, and each entry's framing
    let bytes = 0;
    for (const path of Object.keys(snapshot.oids))
      bytes += 4 * path.length + (snapshot.files[path]?.byteLength ?? 0) + 128;
    try {
      if (snapshot.tip && bytes <= 1_800_000) {
        if (this.#keptTip && this.#keptTip !== snapshot.tip)
          console.info({ event: "repo.kept-copy-replaced", path: this.#path, commit: snapshot.tip, replaced: this.#keptTip });
        await this.ctx.storage.put(KEPT_SNAPSHOT, snapshot, { allowUnconfirmed: true });
        await this.ctx.storage.delete(OLDER_KEPT_SNAPSHOTS);
        this.#keptTip = snapshot.tip;
      }
    } catch (error) {
      console.warn("[repo] the tip's snapshot was not kept", { tip: snapshot.tip, bytes, error });
    }
  }

  async #created(): Promise<string> {
    const path = this.#path;
    assertCreated("repo", path, (await this.snapshot()).state);
    return path;
  }

  /** Before a write: an archived repo is read, and not written. */
  async #writable(): Promise<string> {
    const path = this.#path;
    const { state } = await this.snapshot();
    assertCreated("repo", path, state);
    if (state.archived)
      throw new Error(
        `repo ${path}: archived — itx.repos.create(${JSON.stringify(path)}) restores it`,
      );
    return path;
  }

  // Answered from what the facet knows (`#mainTip`), with no request to the remote. Only a tip
  // that it does not know is read first.
  //
  // A TIP THAT AN EARLIER INCARNATION STORED IS ANSWERED BEFORE THE FACET KNOWS THAT THE REPO IS
  // STILL THERE. Knowing it takes a new incarnation one read of the context's log, 20 ms of a
  // first call that takes 20 ms warm (4 Dec 2026, iterate.com). The log is read behind the answer,
  // and then the remote: a repo deleted while its facet rested forgets the tip, so one call names
  // its last tip and the next is refused.
  async tip(): Promise<string | null> {
    await this.#loadStoredTip();
    const stored = this.#mainTip;
    if (stored?.at === 0) {
      this.#storedTipRead ??= this.#readStoredTipAgain();
      return stored.oid;
    }
    await this.#created();
    const known = this.#mainTip;
    if (!known) return this.#readTip();
    if (Date.now() - known.at > TIP_READ_AGAIN_AFTER_MS && !this.#tipRead)
      this.ctx.waitUntil(this.#readTip().catch((error: unknown) => this.#tipNotReadAgain(error)));
    return known.oid;
  }

  #storedTipRead?: Promise<void>;
  #readStoredTipAgain(): Promise<void> {
    const read = (async () => {
      // a turn later: the engine writes as it is built, and a write holds an answer not yet sent
      await new Promise((resolve) => setTimeout(resolve, 0));
      try {
        await this.#created();
      } catch (error) {
        this.#forgetTip();
        throw error;
      }
      await this.#readTip();
    })()
      .catch((error: unknown) => this.#tipNotReadAgain(error))
      .finally(() => (this.#storedTipRead = undefined));
    this.ctx.waitUntil(read);
    return read;
  }

  #tipNotReadAgain(error: unknown): void {
    console.warn("[repo] main's tip was not read again", { path: this.#path, error });
  }

  // Lands the tip's fact again under a fresh key: an Artifacts repo outlives the deployment that made
  // it, and its commits have no fact on a new mind's log.
  announceTip(): Promise<string | null> {
    return this.#serialized(async () => {
      const path = await this.#writable();
      const [newest] = await this.log({ limit: 1 });
      if (!newest) return null;
      await this.#tipFact(path, newest);
      return newest.oid;
    });
  }

  // A push to main lands the tip's fact unless its commit's fact or the tip's landed already. A
  // commit, a pull and `announceTip` land their facts inside `#serialized` before their push's own
  // event arrives, so one commit publishes once. The tip may be newer than the push: it is what the
  // mind must publish. A settled push is kept, so a new incarnation does not read the git log for it.
  #landPushedTip({ oid: pushed, at }: Push): Promise<void> {
    return this.#serialized(async () => {
      const [settled, landed] = await Promise.all([
        this.ctx.storage.get<number | string>(SETTLED_PUSH_KEY),
        this.ctx.storage.get<string>(LANDED_KEY),
      ]);
      // `landed === pushed`: that commit's fact is the newest that landed, so it runs already
      if (settled === at || landed === pushed) return;
      const path = await this.#created();
      const [newest] = await this.log({ limit: 1 });
      // a main with no commit yet settles nothing: the next pass reads it again
      if (!newest) return;
      if (newest.oid !== landed) await this.#tipFact(path, newest);
      await this.ctx.storage.put(SETTLED_PUSH_KEY, at);
    });
  }

  // Once for each commit: a later round's words may differ, and the key it shares with the first
  // then answers IDEMPOTENCY_CONFLICT, which means the fact is there.
  async #pushNotPublished(commitOid: string, error: unknown): Promise<void> {
    const path = this.#path;
    using itx = this.getItx();
    try {
      await itx.append({
        type: "events.iterate.com/repo/push-not-published",
        payload: {
          commitOid,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        },
        idempotencyKey: `repo/push-not-published:${path}:${commitOid}`,
      });
    } catch (refusal) {
      if (errorCode(refusal) !== "IDEMPOTENCY_CONFLICT") throw refusal;
    }
  }

  async #tipFact(path: string, newest: RepoLogEntry): Promise<void> {
    const owed = await this.ctx.storage.get<OwedFact>("commit-fact");
    await this.#commitFact(
      owed?.commitOid === newest.oid
        ? owed
        : {
            path,
            commitOid: newest.oid,
            message: newest.message,
            ...(await this.#changedSinceLanded(newest)),
            key: occurrenceKey(path, newest.oid),
          },
    );
  }

  // Against the tip whose fact landed last, not the commit's parent: a push of several commits
  // names what all of them changed, and a force push what it changed from what readers saw. A diff
  // that cannot be read is a cut list, so the fact still lands.
  async #changedSinceLanded(
    newest: RepoLogEntry,
  ): Promise<Pick<CommitCompleted, "changedPaths" | "changedPathsCut">> {
    const landed = await this.ctx.storage.get<string>(LANDED_KEY);
    const base = landed && landed !== newest.oid ? landed : newest.parents[0];
    try {
      const transport = await this.#transport("read");
      // the trees alone: a diff reads no file
      const after = (await this.#tipTrees(transport, newest.oid)).manifest;
      const before = base ? (await this.#tipTrees(transport, base)).manifest : new Map();
      return listedChanges(changedPathsOf(before, after));
    } catch (error) {
      console.warn("[repo] the commit's changed paths were not read", {
        path: this.#path,
        commitOid: newest.oid,
        error,
      });
      return { changedPaths: [], changedPathsCut: true };
    }
  }

  async readFile(path: string, options?: { commitOid: string }): Promise<string | null> {
    await this.#created();
    const revision = z
      .object({ commitOid: z.string().regex(/^[a-f0-9]{40}$/) })
      .optional()
      .parse(options);
    const snapshot = await this.#fresh(revision?.commitOid);
    if (!Object.hasOwn(snapshot.oids, path)) return null;
    const content = contentOf((await this.#bytesOf(snapshot, [path]))[path]!);
    if (typeof content !== "string")
      throw new Error(`repo: ${path} is not text: read it with readBytes`);
    return content;
  }

  // Any file, text or not. A stream with its size, as a mail's files travel.
  async readBytes(
    path: string,
    options?: { commitOid: string },
  ): Promise<{ data: ReadableStream<Uint8Array>; size: number } | null> {
    await this.#created();
    const revision = z
      .object({ commitOid: z.string().regex(/^[a-f0-9]{40}$/) })
      .optional()
      .parse(options);
    const snapshot = await this.#fresh(revision?.commitOid);
    if (!Object.hasOwn(snapshot.oids, path)) return null;
    const bytes = (await this.#bytesOf(snapshot, [path]))[path]!;
    return {
      size: bytes.byteLength,
      data: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    };
  }

  // The repo's text files, by path: a file that is not text is left out.
  async modules(options?: { commitOid?: string; dir?: string }): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [path, content] of Object.entries(await this.files(options)))
      if (typeof content === "string") out[path] = content;
    return out;
  }

  // Every file, as the loader reads a worker's source: text, or `{ base64 }` for one that is not.
  // `forImporter`: as the tree of a repo that imports from this one holds them (core/lib/src/publication-check/tree.ts
  // `leftOutOfAnImporter`), so a package of its own is never decoded nor sent.
  async files(options?: {
    commitOid?: string;
    dir?: string;
    forImporter?: boolean;
  }): Promise<Record<string, string | { base64: string }>> {
    await this.#created();
    const { commitOid, dir, forImporter } =
      z
        .object({
          commitOid: z
            .string()
            .regex(/^[a-f0-9]{40}$/)
            .optional(),
          dir: z.string().min(1).optional(),
          forImporter: z.boolean().optional(),
        })
        .strict()
        .optional()
        .parse(options) ?? {};
    const snapshot = await this.#fresh(commitOid);
    const paths = Object.keys(snapshot.oids);
    const prefix = dir ? `${dir.replace(/\/$/, "")}/` : "";
    let leftOut = (_path: string) => false;
    if (forImporter) {
      // it reads only the package.json files
      const packages = await this.#bytesOf(
        snapshot,
        paths.filter((path) => path.endsWith("/package.json")),
      );
      leftOut = leftOutOfAnImporter(paths, (path) => contentOf(packages[path]!));
    }
    const files = await this.#bytesOf(
      snapshot,
      paths.filter((path) => path.startsWith(prefix) && !leftOut(path)),
    );
    const out: Record<string, string | { base64: string }> = {};
    for (const [path, bytes] of Object.entries(files)) {
      const content = contentOf(bytes);
      out[path.slice(prefix.length)] =
        typeof content === "string" ? content : { base64: base64Of(content) };
    }
    return out;
  }
  async listFiles(options?: {
    commitOid?: string;
    oids?: boolean;
  }): Promise<{
    commitOid: string | null;
    paths: string[];
    modes: Record<string, string>;
    oids?: Record<string, string>;
  }> {
    await this.#created();
    const { commitOid, oids: withOids } =
      z
        .object({
          commitOid: z
            .string()
            .regex(/^[a-f0-9]{40}$/)
            .optional(),
          oids: z.boolean().optional(),
        })
        .strict()
        .optional()
        .parse(options) ?? {};
    const { tip, oids, modes } = await this.#fresh(commitOid);
    return { commitOid: tip, paths: Object.keys(oids).sort(), modes, ...(withOids && { oids }) };
  }

  // `parent` names the tip the caller decided on (`null`: an unborn `main`), so a decision made on an
  // older read never lands on top of a commit it did not see.
  commitFiles(input: {
    message: string;
    changes: RepoFileChange[];
    author?: { name: string; email: string };
    parent?: string | null;
  }): Promise<{ commitOid: string | null; changedPaths: string[] }> {
    const cause = runningCause();
    refuseActPastLimit(cause, "a commit");
    return this.#serialized(async () => {
      if (!input.message.trim())
        throw new Error("repo.commitFiles: message must be a non-empty string");
      const onBehalfOf = await this.#onBehalfOfIn(cause);
      const email = onBehalfOf?.principal.email;
      const message = input.message.trimEnd();
      const trailers: string[] = [];
      if (onBehalfOf) {
        // git and GitHub read only the last paragraph as trailers
        if (!/\n\n(?:[\w-]+: .+\n?)+$/.test(message)) trailers.push("");
        trailers.push(`Iterate-Run: ${onBehalfOf.run}`);
        if (input.author && input.author.email !== email)
          trailers.push(`Requested-by: ${email || onBehalfOf.principal.actor}`);
      }
      return this.#commitFiles({
        ...input,
        author: input.author || (email ? { name: email, email } : undefined),
        message: [message, ...trailers].join("\n").trim(),
      });
    });
  }
  // A commit names the run it was made for. A person's own call into this facet names none.
  async #onBehalfOfIn(cause: Cause | undefined) {
    if (!cause?.onBehalfOf) return undefined;
    const onBehalfOf = await verifyOnBehalfOf(
      cause.onBehalfOf,
      mindWorkerConfigOf(env).signingKey.exposeSecret(),
      Date.now(),
    );
    return onBehalfOf?.run ? { ...onBehalfOf, run: onBehalfOf.run } : undefined;
  }
  async #commitFiles(input: {
    message: string;
    changes: RepoFileChange[];
    author?: { name: string; email: string };
    parent?: string | null;
  }): Promise<{ commitOid: string | null; changedPaths: string[] }> {
    const path = await this.#writable();
    if (input.changes.length === 0) throw new Error("repo.commitFiles: changes must name a file");
    const parent = z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .nullable()
      .optional()
      .parse(input.parent);
    this.#snapshotMemo = null;
    const transport = await this.#transport("write");
    // An unborn `main` named and no fact owed reads no tip: the push is compare-and-swapped on no
    // commit, so a `main` born after all refuses it.
    // oxlint-disable-next-line iterate/simple-truthiness-check -- `null` names an unborn main; an absent `parent` commits onto whatever main holds, so it reads the tip
    const unbornNamed = parent === null && !(await this.ctx.storage.get<OwedFact>("commit-fact"));
    const tip = unbornNamed ? null : await this.#tipOf(transport);
    await this.#settleOwedFact(tip);
    // oxlint-disable-next-line iterate/simple-truthiness-check -- `parent` absent commits onto whatever main holds; `null` names an unborn main, which a born one refuses
    if (parent !== undefined && parent !== tip)
      throw new Error(
        `repo ${path}: the commit was refused: main is at ${tip || "no commit (unborn)"}, not at the parent it names (${parent || "unborn"})`,
      );
    const { manifest, objects }: TipSnapshot = tip
      ? await this.#tipSnapshot(transport, tip)
      : { manifest: new Map(), objects: new Map() };
    const toPush: { payload: Uint8Array; type: GitObjectType }[] = [];
    const changedPaths: string[] = [];
    const written = new Map<string, Uint8Array>();
    // Deletes first: a write may take a path a delete in the same batch frees.
    for (const change of input.changes) {
      if (!("delete" in change)) continue;
      const file = filePath(change.path);
      if (manifest.delete(file)) changedPaths.push(file);
    }
    for (const change of input.changes) {
      if ("delete" in change) continue;
      const file = filePath(change.path);
      for (const existing of manifest.keys())
        if (existing.startsWith(`${file}/`) || file.startsWith(`${existing}/`))
          throw new Error(`repo.commitFiles: "${file}" collides with "${existing}"`);
      const blob = blobOf(change);
      const oid = await hashObject("blob", blob);
      written.set(oid, blob);
      const current = manifest.get(file);
      const mode = modeOf(change, current);
      if (current?.oid === oid && current.mode === mode) continue;
      manifest.set(file, { oid, mode });
      if (!objects.has(oid)) toPush.push({ payload: blob, type: "blob" });
      changedPaths.push(file);
    }
    if (changedPaths.length === 0) return { commitOid: tip, changedPaths };

    const { rootOid, trees } = await treeObjectsOf(manifest);
    for (const tree of trees)
      if (!objects.has(tree.oid)) toPush.push({ payload: tree.payload, type: "tree" });
    const commitBytes = encodeCommit({
      author: { ...(input.author || PLATFORM_AUTHOR), date: new Date() },
      committer: PLATFORM_AUTHOR,
      message: input.message,
      parents: tip ? [tip] : [],
      tree: rootOid,
    });
    const commitOid = await hashObject("commit", commitBytes);
    toPush.push({ payload: commitBytes, type: "commit" });
    // kept until it has landed on both logs, so a retry lands the same event under the same key
    const committed = {
      path,
      commitOid,
      message: input.message,
      ...listedChanges(changedPaths),
      key: occurrenceKey(path, commitOid),
    };
    await this.ctx.storage.put("commit-fact", committed);
    const refused = await transport.push({
      newOid: commitOid,
      oldOid: tip || ZERO_OID,
      pack: await buildPack(toPush),
      ref: REF,
    });
    // oxlint-disable-next-line iterate/simple-truthiness-check -- push() returns null only on success; an empty-string refusal reason (an `ng <ref>` line with no message) is still a refusal and must throw
    if (refused !== null) {
      await this.ctx.storage.delete("commit-fact");
      // main is not where this commit read it
      this.#forgetTip();
      const born = unbornNamed && (await this.#tipOf(transport));
      if (born)
        throw new Error(
          `repo ${path}: the commit was refused: main is at ${born}, not at the parent it names (unborn)`,
        );
      throw new Error(`repo ${path}: the commit was refused: ${refused}`);
    }
    this.#noteTip(commitOid);
    await this.#remember(this.#pushedSnapshot(commitOid, manifest, objects, written));
    await this.#commitFact(committed);
    return { commitOid, changedPaths };
  }

  #pushedSnapshot(
    commitOid: string,
    manifest: RepoManifest,
    objects: Map<string, RawGitObject>,
    written: Map<string, Uint8Array>,
  ): Snapshot & { tip: string } {
    const oids: Snapshot["oids"] = {};
    const files: Snapshot["files"] = {};
    const modes: Snapshot["modes"] = {};
    for (const [file, entry] of manifest) {
      if (entry.mode === SUBMODULE_MODE) continue;
      oids[file] = entry.oid;
      const blob = objects.get(entry.oid);
      if (written.has(entry.oid)) files[file] = written.get(entry.oid)!;
      else if (blob?.type === "blob") files[file] = blob.payload;
      if (entry.mode !== PLAIN_MODE) modes[file] = entry.mode;
    }
    return { tip: commitOid, oids, files, modes };
  }

  // The root is told first, and writes its own request for a publication when the commit asks
  // for one (the mind facet's `commitLanded`): a commit whose own-path fact lost its answer is
  // published anyway. The fact itself is on this repo's log alone. Only a repo directly under
  // /repos can be part of the mind's code, so no other tells the root.
  async #commitFact({ key, ...payload }: OwedFact): Promise<void> {
    const committed: EventInput<typeof RepoContract> = {
      type: "events.iterate.com/repo/commit-completed",
      payload,
      // a debt stored before facts had keys of their own
      idempotencyKey: key || `repo/commit-completed:${payload.path}:${payload.commitOid}`,
    };
    using itx = this.getItx();
    if (isSiblingRepo(payload.path))
      await itx
        .cd("/")
        .invoke([
          "itx",
          "builtins",
          "facets",
          ["get", "mind"],
          [
            "commitLanded",
            { path: payload.path, commitOid: payload.commitOid, key: committed.idempotencyKey },
          ],
        ]);
    await itx.append(committed);
    await this.ctx.storage.put(LANDED_KEY, payload.commitOid);
    await this.ctx.storage.delete("commit-fact");
  }

  // Settled first, word for word, before a write can overwrite the debt or land on top of an
  // unpublished tip. A debt for another commit than the tip never landed or is stale: dropped.
  async #settleOwedFact(tip: string | null): Promise<void> {
    const owed = await this.ctx.storage.get<OwedFact>("commit-fact");
    if (!owed) return;
    if (owed.commitOid === tip) await this.#commitFact(owed);
    else await this.ctx.storage.delete("commit-fact");
  }

  // a commit and a pull each read the tip, owe a fact and push
  #writes: Promise<unknown> = Promise.resolve();
  #serialized<T>(write: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(write, write);
    this.#writes = run.catch(() => undefined);
    return run;
  }

  async origin(): Promise<string | null> {
    await this.#created();
    return (await this.snapshot()).state.origin;
  }

  async setOrigin(url: string | null): Promise<{ origin: string | null }> {
    const path = await this.#writable();
    const origin = z.string().min(1).nullable().parse(url);
    const refused = origin && originRefusal(origin);
    if (refused) throw codedError("INVALID_INPUT", `repo ${path}: ${refused}`);
    using itx = this.getItx();
    await itx.append({ type: "events.iterate.com/repo/origin-set", payload: { origin } });
    return { origin };
  }

  // `ref` names what of the remote comes into our main: a ref of it (`refs/heads/<branch>`), or
  // one commit by its whole id, which is asked for as it is. With none it is the remote's main.
  //
  // `overLeftover` is the birth's (the mind's processor, `#makeMissingRepos`). AN ARTIFACTS REPO
  // CAN OUTLIVE THE MIND THAT WROTE IT: a namespace that a destroy left (a stack from before the
  // namespace was a resource of it, or a destroy that did not hold) is adopted by the next deploy
  // of its stage, and a new mind then finds another mind's commits on main. Its birth's pull was
  // refused as no fast-forward at every try, so the mind had no site for good (a customer's
  // birth, 2 Dec 2026). With `overLeftover`, a main that this repo's facet never wrote (`#wroteMain`) is such
  // a leftover: the remote's commit replaces it, after the old main is kept as the branch
  // `leftover-<12 characters of its id>`, so nothing is lost; also when the remote's commit
  // contains the leftover, which is not looked for. A main that this mind wrote is
  // refused as before, and so is every pull that does not say `overLeftover`.
  pull(
    options?: { remote?: string; force?: boolean; ref?: string; overLeftover?: boolean },
    egress?: Egress,
  ): Promise<RepoSyncResult> {
    return this.#serialized(() => this.#pull(options, egress));
  }
  async #pull(options: unknown, egress: Egress | undefined): Promise<RepoSyncResult> {
    const path = await this.#writable();
    const { remote, force, overLeftover, ref = REF } = await this.#syncOptions(options, egress);
    const artifacts = await this.#transport("write");
    const [ours, theirs = null] = await Promise.all([
      this.#tipOf(artifacts),
      /^[a-f0-9]{40}$/.test(ref) ? ref : remote.transport.tipOf(ref),
    ]);
    await this.#settleOwedFact(ours);
    if (!theirs)
      throw new Error(
        `repo ${path}: ${remote.shown} has no ${ref === REF ? "main" : ref} to pull`,
      );
    // after the owed fact is settled: a fact owed for this tip is a write of this mind
    const leftover = Boolean(ours) && overLeftover && !(await this.#wroteMain());
    if (theirs === ours) {
      // the leftover is the remote's commit already, and this mind has no fact of it yet
      if (leftover) {
        const [newest] = await this.log({ limit: 1 });
        if (newest?.oid === ours) await this.#tipFact(path, newest);
      }
      return { status: "up-to-date", commitOid: ours, previousOid: ours };
    }
    const packAsked = { wants: [theirs], haves: ours ? [ours] : [] };
    // A PACK THAT IS NOT READ IS NOT HELD: onto an unborn main and over a leftover the remote sends
    // its whole history, which no bound of an answer or a parse may fail (a customer's birth did).
    const pack = !ours || leftover ? null : await remote.transport.fetchPack(packAsked);
    let keptAs: string | undefined;
    if (leftover) keptAs = await this.#keptAsBranch(path, artifacts, ours!);
    else if (ours && pack && !force && !commitReaches(await parseBounded(pack), theirs, ours)) {
      if (await reaches(artifacts, ours, theirs))
        return { status: "up-to-date", commitOid: ours, previousOid: ours };
      else
        throw notFastForward(
          path,
          `${remote.shown}'s ${ref === REF ? "main" : ref} does not contain ours`,
          ours,
          theirs,
        );
    }
    this.#snapshotMemo = null;
    const [before, after] = await Promise.all([
      ours ? this.#tipTrees(artifacts, ours) : null,
      this.#tipTrees(remote.transport, theirs),
    ]);
    const committed = {
      path,
      commitOid: theirs,
      message: parseCommit(after.objects.get(theirs)!.payload).message,
      ...listedChanges(changedPathsOf(before?.manifest || new Map(), after.manifest)),
      key: occurrenceKey(path, theirs),
    };
    await this.ctx.storage.put("commit-fact", committed);
    const refused = await artifacts.push({
      oldOid: ours || ZERO_OID,
      newOid: theirs,
      pack: pack || (await remote.transport.fetchPackStream(packAsked)),
      ref: REF,
    });
    // oxlint-disable-next-line iterate/simple-truthiness-check -- push() returns null only on success; an empty-string refusal is still a refusal
    if (refused !== null) {
      await this.ctx.storage.delete("commit-fact");
      this.#forgetTip();
      throw new Error(`repo ${path}: the pull was refused: ${refused}`);
    }
    this.#noteTip(theirs);
    await this.#commitFact(committed);
    return { status: "updated", commitOid: theirs, previousOid: ours, ...(keptAs && { keptAs }) };
  }

  /** Whether this repo's facet ever wrote main: it landed a commit's fact (a commit, a pull, a
   *  push that it heard of), or Cloudflare told it of a push to main. A repo of a new mind whose
   *  main holds commits all the same did not get them from this mind (`pull`, `overLeftover`). */
  async #wroteMain(): Promise<boolean> {
    if (await this.ctx.storage.get<string>(LANDED_KEY)) return true;
    return (await this.snapshot()).state.mainPushedTo !== null;
  }

  /** Keeps `oid`, a commit that the Artifacts repo holds, as the branch `leftover-<12 characters
   *  of its id>`, and answers the branch's name. A branch that is there already (an earlier try of
   *  the same pull) is left. */
  async #keptAsBranch(path: string, artifacts: Transport, oid: string): Promise<string> {
    const name = `leftover-${oid.slice(0, 12)}`;
    const ref = `refs/heads/${name}`;
    const there = await artifacts.tipOf(ref);
    if (there === oid) return name;
    // the commit is in the store already: the pack holds no object
    const refused = await artifacts.push({
      oldOid: there || ZERO_OID,
      newOid: oid,
      pack: await buildPack([]),
      ref,
    });
    // oxlint-disable-next-line iterate/simple-truthiness-check -- push() returns null only on success; an empty-string refusal is still a refusal
    if (refused !== null)
      throw new Error(
        `repo ${path}: main holds commits that this mind did not write, and they could not be kept as the branch ${name}, so main was left as it is: ${refused}`,
      );
    console.info({
      event: "repo.leftover-main-kept-as-branch",
      namespace: "repo",
      message:
        "main held commits that this mind did not write: kept as a branch before the birth's pull replaced main",
      path,
      branch: name,
      commitOid: oid,
    });
    return name;
  }

  async push(
    options?: { remote?: string; force?: boolean },
    egress?: Egress,
  ): Promise<RepoSyncResult> {
    const path = await this.#writable();
    const { remote, force, ref, overLeftover } = await this.#syncOptions(options, egress);
    if (ref) throw codedError("INVALID_INPUT", `repo ${path}: a push sends main, and takes no ref`);
    if (overLeftover)
      throw codedError("INVALID_INPUT", `repo ${path}: overLeftover is a pull's, never a push's`);
    const artifacts = await this.#transport("read");
    const [ours, theirs = null] = await Promise.all([
      this.#tipOf(artifacts),
      remote.transport.tipOf(REF),
    ]);
    if (!ours) throw new Error(`repo ${path}: main has no commit to push`);
    if (theirs === ours) return { status: "up-to-date", commitOid: ours, previousOid: ours };
    const pack = await artifacts.fetchPack({ wants: [ours], haves: theirs ? [theirs] : [] });
    if (theirs && !force && !commitReaches(await parseBounded(pack), ours, theirs)) {
      if (await reaches(remote.transport, theirs, ours))
        return { status: "up-to-date", commitOid: theirs, previousOid: theirs };
      throw notFastForward(path, `our main does not contain ${remote.shown}'s`, ours, theirs);
    }
    const refused = await remote.transport.push({
      oldOid: theirs || ZERO_OID,
      newOid: ours,
      pack,
      ref: REF,
    });
    // oxlint-disable-next-line iterate/simple-truthiness-check -- push() returns null only on success; an empty-string refusal is still a refusal
    if (refused !== null)
      throw new Error(`repo ${path}: ${remote.shown} refused the push: ${refused}`);
    return { status: "updated", commitOid: ours, previousOid: theirs };
  }

  // `egress` is the caller's own `itx.fetch`, never this repo's: a caller that may not fetch reaches
  // no remote through a repo.
  async #syncOptions(options: unknown, egress: Egress | undefined) {
    if (!egress)
      throw codedError(
        "INVALID_INPUT",
        `repo ${this.#path}: a pull or push goes through its caller's egress — call it on itx.repos.get(path)`,
      );
    const {
      remote: named,
      force = false,
      ref,
      overLeftover = false,
    } = z
        .object({
          remote: z.string().optional(),
          force: z.boolean().optional(),
          ref: PulledRef.optional(),
          overLeftover: z.boolean().optional(),
        })
        .strict()
        .optional()
        .parse(options) ?? {};
    const url = named || (await this.snapshot()).state.origin;
    if (!url)
      throw codedError(
        "INVALID_INPUT",
        `repo ${this.#path}: no origin — setOrigin(url) first, or name the remote`,
      );
    const { url: remoteUrl, authorization } = gitRemoteOf(url);
    const transport = createGitWireTransport({
      remote: remoteUrl,
      authorization,
      fetch: egress,
      filterIfOffered: true,
    });
    return { force, ref, overLeftover, remote: { transport, shown: redactRemote(url) } };
  }

  writeFile(
    path: string,
    content: string,
  ): Promise<{ commitOid: string | null; changedPaths: string[] }> {
    return this.commitFiles({ message: `write ${path}`, changes: [{ path, content }] });
  }

  // EVERY BRANCH, with its newest commit. The mind reads `main` and publishes it. Any other branch
  // is somebody's proposal: a push to it publishes nothing (the reduce above takes main's alone).
  async branches(): Promise<{ name: string; commitOid: string }[]> {
    await this.#created();
    const heads = "refs/heads/";
    const transport = await this.#transport("read");
    const started = (this.#tipClock += 1);
    const refs = await transport.refsUnder(heads);
    this.#noteTip(refs.find(({ name }) => name === REF)?.oid || null, started);
    return refs
      .map(({ name, oid }) => ({ name: name.slice(heads.length), commitOid: oid }))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  // From main's tip, or `from` any commit: a branch's tip, which is how a proposal's own commits
  // are read. Each step follows the commit's first parent.
  async log(options: { limit?: number; from?: string } = {}): Promise<RepoLogEntry[]> {
    await this.#created();
    const limit = options.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1)
      throw new Error(`repo.log: limit must be a positive integer (got ${String(limit)})`);
    const from = z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional()
      .parse(options.from);
    const transport = await this.#transport("read");
    const tip = from || (await this.#tipOf(transport));
    if (!tip) return [];
    return (await readLog(transport, tip, limit)).map(
      ({ oid, message, author, committer, timestamp, parents }) => ({
        oid,
        message,
        author,
        committer,
        timestamp,
        parents,
      }),
    );
  }
}

function occurrenceKey(path: string, commitOid: string): string {
  return `repo/commit-completed:${path}:${commitOid}:${crypto.randomUUID()}`;
}

async function parseBounded(pack: Uint8Array): Promise<Map<string, RawGitObject>> {
  const limits = { maxObjectBytes: MAX_INFLATED_BYTES, maxTotalObjectBytes: MAX_INFLATED_BYTES };
  return new Map((await parsePack(pack, limits)).map((object) => [object.oid, object]));
}

// right whether the server honours the have, ignores it, or never saw it
async function reaches(transport: Transport, tip: string, oid: string): Promise<boolean> {
  return commitReaches(
    await parseBounded(await transport.fetchPack({ wants: [tip], haves: [oid] })),
    tip,
    oid,
  );
}

function changedPathsOf(before: RepoManifest, after: RepoManifest): string[] {
  const changed = new Set<string>();
  for (const [file, entry] of after) {
    const was = before.get(file);
    if (was?.oid !== entry.oid || was.mode !== entry.mode) changed.add(file);
  }
  for (const file of before.keys()) if (!after.has(file)) changed.add(file);
  return [...changed].sort();
}

function listedChanges(paths: string[]): Pick<CommitCompleted, "changedPaths" | "changedPathsCut"> {
  if (paths.length <= LISTED_CHANGES) return { changedPaths: paths };
  return { changedPaths: paths.slice(0, LISTED_CHANGES), changedPathsCut: true };
}

function notFastForward(path: string, why: string, ours: string, theirs: string): Error {
  return codedError(
    "NOT_FAST_FORWARD",
    `repo ${path}: not a fast-forward (${why}); pass { force: true } to overwrite`,
    { ours, theirs },
  );
}

function isSecretPlaceholder(value: string): boolean {
  const [match] = [...value.matchAll(SECRET_PLACEHOLDER)];
  return match?.index === 0 && match[0].length === value.length;
}
