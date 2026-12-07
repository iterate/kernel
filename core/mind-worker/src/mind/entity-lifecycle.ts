import { z } from "zod";
import { codedError } from "iterate/lib";
import {
  type ProcessEventArgs,
  type ProcessorContract,
  type ReduceArgs,
  StreamProcessor,
} from "iterate/stream/processor";
import type { ItxEntrypointScope } from "core-itx";

export const EntityCreationAndDeletionState = z.object({
  creation: z
    .object({
      status: z.enum(["requested", "created", "failed"]),
      offset: z.number().int().positive(),
    })
    .nullable()
    .default(null),
  deletion: z
    .object({
      status: z.enum(["requested", "deleted"]),
      offset: z.number().int().positive(),
    })
    .nullable()
    .default(null),
});
export type EntityCreationAndDeletionState = z.infer<typeof EntityCreationAndDeletionState>;

const NoPayload = z.object({});
const PathPayload = z.object({ path: z.string().min(1) });
const FailurePayload = z.object({ error: z.string() });

export function repoLifecycle() {
  return {
    slug: "repo" as const,
    stateSchema: EntityCreationAndDeletionState,
    events: {
      "events.iterate.com/repo/create-requested": {
        description: "Someone asked for this repo (`itx.repos.create(path)`).",
        payloadSchema: NoPayload,
      },
      "events.iterate.com/repo/created": {
        description: "The birth certificate: on the repo's path, and cross-posted to / for the mind catalog.",
        payloadSchema: PathPayload,
      },
      "events.iterate.com/repo/create-failed": {
        description: "What the creation attempt reported. Terminal until a new request.",
        payloadSchema: FailurePayload,
      },
      "events.iterate.com/repo/delete-requested": {
        description: "Legacy delete request (repos are archived via repo/archived).",
        payloadSchema: NoPayload,
      },
      "events.iterate.com/repo/deleted": {
        description: "Legacy death certificate: on the repo's path and /.",
        payloadSchema: PathPayload,
      },
    },
    consumes: [
      "events.iterate.com/repo/create-requested",
      "events.iterate.com/repo/created",
      "events.iterate.com/repo/create-failed",
      "events.iterate.com/repo/delete-requested",
      "events.iterate.com/repo/deleted",
    ] as const,
    emits: [
      "events.iterate.com/repo/created",
      "events.iterate.com/repo/create-failed",
      "events.iterate.com/repo/deleted",
    ] as const,
  };
}

export class EntityLifecycleProcessor<
  State extends EntityCreationAndDeletionState = EntityCreationAndDeletionState,
> extends StreamProcessor<State> {
  readonly contract: ProcessorContract<State>;
  private readonly getItx: () => ItxEntrypointScope & Disposable;
  private readonly path: () => string;
  private readonly provision?: (path: string) => Promise<unknown>;

  constructor(
    contract: ProcessorContract<State>,
    getItx: () => ItxEntrypointScope & Disposable,
    path: () => string,
    effects: { provision?: (path: string) => Promise<unknown> } = {},
  ) {
    super();
    this.contract = contract;
    this.getItx = getItx;
    this.path = path;
    this.provision = effects.provision;
  }

  #creating = false;

  override reduce({ state, event }: ReduceArgs<State>): State | undefined {
    switch (event.type) {
      case "events.iterate.com/repo/create-requested":
        return state.creation?.status === "created"
          ? undefined
          : { ...state, creation: { status: "requested", offset: event.offset } };
      case "events.iterate.com/repo/created":
        return { ...state, creation: { status: "created", offset: event.offset } };
      case "events.iterate.com/repo/create-failed":
        return state.creation?.status === "created"
          ? undefined
          : { ...state, creation: { status: "failed", offset: event.offset } };
      case "events.iterate.com/repo/deleted":
        return { ...state, deletion: { status: "deleted", offset: event.offset } };
      default:
        return undefined;
    }
  }

  override processEvent({
    state,
    delivery,
    append,
    runInBackground,
  }: ProcessEventArgs<State>): undefined {
    if (!delivery.caughtUp) return;
    if (state.creation?.status !== "requested" || this.#creating) return;
    this.#creating = true;
    runInBackground(async () => {
      try {
        const path = this.path();
        await this.provision?.(path);
        const certificate = {
          type: "events.iterate.com/repo/created",
          payload: { path },
          idempotencyKey: `repo/created:${path}`,
        };
        using itx = this.getItx();
        await itx.cd("/").append(certificate);
        await append(certificate);
      } catch (error) {
        await append({
          type: "events.iterate.com/repo/create-failed",
          payload: { error: error instanceof Error ? error.message : String(error) },
        });
      } finally {
        this.#creating = false;
      }
    });
  }
}

export function assertCreated(
  path: string,
  { creation, deletion }: EntityCreationAndDeletionState,
): void {
  if (deletion) throw new Error(`repo ${path}: deleted`);
  if (creation?.status !== "created")
    throw codedError("NOT_CREATED", `repo ${path}: not created — itx.repos.create(${JSON.stringify(path)}) first`, {
      path,
    });
}
