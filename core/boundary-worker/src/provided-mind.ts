import { DurableObject } from "cloudflare:workers";
import { RpcStub } from "capnweb";
import { codedError, errorCode } from "iterate/lib";
import { failureKind } from "iterate/platform-retry";
import type { Door, MindTarget } from "iterate/workers";
import { boundaryConfigOf } from "./config.ts";
import {
  type ApiSession,
  type ConnectStub,
  controlPlaneApiResponse,
  SESSION_ENDS,
} from "./control-plane-api.ts";
import type { DoorEnv } from "./env.ts";
import type { PlatformFact } from "./http.ts";
import { ProvidedDoor } from "./provided-door.ts";
import type { DoorProps } from "./rpc.ts";

const KEPT_FACTS_MAX = 100;
const KEPT_FACT_PREFIX = "kept-fact:";
const KEPT_FACTS_STATE = "kept-facts";
type KeptFactsState = { next: number; dropped: number };
type KeptFact = { path: string; fact: PlatformFact; happenedAt: string };

export const PROVIDED_MIND_DIAL_HEADER = "x-itx-provided-mind-dial";

type Link = { mind: RpcStub<MindTarget>; takeOver(): void };

export class ProvidedMind extends DurableObject<DoorEnv> {
  #link: Link | null = null;
  // Monotonic order ensures a slow earlier connect() never overwrites a newer link.
  #handIns = 0;
  #linkOrder = 0;
  #nextLink: { handedIn: Promise<void>; say(): void } | null = null;
  #draining = false;
  #drainAgain = false;

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.has(PROVIDED_MIND_DIAL_HEADER))
      return controlPlaneApiResponse(request, {
        auth: this.env.AUTH,
        telemetry: this.env.TELEMETRY,
        config: boundaryConfigOf(this.env),
        handIn: (session) => this.#handInOf(session),
      });
    const link = this.#link;
    if (!link) return notConnected();
    try {
      return await link.mind.fetch(request);
    } catch (error) {
      if (this.#link === link) throw error;
      return notConnected();
    }
  }

  async api(who: Parameters<MindTarget["api"]>[0]) {
    return await this.#mind().api(who);
  }

  async verifyTicketSession(token: string) {
    const mind = this.#mind() as unknown as MindTarget;
    return mind.verifyTicketSession ? await mind.verifyTicketSession(token) : null;
  }

  async verifyAnonymousSession(token: string) {
    const mind = this.#mind() as unknown as MindTarget;
    return mind.verifyAnonymousSession ? await mind.verifyAnonymousSession(token) : null;
  }

  async linked(after: number): Promise<void> {
    if (this.#link && this.#linkOrder > after) return;
    if (!this.#nextLink) {
      let say!: () => void;
      const handedIn = new Promise<void>((resolve) => (say = resolve));
      this.#nextLink = { handedIn, say };
    }
    await this.#nextLink.handedIn;
  }

  async append(...[path, events, fromAuth]: Parameters<MindTarget["append"]>) {
    await this.#mind().append(path, events, fromAuth);
  }

  async appendOrKeep(path: string, fact: PlatformFact) {
    const link = this.#link;
    if (link)
      try {
        await link.mind.append(path, [fact]);
        return void this.#drain();
      } catch (error) {
        if (this.#link === link && failureKind(error) === "refused") throw error;
      }
    this.#keep({ path, fact, happenedAt: new Date().toISOString() });
    if (this.#link && this.#link !== link) void this.#drain();
  }

  async arriveEmail(mail: Parameters<MindTarget["arriveEmail"]>[0]) {
    return await this.#mind().arriveEmail(mail);
  }

  async emailForwardRequest(wait: Parameters<MindTarget["emailForwardRequest"]>[0]) {
    return await this.#mind().emailForwardRequest(wait);
  }

  async runAct(held: Parameters<MindTarget["runAct"]>[0]) {
    await this.#mind().runAct(held);
  }

  #mind() {
    if (!this.#link)
      throw codedError("UNAVAILABLE", "This mind runs elsewhere and is not connected right now.", {
        kind: "disconnected",
        retryAfterMs: 10_000,
        linkOrder: this.#linkOrder,
      });
    return this.#link.mind;
  }

  #keep(kept: KeptFact) {
    const kv = this.ctx.storage.kv;
    const state = kv.get<KeptFactsState>(KEPT_FACTS_STATE) ?? { next: 0, dropped: 0 };
    kv.put(`${KEPT_FACT_PREFIX}${String(state.next).padStart(12, "0")}`, kept);
    state.next += 1;
    const keys = [...kv.list({ prefix: KEPT_FACT_PREFIX })].map(([key]) => key);
    for (const key of keys.slice(0, Math.max(0, keys.length - KEPT_FACTS_MAX))) {
      const oldest = kv.get<KeptFact>(key);
      kv.delete(key);
      state.dropped += 1;
      console.error({
        event: "boundary.kept-fact-dropped",
        message: `more than ${KEPT_FACTS_MAX} facts wait for the mind: the oldest is dropped`,
        path: oldest?.path,
        type: oldest?.fact.type,
        idempotencyKey: oldest?.fact.idempotencyKey,
      });
    }
    kv.put(KEPT_FACTS_STATE, state);
    console.info({
      event: "boundary.mind-fact-kept",
      path: kept.path,
      type: kept.fact.type,
      idempotencyKey: kept.fact.idempotencyKey,
      kept: Math.min(keys.length, KEPT_FACTS_MAX),
    });
  }

  async #drain() {
    if (this.#draining) return void (this.#drainAgain = true);
    this.#draining = true;
    do {
      this.#drainAgain = false;
      await this.#appendEachKept().catch((error: unknown) =>
        console.error({ event: "boundary.kept-facts-not-appended", error: String(error) }),
      );
    } while (this.#drainAgain);
    this.#draining = false;
  }

  async #appendEachKept() {
    const kv = this.ctx.storage.kv;
    for (;;) {
      const link = this.#link;
      const [key, kept] = [...kv.list<KeptFact>({ prefix: KEPT_FACT_PREFIX, limit: 1 })][0] ?? [];
      if (!link || !key || !kept) return;
      const { dropped } = kv.get<KeptFactsState>(KEPT_FACTS_STATE)!;
      const recordedLate = {
        happenedAt: kept.happenedAt,
        ...(dropped > 0 && { droppedBefore: dropped }),
      };
      try {
        await link.mind.append(kept.path, [
          { ...kept.fact, payload: { ...kept.fact.payload, recordedLate } },
        ]);
        if (dropped > 0) {
          const state = kv.get<KeptFactsState>(KEPT_FACTS_STATE)!;
          kv.put(KEPT_FACTS_STATE, { ...state, dropped: state.dropped - dropped });
        }
      } catch (error) {
        if (this.#link !== link || failureKind(error) !== "refused")
          throw new Error(`${kept.fact.idempotencyKey}: ${String(error)}`);
        const reachedBefore = errorCode(error) === "IDEMPOTENCY_CONFLICT";
        console[reachedBefore ? "info" : "error"]({
          event: reachedBefore ? "boundary.kept-fact-reached-before" : "boundary.kept-fact-refused",
          path: kept.path,
          type: kept.fact.type,
          idempotencyKey: kept.fact.idempotencyKey,
          ...(!reachedBefore && { appendError: String(error) }),
        });
      }
      kv.delete(key);
    }
  }

  #handInOf(session: ApiSession) {
    let linked: Link | null = null;
    session.onEnd((why, detail) => {
      if (linked && this.#link === linked) this.#link = null;
      console.info({
        event: "boundary.mind-link-ended",
        why: why || "the socket closed",
        hadHandedIn: Boolean(linked),
        ...(detail !== undefined && { detail: String(detail) }),
      });
      linked?.mind[Symbol.dispose]();
    });
    const exports = this.ctx.exports as unknown as {
      Door: (options: { props: DoorProps }) => object;
    };
    const door = new ProvidedDoor(exports.Door({ props: { provided: true } }), () =>
      session.isOpen(),
    ) as unknown as Door;
    let handedIn = false;
    return async (connect: ConnectStub) => {
      if (handedIn) throw codedError("INVALID_INPUT", "this session handed in its mind already");
      handedIn = true;
      const order = (this.#handIns += 1);
      const answer: unknown = await connect(door);
      if (!(answer instanceof RpcStub)) {
        (answer as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
        throw codedError(
          "INVALID_INPUT",
          "connect answers the mind, an RpcTarget with fetch, api, append, runAct, arriveEmail and emailForwardRequest",
        );
      }
      const mind = answer as RpcStub<MindTarget>;
      mind.onRpcBroken((error) => session.end("broken", error));
      if (!session.isOpen()) return mind[Symbol.dispose]();
      if (order < this.#linkOrder) {
        mind[Symbol.dispose]();
        session.end("takenOver");
        throw codedError("UNAVAILABLE", SESSION_ENDS.takenOver.reason);
      }
      linked = { mind, takeOver: () => session.end("takenOver") };
      const older = this.#link;
      this.#link = linked;
      this.#linkOrder = order;
      console.info({ event: "boundary.mind-link-opened", replaced: Boolean(older) });
      older?.takeOver();
      this.#nextLink?.say();
      this.#nextLink = null;
      void this.#drain();
    };
  }
}

function notConnected() {
  console.info({ event: "boundary.mind-not-connected" });
  return new Response("This mind runs elsewhere and is not connected right now.\n", {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "10" },
  });
}
