import * as v from "valibot";
import type { ContextActivity } from "iterate/api";
import { failureKind } from "iterate/platform-retry";
import type { Metrics } from "../metrics.ts";

export const AWAKE_CONTEXT_PATH = "/awake";
export const AWAKE_WEBSOCKET_HEADER = "x-itx-awake";
const AWAKE_WEBSOCKET_TAG = "awake";

export const AWAKE_QUIET_MS = 1_000;
export const AWAKE_MAX_HOLD_MS = 5 * 60_000;
export const AWAKE_SUMMARY_EVERY_MS = 15_000;
export const AWAKE_ACTIVITY_DEBOUNCE_MS = 100;
export const AWAKE_REDIAL_AFTER_MS = 10_000;
export const AWAKE_SUMMARY_KEPT = "kept";
export const AWAKE_SUMMARY_REFUSED = "refused";
export const AWAKE_SUMMARY_FAILED = "failed";
export const AWAKE_ANSWER_WAIT_MS = 3_000;
export const AWAKE_RECOVER_AFTER_MS = AWAKE_MAX_HOLD_MS + 60_000;
export const AWAKE_SAY_AGAIN_AFTER_MS = 30_000;
export const AWAKE_SAY_AGAIN_TRIES = 8;

export type AwakeContext = {
  path: string;
  since: number;
  updatedAt?: number;
  activities?: ContextActivity[];
};

export type AwakeContextState = {
  since: number;
  activities?: ContextActivity[];
};

export function acceptAwakeWebSocket(
  ctx: Pick<DurableObjectState, "acceptWebSocket">,
  ownPath: string,
  request: Request,
): Response | null {
  const header = request.headers.get(AWAKE_WEBSOCKET_HEADER);
  // oxlint-disable-next-line iterate/simple-truthiness-check -- an absent header (null) means "not this request"; a present and empty one is a malformed dial, refused below
  if (header === null) return null;
  if (ownPath !== AWAKE_CONTEXT_PATH)
    return new Response(`only ${AWAKE_CONTEXT_PATH} accepts an awake socket\n`, { status: 404 });
  let path: string;
  try {
    path = decodeURIComponent(header);
  } catch {
    path = "";
  }
  if (!path.startsWith("/"))
    return new Response(`malformed ${AWAKE_WEBSOCKET_HEADER} header\n`, { status: 400 });
  const pair = new WebSocketPair();
  try {
    ctx.acceptWebSocket(pair[1], [AWAKE_WEBSOCKET_TAG]);
  } catch (error) {
    return new Response(`${error instanceof Error ? error.message : String(error)}\n`, {
      status: 503,
    });
  }
  pair[1].serializeAttachment({ path, since: Date.now() } satisfies AwakeContext);
  return new Response(null, { status: 101, webSocket: pair[0] });
}

export function isAwakeWebSocket(ctx: Pick<DurableObjectState, "getTags">, ws: WebSocket): boolean {
  return ctx.getTags(ws).includes(AWAKE_WEBSOCKET_TAG);
}

export function awakeContextOf(ws: WebSocket): AwakeContext {
  return ws.deserializeAttachment() as AwakeContext;
}

export function setAwakeActivities(
  ws: Pick<WebSocket, "deserializeAttachment" | "serializeAttachment">,
  activities: ContextActivity[] | undefined,
): void {
  const current = ws.deserializeAttachment() as AwakeContext;
  const next: AwakeContext = {
    path: current.path,
    since: current.since,
    updatedAt: Date.now(),
    ...(activities && activities.length > 0 && { activities }),
  };
  ws.serializeAttachment(next);
}

export function awakeContexts(
  ctx: Pick<DurableObjectState, "getWebSockets">,
  except?: WebSocket,
): Map<string, AwakeContextState> {
  const byPath = new Map<string, AwakeContextState & { updatedAt: number }>();
  for (const ws of ctx.getWebSockets(AWAKE_WEBSOCKET_TAG)) {
    if (ws === except || ws.readyState !== WebSocket.OPEN) continue;
    const { path, since, updatedAt, activities } = awakeContextOf(ws);
    const rank = updatedAt ?? since;
    const prior = byPath.get(path);
    if (!prior) {
      byPath.set(path, {
        since,
        updatedAt: rank,
        ...(activities && activities.length > 0 && { activities }),
      });
      continue;
    }
    const newer = rank >= prior.updatedAt;
    const chosenActivities = newer ? activities : prior.activities;
    byPath.set(path, {
      since: Math.min(since, prior.since),
      updatedAt: Math.max(rank, prior.updatedAt),
      ...(chosenActivities && chosenActivities.length > 0 && { activities: chosenActivities }),
    });
  }
  const states = new Map<string, AwakeContextState>();
  for (const [path, { since, activities }] of byPath) {
    states.set(path, activities ? { since, activities } : { since });
  }
  return states;
}

