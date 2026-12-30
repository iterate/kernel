import type { ScheduledAppend, SubscriptionListEntry } from "iterate/api";
import type { ItxExpression } from "iterate/expression";
import { errorCode } from "iterate/lib";
import { identitiesAfterAccepted, identitiesAfterRefused } from "iterate/mind-identity-log";
import { failureKind, isPlatformFailureKind } from "iterate/platform-retry";
import {
  type ConsumedEvent,
  type EmittedEventInput,
  type ProcessEventArgs,
  type ReduceArgs,
  type StreamEventInput,
  StreamProcessor,
} from "iterate/stream/processor";
import {
  runningUnder,
  sha256Hex,
  unavailableError,
  type ItxEntrypointScope,
  type WorkerManifest,
} from "core-itx";
import { fetchGitTip } from "./birth-git.ts";
import { MindContract, type MindState } from "./contract.ts";
import {
  assertConfigReposRow,
  configPointer,
  isBootstrapCommits,
  repoCall,
  type BootstrapFromOriginsResult,
  type MindPublisher,
} from "./publication.ts";
import {
  isSiblingRepo,
  originBeside,
  reposNamedIn,
  treeKeyOf,
  type TreeCommits,
} from "iterate/publication-check";

const PUBLICATION_BUDGET_MS = 60_000;

const PUBLICATION_ATTEMPT_WAITS_MS = [0, 5_000, 30_000] as const;

const PUBLICATION_RERUN_WAITS_MS = [30_000, 30_000] as const;

const CREATION_RETRY_WAITS_MS = [0, 5_000, 15_000, 30_000, 60_000, 120_000] as const;

const ingressToConfig = () => ({
  type: "events.iterate.com/itx/ingress-configured" as const,
  idempotencyKey: "itx/ingress-configured",
  payload: { target: ["itx", "config"] },
});

export const asksForPublication = (state: MindState, path: string): boolean =>
  isSiblingRepo(path) &&
  (!state.published ||
    state.publicationRefused ||
    path === state.configured?.entry.repo ||
    Object.hasOwn(state.published.commits, path));

type OwedCommit = MindState["unpublishedCommits"][number];

type PublicationAttempt =
  | {
      kind: "admitted";
      tree: { commits: TreeCommits; key: string };
      mainModule: string;
      manifest: WorkerManifest;
      missing: string[];
    }
  | { kind: "refused"; error: string; superseded?: true }
  | { kind: "behind"; error: string };

const GRANT_REFRESH = "grant-refresh";
const GRANT_REFRESH_DUE = "events.iterate.com/secret/grants-refresh-due";
const GRANT_REFRESH_EVERY_MS = 24 * 60 * 60_000;
const GRANT_REFRESH_LOOK_EVERY_MS = 60 * 60_000;

export class MindProcessor extends StreamProcessor<MindState, ConsumedEvent<typeof MindContract>> {
  readonly contract = MindContract;

  private readonly getItx: () => ItxEntrypointScope & Disposable;
  private readonly publisher: () => MindPublisher;

  constructor(getItx: () => ItxEntrypointScope & Disposable, publisher: () => MindPublisher) {
    super();
    this.getItx = getItx;
    this.publisher = publisher;
  }

  #creating = false;
  #creationRetries = 0;
  #creationRetryWaits = false;
  #repoMade = new Set<string>();
  #cloneTried = new Set<string>();
  #ownRowMatched = false;
  #grantRefreshLookedAt = 0;
  #unpublished: MindState["unpublishedCommits"] = [];
  #handledThrough = 0;
  #publishing = false;
  #owedChanged: (() => void) | undefined;
  #newestState: MindState | null = null;

  override reduce(
    args: ReduceArgs<MindState, ConsumedEvent<typeof MindContract>>,
  ): MindState | undefined {
    const next = this.#reduced(args);
    if (!Object.hasOwn(args.state, "contexts")) return next;
    const { contexts: _dropped, ...kept } = (next || args.state) as MindState & {
      contexts?: unknown;
    };
    return kept;
  }

