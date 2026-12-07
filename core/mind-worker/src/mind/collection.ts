import { RpcTarget } from "cloudflare:workers";
import { z } from "zod";
import { codedError, errorCode, resolveContextPath } from "iterate/lib";
import type { StreamEvent } from "iterate/stream/processor";
import type { ItxEntrypointScope } from "core-itx";
import type { MindState } from "./contract.ts";
import type { RepoState } from "../repo/contract.ts";
import type { EntityCreationAndDeletionState } from "./entity-lifecycle.ts";

const TERMINAL_WAIT_MS = 30_000;
// WORKAROUND: Cloudflare may replace a DO under an in-flight call so new appends miss old waiters.
const TERMINAL_WAIT_SLICE_MS = 5_000;

export class RepoCollectionRpcTarget extends RpcTarget {
  private readonly getItx: () => ItxEntrypointScope & Disposable;
  private readonly catalog: () => Promise<MindState>;

  constructor(getItx: () => ItxEntrypointScope & Disposable, catalog: () => Promise<MindState>) {
    super();
    this.getItx = getItx;
    this.catalog = catalog;
  }

  async #state(context: { invoke(steps: (string | unknown[])[]): unknown }) {
    const snapshot = await context.invoke(["itx", "facets", ["get", "repo"], ["snapshot"]]);
    return (snapshot as { state: EntityCreationAndDeletionState & Partial<RepoState> }).state;
  }

  async #certifyRepo(
    context: { append(...events: object[]): unknown },
    fact: "archived" | "restored",
    path: string,
    after: number,
  ): Promise<void> {
    const certificate = {
      type: `events.iterate.com/repo/${fact}`,
      payload: { path },
      idempotencyKey: `repo/${fact}:${path}:${after}`,
    };
    using itx = this.getItx();
    await itx.cd("/").append(certificate);
    await context.append(certificate);
  }

  async #terminalFact(
    context: { waitForEvent(filter: object): unknown },
    path: string,
    types: string[],
    afterOffset: number,
  ): Promise<StreamEvent> {
    const started = Date.now();
    let after = afterOffset;
    let timedOut = 0;
    for (;;) {
      const remainingMs = started + TERMINAL_WAIT_MS - Date.now();
      if (remainingMs <= 0)
        throw codedError(
          "WAIT_TIMEOUT",
          `repo ${path}: no ${types.join(" or ")} after offset ${afterOffset} within ${TERMINAL_WAIT_MS}ms`,
        );
      let event: StreamEvent;
      try {
        event = (await context.waitForEvent({
          type: [...types, "events.iterate.com/itx/woken"],
          afterOffset: after,
          timeoutMs: Math.min(TERMINAL_WAIT_SLICE_MS, remainingMs),
        })) as StreamEvent;
      } catch (error) {
        if (errorCode(error) !== "WAIT_TIMEOUT") throw error;
        timedOut += 1;
        continue;
      }
      if (event.type !== "events.iterate.com/itx/woken") return event;
      if (timedOut > 0)
        console.warn({
          event: "iterate-context.platform-failure-wait-moved",
          namespace: "iterate-context",
          path,
          types: types.join(","),
          waitedMs: Date.now() - started,
          slicesTimedOut: timedOut,
          incarnation: Number(event.payload?.incarnation),
          cause: String(event.payload?.cause),
        });
      after = event.offset;
    }
  }

  async list(): Promise<{ path: string; createdAt: string }[]> {
    return Object.entries((await this.catalog()).repos).map(([path, row]) => ({ path, ...row }));
  }

  async create(path: string, options: { creator: string }): Promise<{ path: string }> {
    const parsed = z.object({ creator: z.string().startsWith("/") }).safeParse(options);
    if (!parsed.success)
      throw codedError(
        "INVALID_INPUT",
        `repos.create(${JSON.stringify(path)}): the creator must be an absolute context path`,
      );
    const creator = resolveContextPath("/", parsed.data.creator);
    using itx = this.getItx();
    const context = itx.cd(path);
    const state = await this.#state(context);
    if (state.deletion) throw new Error(`repo ${path}: deleted — not re-creatable`);
    if (state.creation?.status === "created") {
      if (state.archived) await this.#certifyRepo(context, "restored", path, state.archived.offset);
      return { path };
    }
    let requestedAtOffset: number;
    if (state.creation?.status === "requested") requestedAtOffset = state.creation.offset;
    else {
      await context.processors.enable("repo");
      const link = {
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: {
          match: "itx",
          target: ["itx", "builtins", ["cd", creator]],
          description: "everything this context does not claim, its creator answers",
        },
        idempotencyKey: `itx@${creator}`,
      };
      const request = {
        type: "events.iterate.com/repo/create-requested",
        payload: {},
        idempotencyKey: `repo/create-requested:${path}:${state.creation?.offset ?? 0}`,
      };
      const appended = (await context.append(
        ...(creator === path ? [request] : [link, request]),
      )) as unknown as StreamEvent[];
      requestedAtOffset = appended.at(-1)!.offset;
    }
    const settled = await this.#terminalFact(
      context,
      path,
      ["events.iterate.com/repo/created", "events.iterate.com/repo/create-failed"],
      requestedAtOffset,
    );
    if (settled.type === "events.iterate.com/repo/create-failed")
      throw new Error(`repo ${path}: creation failed — ${String(settled.payload?.error)}`);
    return { path };
  }

  async delete(path: string): Promise<{ path: string }> {
    using itx = this.getItx();
    const context = itx.cd(path);
    const state = await this.#state(context);
    if (state.deletion) {
      const rows = (await context.processors.list()) as unknown as { name: string }[];
      if (rows.some((row) => row.name === "repo")) await context.processors.disable("repo");
      return { path };
    }
    if (state.creation?.status !== "created")
      throw codedError("NOT_CREATED", `repo ${path}: not created — nothing to archive`, { path });
    if (!state.archived) await this.#certifyRepo(context, "archived", path, state.restoredAt ?? 0);
    return { path };
  }
}