export function decideAwakeSocket(input: {
  now: number;
  lastEntryAt: number;
  busy: boolean;
}): { action: "close" } | { action: "hold"; recheckInMs: number } {
  const sinceEntry = input.now - input.lastEntryAt;
  if (sinceEntry >= AWAKE_MAX_HOLD_MS) return { action: "close" };
  if (input.busy) return { action: "hold", recheckInMs: AWAKE_QUIET_MS };
  if (sinceEntry < AWAKE_QUIET_MS)
    return { action: "hold", recheckInMs: AWAKE_QUIET_MS - sinceEntry };
  return { action: "close" };
}

type AwakeDialedSocket = Pick<WebSocket, "accept" | "close" | "addEventListener" | "send">;

const UnansweredTries = v.object({
  tries: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  at: v.pipe(v.number(), v.finite()),
});

type AwakeSocketDeps = {
  path: string;
  dial: () => Promise<{ status: number; webSocket?: AwakeDialedSocket | null }>;
  busy: () => boolean;
  summary?: () => string;
  through?: () => number;
  recoveryChanged?: () => void;
  unanswered?: { count(): number; set(count: number): void };
  measure?: Metrics;
};

export class AwakeSocket {
  readonly #deps: AwakeSocketDeps;
  #socket: AwakeDialedSocket | undefined;
  #dialing = false;
  #noDialBefore = 0;
  #lastEntryAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #activityTimer: ReturnType<typeof setTimeout> | undefined;
  #activityDirty = false;
  #sentSummary: string | undefined;
  #sentSummaryAt = 0;
  #unchanged?: { until: number; through?: number; skipped: number };
  #unanswered = 0;
  #answerWait: ReturnType<typeof setTimeout> | undefined;
  #sayAgain = false;
  #recoverAt: number | undefined;
  #counted = false;
  #triesInMemory = 0;
  #retired = false;

  constructor(deps: AwakeSocketDeps) {
    this.#deps = deps;
  }