  #reduced({
    event,
    state,
  }: ReduceArgs<MindState, ConsumedEvent<typeof MindContract>>): MindState | undefined {
    switch (event.type) {
      case "events.iterate.com/mind/create-requested":
        return state.creation?.status === "created"
          ? undefined
          : {
              ...state,
              creation: {
                status: "requested",
                offset: event.offset,
                ...(state.creation?.error && { error: state.creation.error }),
              },
            };
      case "events.iterate.com/mind/created":
        return { ...state, creation: { status: "created", offset: event.offset } };
      case "events.iterate.com/mind/configured":
        return { ...state, configured: event.payload };
      case "events.iterate.com/mind/identity-record-accepted": {
        if (!event.source.platform) return undefined;
        const identities = identitiesAfterAccepted(state.identities, event.payload);
        if (!identities) return undefined;
        return { ...state, identities };
      }
      case "events.iterate.com/mind/identity-record-refused": {
        if (!event.source.platform) return undefined;
        const identities = identitiesAfterRefused(state.identities, event.payload, event.offset);
        if (!identities) return undefined;
        return { ...state, identities };
      }
      case "events.iterate.com/mind/create-failed":
        return state.creation?.status === "created"
          ? undefined
          : {
              ...state,
              creation: { status: "failed", offset: event.offset, error: event.payload.error },
            };
      case "events.iterate.com/repo/restored":
      case "events.iterate.com/repo/created":
        if (state.repos[event.payload.path]) return undefined;
        return {
          ...state,
          repos: { ...state.repos, [event.payload.path]: { createdAt: event.createdAt } },
        };
      case "events.iterate.com/repo/archived":
      case "events.iterate.com/repo/deleted": {
        if (!state.repos[event.payload.path]) return undefined;
        const { [event.payload.path]: _gone, ...repos } = state.repos;
        return { ...state, repos };
      }
      case "events.iterate.com/repo/commit-completed":
      case "events.iterate.com/mind/publication-requested": {
        const { path, commitOid } = event.payload;
        if (!isSiblingRepo(path)) return undefined;
        const repoTips = { ...state.repoTips, [path]: { commitOid, offset: event.offset } };
        const asks =
          event.type === "events.iterate.com/mind/publication-requested" ||
          asksForPublication(state, path);
        // The initial imports arrive independently. Only the last one can
        // publish a complete replacement for the bootstrap tree.
        const imports = state.published?.commits;
        if (!asks || (state.creation?.status === "requested" && imports &&
          isBootstrapCommits(imports) && Object.keys(imports).some(repo => !repoTips[repo])))
          return { ...state, repoTips };
        return {
          ...state,
          repoTips,
          newestAsking: { path, commitOid, offset: event.offset },
          unpublishedCommits: [
            ...state.unpublishedCommits,
            {
              path,
              commitOid,
              offset: event.offset,
              ...(event.source?.cause && {
                cause: { ...event.source.cause, parent: `${event.path}@${event.offset}` },
              }),
            },
          ],
        };
      }
      case "events.iterate.com/mind/worker-updated": {
        const { commits, generation } = event.payload;
        return {
          ...state,
          unpublishedCommits: state.unpublishedCommits.filter(({ offset }) => offset > generation),
          lastPublicationFactOffset: event.offset,
          published: { commits },
          publicationRefused: false,
        };
      }
      case "events.iterate.com/mind/worker-update-failed": {
        const { generation, unavailable, superseded } = event.payload;
        return {
          ...state,
          unpublishedCommits: unavailable
            ? state.unpublishedCommits
            : state.unpublishedCommits.filter(({ offset }) => offset !== generation),
          lastPublicationFactOffset: event.offset,
          publicationRefused: unavailable || superseded ? state.publicationRefused : true,
        };
      }
      default:
        return undefined;
    }
  }

  override processEvent({
    event,
    state,
    delivery,
    append,
    runInBackground,
  }: ProcessEventArgs<
    MindState,
    ConsumedEvent<typeof MindContract>,
    EmittedEventInput<typeof MindContract>
  >): undefined {
    this.#newestState = state;
    if (!delivery.caughtUp) return;
    if (event?.type === GRANT_REFRESH_DUE) {
      runInBackground(async () => {
        using itx = this.getItx();
        await itx.invoke(["itx", "builtins", "secrets", ["refreshGrants"]]);
      });
    }
    this.#unpublished = state.unpublishedCommits;
    this.#owedChanged?.();
    const publisher = this.publisher();
    if (state.configured && this.#nextOwed() && !this.#publishing) {
      this.#publishing = true;
      runInBackground(async () => {
        try {
          for (let owed = this.#nextOwed(); owed; owed = this.#nextOwed()) {
            const commit = owed;
            await runningUnder(commit.cause, async () => {
              const rerunWaits = [...PUBLICATION_RERUN_WAITS_MS];
              const stop = () => this.#unpublished.some(({ offset }) => offset > commit.offset);
              while (!(await this.#publish(commit, publisher)) && rerunWaits.length > 0) {
                if (!stop())
                  await new Promise<void>((resolve) => {
                    const over = () => {
                      clearTimeout(waited);
                      this.#owedChanged = undefined;
                      resolve();
                    };
                    const waited = setTimeout(over, rerunWaits[0]);
                    this.#owedChanged = () => stop() && over();
                  });
                rerunWaits.shift();
                if (stop()) break;
              }
            });
            this.#handledThrough = commit.offset;
          }
        } finally {
          this.#publishing = false;
        }
      });
    }
    if (!this.#ownRowMatched) {
      this.#ownRowMatched = true;
      runInBackground(() => this.#matchOwnRow());
    }
    if (state.creation?.status === "created") runInBackground(() => this.#armGrantRefresh());
    if (state.creation?.status === "failed") {
      const wait = CREATION_RETRY_WAITS_MS[this.#creationRetries];
      if (wait === undefined || this.#creationRetryWaits) return;
      this.#creationRetries += 1;
      this.#creationRetryWaits = true;
      runInBackground(async () => {
        try {
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
          await append({ type: "events.iterate.com/mind/create-requested", payload: {} });
        } finally {
          this.#creationRetryWaits = false;
        }
      });
      return;
    }
    if (state.creation?.status !== "requested" || this.#creating || !state.configured) return;
    const entryRepo = state.configured.repos.find((r) => r.path === state.configured!.entry.repo);
    const hasOrigin = Boolean(entryRepo?.origin);
    if (!state.published && (!hasOrigin || !publisher.bootstrapFromOrigins)) return;
    this.#creating = true;
    runInBackground(async () => {
      try {
        if (hasOrigin && publisher.bootstrapFromOrigins) {
          let bootstrap: BootstrapFromOriginsResult | null = null;
          if (!this.#newestState?.published) {
            bootstrap = await publisher.bootstrapFromOrigins(this.#newestState!.configured!);
            if (!bootstrap) return;
          }
          await this.#waitForConfigReposRow();
          await this.#makeMissingRepos(this.#newestState!, publisher, bootstrap);
        }
        const live = this.#newestState?.published;
        if (!live || isBootstrapCommits(live.commits)) return;
        await append(ingressToConfig());
        await append({
          type: "events.iterate.com/mind/created",
          payload: {},
          idempotencyKey: "mind/created",
        });
      } catch (error) {
        await append({
          type: "events.iterate.com/mind/create-failed",
          payload: { error: error instanceof Error ? error.message : String(error) },
        });
      } finally {
        this.#creating = false;
      }
    });
  }

  async #waitForConfigReposRow(): Promise<void> {
    const deadline = Date.now() + 30_000;
    let lastError: unknown;
    const check = async () => {
      using itx = this.getItx();
      await assertConfigReposRow((call) => itx.invoke(call));
    };
    while (Date.now() < deadline) {
      try {
        await check();
        return;
      } catch (error) {
        lastError = error;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    throw lastError ?? new Error("birth: published config did not install `itx.repos` at `/`");
  }

  async #waitForRealPublication(): Promise<void> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const pub = this.#newestState?.published;
      if (pub && !isBootstrapCommits(pub.commits)) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const pub = this.#newestState?.published;
    if (!pub || isBootstrapCommits(pub.commits))
      throw new Error("birth: first publication through `itx.repos` did not complete in time");
    const targetOffset = this.#newestState?.lastPublicationFactOffset ?? 0;
    if (targetOffset <= 0) return;
    const readSub = async () => {
      using itx = this.getItx();
      return (await itx.invoke([
        "itx",
        "builtins",
        "subscriptions",
        ["get", "config"],
      ])) as SubscriptionListEntry | null;
    };
    const subDeadline = Date.now() + 15_000;
    while (Date.now() < subDeadline) {
      try {
        const sub = await readSub();
        if ((sub?.cursor?.confirmedOffset ?? 0) >= targetOffset) return;
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async #makeMissingRepos(
    state: MindState,
    publisher: MindPublisher,
    bootstrap: BootstrapFromOriginsResult | null,
  ): Promise<void> {
    const call = async (expression: ItxExpression) => {
      using itx = this.getItx();
      return await itx.invoke(expression);
    };
    const egress = publisher.egressFetch;
    const originTips = bootstrap?.originTips ?? {};
    const make = async (path: string, origin: string | null, ref?: string) => {
      const cur = this.#newestState ?? state;
      if (!cur.repos[path] && !this.#repoMade.has(path)) {
        await call(["itx", "repos", ["create", path]]);
        this.#repoMade.add(path);
      }
      if (!origin || cur.repoTips[path] || this.#cloneTried.has(path)) return;
      this.#cloneTried.add(path);
      try {
        await call(repoCall(path, "setOrigin", origin));
        // no ref: the origin's release, as the first tree took it (birth-git.ts)
        const taken =
          ref ??
          originTips[path] ??
          (egress && (await fetchGitTip(origin, undefined, egress))) ??
          undefined;
        await call(
          repoCall(
            path,
            "pull",
            { remote: origin, ...(taken && { ref: taken }), overLeftover: true },
            ...(egress ? [egress] : []),
          ),
        );
      } catch (error) {
        this.#cloneTried.delete(path);
        throw error;
      }
    };
    const { repos, entry } = state.configured!;
    const entrySpec = repos.find(({ path }) => path === entry.repo);
    let packageJson: string | null;
    if (bootstrap) {
      packageJson = bootstrap.entryPackageJson;
    } else {
      if (entrySpec) await make(entrySpec.path, entrySpec.origin, entrySpec.ref);
      const raw = await call(repoCall(entry.repo, "readFile", "package.json"));
      packageJson = typeof raw === "string" ? raw : null;
    }
    const entryOrigin = entrySpec?.origin || null;
    const allSpecs: { path: string; origin: string | null; ref?: string }[] = [...repos];
    for (const { path, from } of reposNamedIn(packageJson))
      if (!allSpecs.some((repo) => repo.path === path))
        allSpecs.push({ path, origin: originBeside(entryOrigin, from) });
    // Pull the config and its imports together. Other pushes can start builds
    // that need the routes installed by the first real config publication.
    const imports = this.#newestState?.published?.commits ?? originTips;
    const pull = (spec: (typeof allSpecs)[number]) => make(spec.path, spec.origin, spec.ref);
    await Promise.all(allSpecs.filter(s => imports[s.path]).map(pull));
    await this.#waitForRealPublication();
    await Promise.all(allSpecs.filter(s => !imports[s.path]).map(pull));
  }

  async #matchOwnRow(): Promise<void> {
    try {
      using itx = this.getItx();
      await itx.invoke(["itx", "builtins", "processors", ["enable", "mind"]]);
    } catch (error) {
      this.#ownRowMatched = false;
      console.info({
        event: "mind.own-row-not-matched",
        namespace: "mind",
        message: "the root's own subscription row was not compared with the contract's event types",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #armGrantRefresh(): Promise<void> {
    if (Date.now() - this.#grantRefreshLookedAt < GRANT_REFRESH_LOOK_EVERY_MS) return;
    this.#grantRefreshLookedAt = Date.now();
    try {
      const call = async (...steps: ItxExpression) => {
        using itx = this.getItx();
        return await itx.invoke(["itx", "builtins", ...steps]);
      };
      if (await call("subscriptions", ["get", GRANT_REFRESH]))
        await call([
          "append",
          {
            type: "events.iterate.com/itx/subscription-configured",
            payload: { name: GRANT_REFRESH, target: null },
          },
        ]);
      const schedule = (await call("schedules", ["get", GRANT_REFRESH])) as ScheduledAppend | null;
      if (!schedule || schedule.failure) {
        await call("schedules", [
          "set",
          {
            key: GRANT_REFRESH,
            when: schedule?.when || { everyMs: GRANT_REFRESH_EVERY_MS },
            events: schedule?.events || [{ type: GRANT_REFRESH_DUE, payload: {} }],
          },
        ]);
        if (schedule?.failure)
          console.info({
            event: "mind.grant-refresh-schedule-set-again",
            namespace: "mind",
            message: "the schedule that refreshes the persons' grants was parked by a failed fire",
            error: schedule.failure.error,
            failedAtOffset: schedule.failure.offset,
          });
      }
    } catch (error) {
      this.#grantRefreshLookedAt = 0;
      console.info({
        event: "mind.grant-refresh-not-armed",
        namespace: "mind",
        message: "the root did not get the schedule that refreshes the persons' grants",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #nextOwed(): OwedCommit | undefined {
    return this.#unpublished.find(({ offset }) => offset > this.#handledThrough);
  }

  async #publish(commit: OwedCommit, publisher: MindPublisher): Promise<boolean> {
    const trigger = { path: commit.path, commitOid: commit.commitOid };
    const generation = commit.offset;
    const giveUpAt = Date.now() + PUBLICATION_BUDGET_MS;
    let lastFailure: unknown;
    for (const waitMs of PUBLICATION_ATTEMPT_WAITS_MS) {
      if (Date.now() + waitMs >= giveUpAt) break;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      let attempt: PublicationAttempt;
      let budget: ReturnType<typeof setTimeout> | undefined;
      try {
        attempt = await Promise.race([
          this.#attemptPublication(commit, publisher),
          new Promise<never>((_, reject) => {
            budget = setTimeout(
              () =>
                reject(
                  unavailableError(
                    "overloaded",
                    `publication ${generation} did not finish within ${PUBLICATION_BUDGET_MS} ms`,
                  ),
                ),
              giveUpAt - Date.now(),
            );
          }),
        ]);
      } catch (error) {
        if (!isPlatformFailureKind(failureKind(error))) throw error;
        lastFailure = error;
        continue;
      } finally {
        clearTimeout(budget);
      }
      if (attempt.kind === "behind") {
        lastFailure = new Error(attempt.error);
        continue;
      }
      if (attempt.kind === "refused") {
        await landOnce(publisher, {
          type: "events.iterate.com/mind/worker-update-failed",
          idempotencyKey: `mind/publication:${generation}`,
          payload: {
            trigger,
            generation,
            error: attempt.error,
            ...(attempt.superseded && { superseded: true }),
          },
        });
        return true;
      }
      const { tree, mainModule, manifest, missing } = attempt;
      const pointer = configPointer(
        { ...tree, entry: this.#newestState!.configured!.entry },
        mainModule,
        manifest,
      );
      const outcome = {
        type: "events.iterate.com/mind/worker-updated",
        idempotencyKey: `mind/publication:${generation}`,
        payload: {
          trigger,
          commits: tree.commits,
          generation,
          modules: manifest.modules,
          ...(missing.length > 0 && { missing }),
        },
      };
      let pointed = false;
      if (this.#newestState?.creation?.status === "requested")
        try {
          await publisher.appendAsPlatform(...pointer, ingressToConfig());
          pointed = true;
        } catch (error) {
          if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
        }
      if (!pointed) await landOnce(publisher, ...pointer);
      await landOnce(publisher, outcome);
      return true;
    }
    await publisher.appendAsPlatform({
      type: "events.iterate.com/mind/worker-update-failed",
      payload: {
        trigger,
        generation,
        error: lastFailure instanceof Error ? lastFailure.message : String(lastFailure),
        unavailable: true,
      },
    });
    return false;
  }

  async #attemptPublication(
    commit: OwedCommit,
    publisher: MindPublisher,
  ): Promise<PublicationAttempt> {
    const state = this.#newestState!;
    const generation = commit.offset;
    const newer = state.newestAsking;
    if (newer && newer.offset > generation)
      return {
        kind: "refused",
        superseded: true,
        error: `${newer.path} moved on to ${newer.commitOid} before this commit was published`,
      };
    try {
      const head = await publisher.head(commit.path);
      if (head !== commit.commitOid)
        return {
          kind: "behind",
          error: `main of ${commit.path} read ${head || "no commit (unborn)"}, not ${commit.commitOid}, and no newer commit of it is known`,
        };
      const { commits, mainModule, modules, missing } = await publisher.admitted({
        entry: state.configured!.entry,
        commit: { path: commit.path, commitOid: commit.commitOid },
        repos: Object.keys(state.repos),
      });
      return {
        kind: "admitted",
        tree: { commits, key: await sha256Hex(treeKeyOf(commits)) },
        mainModule,
        manifest: { generation, modules },
        missing,
      };
    } catch (error) {
      if (isPlatformFailureKind(failureKind(error))) throw error;
      return { kind: "refused", error: error instanceof Error ? error.message : String(error) };
    }
  }
}

async function landOnce(publisher: MindPublisher, ...events: StreamEventInput[]): Promise<void> {
  try {
    await publisher.appendAsPlatform(...events);
  } catch (error) {
    if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
  }
}
