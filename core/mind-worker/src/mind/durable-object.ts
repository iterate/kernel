import { StreamProcessorDurableObject, type ItxEntrypointService } from "iterate/sdk";
import { contextAt, runningCause, type ItxEntrypointScope } from "core-itx";
import { MindRepos } from "../config.ts";
import type { SourceFiles } from "../context/module-resolution.ts";
import { EntityCollectionRpcTarget } from "./collection.ts";
import type { MindState } from "./contract.ts";
import type { EntitySlug } from "./entity-lifecycle.ts";
import { asksForPublication, MindProcessor } from "./processor.ts";
import { repoCall, type MindPublisher } from "./publication.ts";
import { admittedElsewhere, type ModuleResolutionService } from "./resolution.ts";
import { isSiblingRepo, mergedTree, oneAtATime } from "./tree.ts";
import { z } from "zod";

/** What `tree` is asked: the commit of each repo, and the entry that the tree's root names. */
const TreeAsked = z.object({
  commits: z.record(z.string(), z.string().min(1)),
  entry: MindRepos.shape.entry,
});

/** What `commitLanded` is told: the commit, and the idempotency key of its fact. */
const CommitLanded = z.object({
  path: z.string().min(1),
  commitOid: z.string().min(1),
  key: z.string().min(1),
});

export class MindFacet extends StreamProcessorDurableObject<
  MindState,
  { ITX?: ItxEntrypointService },
  ItxEntrypointScope
> {
  processor = new MindProcessor(
    () => this.getItx(),
    () => this.#publisher(),
  );

  async #filesOf(repoPath: string, commitOid: string, forImporter: boolean): Promise<SourceFiles> {
    using itx = this.getItx();
    // the repo facet answers an itx expression, which is typed `unknown`
    return (await itx.invoke(
      repoCall(repoPath, "files", { commitOid, forImporter }),
    )) as SourceFiles;
  }

  // A tree is megabytes, in this isolate and again on the wire: `/` holds one at a time.
  #oneTreeAtATime = oneAtATime();

  /** THE FILES OF A SET OF COMMITS AS ONE TREE (tree.ts): what the published code's pointer names
   *  as its source. A load whose modules are not kept reads it (a publication keeps them ahead,
   *  publication.ts `probedConfig`, so that is a load after a keep that failed or ran out); it
   *  reads each repo at the commit that the publication recorded, so the same pointer always
   *  answers the same tree. The loads that ask at once are answered one after another: every
   *  answer is the whole tree in the memory of `/`. */
  async tree(asked: unknown): Promise<SourceFiles> {
    const { commits, entry } = TreeAsked.parse(asked);
    return await this.#oneTreeAtATime(async () => {
      const read: Record<string, SourceFiles> = {};
      for (const [repoPath, commitOid] of Object.entries(commits))
        read[repoPath] = await this.#filesOf(repoPath, commitOid, repoPath !== entry.repo);
      return mergedTree(entry, read);
    });
  }

  #publisher(): MindPublisher {
    const root = contextAt("/");
    // This facet runs in `/`'s Durable Object, and a publication's tree is megabytes of files and
    // seconds of CPU: the stateless entrypoint of this worker reads, resolves and probes it
    // (resolution.ts). `ctx.exports` is typed from the main module, which exports this class too,
    // so the cast names the entrypoint.
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    return {
      admitted: admittedElsewhere(ModuleResolution),
      head: async (repoPath) => {
        using itx = this.getItx();
        return (await itx.invoke(repoCall(repoPath, "tip"))) as string | null;
      },
      // caused by what the follower reacts to, so the init it sets off runs one deeper than the commit
      appendAsPlatform: (...events) =>
        root.invoke(["itx", "builtins", ["append", ...events]], [], {
          principal: null,
          platform: true,
          cause: runningCause(),
        }),
    };
  }

  // Methods, not fields: Workers RPC reaches only what the prototype declares.
  #collections = new Map<string, EntityCollectionRpcTarget>();
  #collection(slug: EntitySlug): EntityCollectionRpcTarget {
    const known = this.#collections.get(slug);
    if (known) return known;
    const collection = new EntityCollectionRpcTarget(
      slug,
      () => this.getItx(),
      async () => (await this.snapshot()).state,
    );
    this.#collections.set(slug, collection);
    return collection;
  }

  repos(): EntityCollectionRpcTarget {
    return this.#collection("repo");
  }
  workspaces(): EntityCollectionRpcTarget {
    return this.#collection("workspace");
  }
  sandboxes(): EntityCollectionRpcTarget {
    return this.#collection("sandbox");
  }
  /** What the last failed try of the mind's birth reported (`mind/create-failed`), while the mind
   *  is not created; else null. The page of a mind with no site says it (the mind Worker's
   *  http.ts), so a deploy can say why a new mind was not born. */
  async birthFailure(): Promise<string | null> {
    const { creation } = (await this.snapshot()).state;
    return (creation?.status !== "created" && creation?.error) || null;
  }

  /** Where the mind's birth stands, null before its first request: a host's `/.iterate/birth`
   *  says it to anyone (birth-stream.ts). */
  async creation(): Promise<MindState["creation"]> {
    return (await this.snapshot()).state.creation;
  }

  /** The image that `events.iterate.com/mind/sandbox-image-configured` names, else null. Here and
   *  not by a path into the snapshot: the state of a root reduced before the field existed has no
   *  such key, and a path to a missing key fails the call. */
  async sandboxImage(): Promise<string | null> {
    return (await this.snapshot()).state.sandboxImage ?? null;
  }

  /** A REPO'S FACET TELLS THE ROOT OF A COMMIT ON ITS MAIN, before it writes the commit's fact on
   *  its own log. The fact itself is never on `/`. When the commit asks for a publication
   *  (processor.ts `asksForPublication`, read at the head of the log: the rule that the reducer
   *  applied to the commit's fact while that was on `/`), the root gets one
   *  `mind/publication-requested`, under a key made from the fact's own, so a repo that tells
   *  twice asks once. Then the log is read through that event: the publication starts here, also
   *  on a root whose row does not take the event's type yet. Whoever can reach this can ask for a
   *  publication and no more: a publication reads each repo's main itself. */
  async commitLanded(told: unknown): Promise<{ asked: boolean }> {
    const { path, commitOid, key } = CommitLanded.parse(told);
    await this.catchUpFromLog();
    const { state } = await this.snapshot();
    // That rule alone. `unpublishedCommits` says nothing here: a root's state can hold commits
    // that no publication ever settled (iterate.com held 922 on 30 Nov 2026), and a root that
    // asked while it held any published anew for each commit of every repo.
    if (!asksForPublication(state, path)) return { asked: false };
    {
      using itx = this.getItx();
      await itx.append({
        type: "events.iterate.com/mind/publication-requested",
        payload: { path, commitOid },
        idempotencyKey: `mind/publication-requested:${key}`,
      });
    }
    await this.catchUpFromLog();
    return { asked: true };
  }
}