  entered(): void {
    if (this.#retired || this.#deps.path === AWAKE_CONTEXT_PATH) return;
    const now = Date.now();
    this.#lastEntryAt = now;
    this.#stopAnswerWait();
    if (this.#recoverAt === undefined || this.#recoverAt <= now)
      this.#recoverBy(now + AWAKE_RECOVER_AFTER_MS);
    this.#open();
    if (this.#timer === undefined) this.#recheckIn(AWAKE_QUIET_MS);
  }

  recoverAt(): number | null {
    return this.#recoverAt ?? null;
  }

  recover(now: number): boolean {
    if (this.#retired || this.#deps.path === AWAKE_CONTEXT_PATH) return false;
    const neverEntered = this.#lastEntryAt === 0;
    if (!neverEntered && (this.#recoverAt === undefined || this.#recoverAt > now)) return false;
    if (this.#timer !== undefined) {
      this.#recoverBy(now + AWAKE_RECOVER_AFTER_MS);
      return false;
    }
    this.#counted = true;
    this.entered();
    return true;
  }

  activityChanged(): void {
    if (this.#deps.path === AWAKE_CONTEXT_PATH || this.#timer === undefined) return;
    this.#activityDirty = true;
    if (this.#activityTimer !== undefined) return;
    this.#activityTimer = setTimeout(() => {
      this.#activityTimer = undefined;
      if (this.#timer === undefined) return;
      if (this.#socket) {
        this.#activityDirty = false;
        this.#sendSummary();
      }
    }, AWAKE_ACTIVITY_DEBOUNCE_MS);
  }

  #recoverBy(at: number | undefined): void {
    if (this.#retired || at === this.#recoverAt) return;
    this.#recoverAt = at;
    this.#deps.recoveryChanged?.();
  }

  #recheckIn(ms: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const decision = decideAwakeSocket({
        now: Date.now(),
        lastEntryAt: this.#lastEntryAt,
        busy: this.#deps.busy(),
      });
      if (decision.action === "close") return this.#close();
      this.#open();
      if (this.#activityDirty || this.#summaryDue(Date.now())) {
        this.#activityDirty = false;
        this.#sendSummary();
      }
      if (!this.#retired) this.#recheckIn(decision.recheckInMs);
    }, ms);
  }

  #summaryDue(now: number): boolean {
    if (now - this.#sentSummaryAt < AWAKE_SUMMARY_EVERY_MS) return false;
    // Once a comparison finds no changes, the last send stays in the past.
    // Check the in-memory head on quiet ticks instead of reading storage
    // every second. Activity notifications and the final send bypass this.
    const stable = this.#unchanged;
    if (!stable || this.#sayAgain || now >= stable.until) return true;
    if (stable.through !== this.#deps.through?.()) return true;
    stable.skipped++;
    return false;
  }

  #open(): void {
    if (this.#socket || this.#dialing || Date.now() < this.#noDialBefore) return;
    this.#dialing = true;
    this.#deps
      .dial()
      .then((response) => {
        const socket = response.webSocket;
        if (response.status !== 101 || !socket)
          throw new Error(`the dial was answered ${response.status}`);
        socket.accept();
        this.#socket = socket;
        // The first send can itself need a new connection, even if this
        // response arrived after the quiet timer already fired.
        this.#dialing = false;
        this.#unanswered = 0;
        const gone = () => {
          if (this.#socket !== socket) return;
          this.#socket = undefined;
          if (this.#unanswered === 0) return;
          this.#unanswered = 0;
          this.#sentSummary = undefined;
          this.#sayAgain = true;
          if (this.#answerWait === undefined) return;
          this.#stopAnswerWait();
          this.#wentQuietUnanswered("its socket closed before the answer");
        };
        socket.addEventListener("close", gone);
        socket.addEventListener("error", gone);
        socket.addEventListener("message", (event: { data?: unknown }) => {
          if (this.#socket !== socket || this.#unanswered === 0) return;
          this.#unanswered -= 1;
          if (event?.data === AWAKE_SUMMARY_FAILED) {
            this.#sentSummary = undefined;
            this.#sayAgain = true;
          }
          if (this.#unanswered === 0 && this.#answerWait !== undefined) this.#quietSettled();
        });
        if (this.#timer === undefined) return this.#close();
        if (this.#sayAgain || (this.#activityDirty && this.#activityTimer === undefined)) {
          this.#activityDirty = false;
          this.#sendSummary();
        }
      })
      .catch((error: unknown) => {
        this.#dialing = false;
        this.#noDialBefore = Date.now() + AWAKE_REDIAL_AFTER_MS;
        console.info({
          event: "context.awake-dial-failed",
          path: this.#deps.path,
          message: error instanceof Error ? error.message : String(error),
        });
        if (this.#timer === undefined && this.#answerWait === undefined)
          this.#wentQuietUnanswered("its dial failed");
      });
  }

  // An in-flight request can outlive its local storage. The successor now
  // owns recovery. Never infer that from a failure of the remote socket.
  #local<T>(operation: "summary" | "count" | "set", readOrWrite: () => T): T | undefined {
    try {
      return readOrWrite();
    } catch (error) {
      if (failureKind(error) !== "deploy-reset") throw error;
      this.#retired = true;
      this.#recoverAt = undefined;
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      if (this.#activityTimer !== undefined) clearTimeout(this.#activityTimer);
      this.#timer = undefined;
      this.#activityTimer = undefined;
      this.#stopAnswerWait();
      this.#closeSocket();
      this.#deps.measure?.("context.awake_retired", 1, operation);
    }
  }

  #sendSummary(): void {
    if (!this.#socket || !this.#deps.summary) return;
    if (this.#unchanged?.skipped)
      this.#deps.measure?.("context.awake_checks_skipped", this.#unchanged.skipped);
    this.#unchanged = undefined;
    try {
      const summary = this.#local("summary", this.#deps.summary);
      if (summary === undefined) return;
      if (summary === this.#sentSummary) {
        this.#unchanged = {
          until: Date.now() + AWAKE_SUMMARY_EVERY_MS,
          through: this.#deps.through?.(),
          skipped: 0,
        };
        return;
      }
      this.#socket.send(summary);
      this.#sentSummary = summary;
      this.#sentSummaryAt = Date.now();
      this.#sayAgain = false;
      this.#unanswered += 1;
    } catch (error) {
      const retrying = this.#sayAgain;
      this.#sayAgain = true;
      // #local consumed any reset of our own storage. A reset on send
      // needs one fresh connection. Back off if that one fails too.
      if (failureKind(error) === "deploy-reset") {
        this.#sentSummary = undefined;
        this.#closeSocket();
        this.#deps.measure?.("context.awake_peer_reset", 1);
        if (retrying) this.#noDialBefore = Date.now() + AWAKE_REDIAL_AFTER_MS;
        else this.#open();
        return;
      }
      console.info({
        event: "context.awake-summary-failed",
        path: this.#deps.path,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  #close(): void {
    if (this.#activityTimer !== undefined) {
      clearTimeout(this.#activityTimer);
      this.#activityTimer = undefined;
    }
    this.#activityDirty = false;
    if (!this.#deps.summary) return this.#closeAnswered();
    this.#sendSummary();
    if (this.#retired) return;
    if (!this.#socket) {
      if (!this.#dialing) this.#wentQuietUnanswered("it had no socket");
      return;
    }
    if (this.#unanswered === 0) return this.#quietSettled();
    this.#answerWait = setTimeout(() => {
      this.#answerWait = undefined;
      this.#closeSocket();
      this.#wentQuietUnanswered("the catalog did not answer in time");
    }, AWAKE_ANSWER_WAIT_MS);
  }

  #quietSettled(): void {
    if (!this.#sayAgain) return this.#closeAnswered();
    this.#stopAnswerWait();
    this.#closeSocket();
    this.#wentQuietUnanswered("its last summary could not be made or sent, or was not kept");
  }

  #stopAnswerWait(): void {
    if (this.#answerWait === undefined) return;
    clearTimeout(this.#answerWait);
    this.#answerWait = undefined;
  }

  #closeSocket(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#unanswered = 0;
    try {
      socket?.close(1000, "quiet");
    } catch {
      // already closing
    }
  }

  #closeAnswered(): void {
    this.#stopAnswerWait();
    this.#closeSocket();
    if (this.#counted) {
      this.#counted = false;
      this.#triesInMemory = 0;
      this.#local("set", () => this.#deps.unanswered?.set(0));
    }
    this.#recoverBy(undefined);
  }

  #wentQuietUnanswered(why: string): void {
    this.#sentSummary = undefined;
    const tries = this.#local("count", () => (this.#deps.unanswered?.count() ?? this.#triesInMemory) + 1);
    if (tries === undefined) return;
    const gaveUp = tries > AWAKE_SAY_AGAIN_TRIES;
    this.#counted = !gaveUp;
    this.#triesInMemory = gaveUp ? 0 : tries;
    this.#local("set", () => this.#deps.unanswered?.set(this.#triesInMemory));
    if (this.#retired) return;
    if (gaveUp) {
      console.warn({
        event: "context.awake-summary-gave-up",
        path: this.#deps.path,
        message: `the catalog did not answer this context's summary ${AWAKE_SAY_AGAIN_TRIES} times in a row: its row stays as it is until the context next has work`,
        why,
      });
      return this.#recoverBy(undefined);
    }
    console.info({ event: "context.awake-summary-unanswered", path: this.#deps.path, why, tries });
    this.#recoverBy(
      Date.now() + Math.min(AWAKE_SAY_AGAIN_AFTER_MS * 2 ** (tries - 1), 30 * 60_000),
    );
  }
}

export function unansweredSummaryTries(
  kv: Pick<SyncKvStorage, "get" | "put" | "delete">,
): NonNullable<AwakeSocketDeps["unanswered"]> {
  return {
    count: () => {
      const keptResult = v.safeParse(UnansweredTries, kv.get("awake-summary-unanswered"));
      const kept = keptResult.success ? keptResult.output : undefined;
      return kept && Date.now() - kept.at < 60 * 60_000 ? kept.tries : 0;
    },
    set: (tries) => {
      if (tries > 0) kv.put("awake-summary-unanswered", { tries, at: Date.now() });
      else kv.delete("awake-summary-unanswered");
    },
  };
}
