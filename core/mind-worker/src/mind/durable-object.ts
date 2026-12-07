import { StreamProcessorDurableObject, type ItxEntrypointService } from "iterate/sdk";
import { contextAt, runningCause, type ItxEntrypointScope } from "core-itx";
import { MindRepos } from "../config.ts";
import { mergedTree, oneAtATime, type SourceFiles } from "iterate/publication-check";
import { RepoCollectionRpcTarget } from "./collection.ts";
import type { MindState } from "./contract.ts";
import { asksForPublication, MindProcessor } from "./processor.ts";
import { repoCall, type MindPublisher } from "./publication.ts";
import { admittedElsewhere, type ModuleResolutionService } from "./resolution.ts";
import { z } from "zod";

const TreeAsked = z.object({
  commits: z.record(z.string(), z.string().min(1)),
  entry: MindRepos.shape.entry,
});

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
    return (await itx.invoke(
      repoCall(repoPath, "files", { commitOid, forImporter }),
    )) as SourceFiles;
  }

  #oneTreeAtATime = oneAtATime();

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
    const { ModuleResolution } = this.ctx.exports as unknown as {
      ModuleResolution: ModuleResolutionService;
    };
    return {
      admitted: admittedElsewhere(ModuleResolution),
      head: async (repoPath) => {
        using itx = this.getItx();
        return (await itx.invoke(repoCall(repoPath, "tip"))) as string | null;
      },
      appendAsPlatform: (...events) =>
        root.invoke(["itx", "builtins", ["append", ...events]], [], {
          principal: null,
          platform: true,
          cause: runningCause(),
        }),
    };
  }

  // Method, not field: Workers RPC reaches only what the prototype declares.
  #repos?: RepoCollectionRpcTarget;
  repos(): RepoCollectionRpcTarget {
    return (this.#repos ||= new RepoCollectionRpcTarget(
      () => this.getItx(),
      async () => (await this.snapshot()).state,
    ));
  }
  async birthFailure(): Promise<string | null> {
    const { creation } = (await this.snapshot()).state;
    return (creation?.status !== "created" && creation?.error) || null;
  }

  async creation(): Promise<MindState["creation"]> {
    return (await this.snapshot()).state.creation;
  }

  async commitLanded(told: unknown): Promise<{ asked: boolean }> {
    const { path, commitOid, key } = CommitLanded.parse(told);
    await this.catchUpFromLog();
    const { state } = await this.snapshot();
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
