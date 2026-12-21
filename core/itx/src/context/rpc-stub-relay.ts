// The client's stub lives in this stateless relay, never in the Durable Object, or the DO could not
// hibernate while a client is connected. The DO pages the relay, which lends a fresh leg per page.
import * as cloudflareWorkers from "cloudflare:workers";
import { RpcTarget as WorkersRpcTarget } from "cloudflare:workers";
import { failureKind, RELAY_BURST, retryPlatformFailures } from "iterate/platform-retry";
import type { GadgetPresentation, LendEnd } from "iterate/api";
import { codedError, errorCode, ITX_SILENCE } from "iterate/lib";
import type { StreamEventInput } from "iterate/stream/processor";
import { itxExpressionStepName, type ItxExpression, walkStepsOnRpcStub } from "iterate/expression";
import {
  formatTraceparent,
  requestWithTraceparent,
  sanitizeRemoteFrames,
  unwrapRemoteFrames,
} from "../handoff.ts";
import type { IterateContextDurableObject } from "../iterate-context-durable-object.ts";
import type { SessionLendEnd, SessionPeer } from "../session.ts";
import { dialRpcStubFetch, type LentFetchHolder } from "./fetch-upgrade.ts";
import { redial } from "./redial.ts";
import {
  disposeRpcStub,
  type LenderStamp,
  type RpcStubPagerAttachRequest,
  RPC_STUB_PAGER_HEAD_OFFSET_HEADER,
  RPC_STUB_PAGER_KEEPALIVE_REQUEST,
  RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
  RPC_STUB_PAGER_WEBSOCKET_HEADER,
  RPC_STUB_REGISTRATION_HEADER,
  RPC_STUB_END_HEADER,
  isRegisteredLend,
} from "./rpc-stubs.ts";

const RPC_STUB_PAGER_REDIAL_DEADLINE_MS = 60_000;

export type IterateContextDurableObjectStub = DurableObjectStub<IterateContextDurableObject>;

export type ClientRpcStub = { dup(): ClientRpcStub; [k: string]: unknown };

class LentRpcStub extends WorkersRpcTarget {
  #clientRpcStub: ClientRpcStub;
  #rpcStubKey: string;
  // Shared by every page of one pager, because capnweb has no `offRpcBroken`. Set before the dup is
  // disposed, and capnweb fires onRpcBroken before rejecting, so a caught call sees the reason.
  #lendEnded: { reason: LendEnd | null };
  #durableObjectStub: () => IterateContextDurableObjectStub;
  #throughHolder: ThroughHolder | undefined;
  #sessionPeer: (() => SessionPeer | undefined) | undefined;
  constructor(
    clientRpcStub: ClientRpcStub,
    rpcStubKey: string,
    lendEnded: { reason: LendEnd | null },
    durableObjectStub: () => IterateContextDurableObjectStub,
    throughHolder: ThroughHolder | undefined,
    sessionPeer: (() => SessionPeer | undefined) | undefined,
  ) {
    super();
    this.#clientRpcStub = clientRpcStub;
    this.#rpcStubKey = rpcStubKey;
    this.#lendEnded = lendEnded;
    this.#durableObjectStub = durableObjectStub;
    this.#throughHolder = throughHolder;
    this.#sessionPeer = sessionPeer;
  }

  #recodeIfLendEnded(e: unknown, what: string): never {
    if (this.#lendEnded.reason)
      throw codedError("RPC_STUB_OFFLINE", `the lent rpc stub ended (${this.#lendEnded.reason}) ${what}`);
    throw e;
  }

  async fetch(
    upgradeId: string,
    itxExpressionSteps: ItxExpression,
    request: Request,
  ): Promise<unknown> {
    return await withRemoteSpan(
      "fetch",
      this.#rpcStubKey,
      itxExpressionSteps,
      async (spanTraceparent) => {
        try {
          const forwardedRequest = requestWithTraceparent(request, spanTraceparent);
          return await whileClientAnswers(
            this.#clientRpcStub,
            this.#rpcStubKey,
            async () => {
              const through = this.#throughHolder;
              if (through)
                return await through.holder.fetch(
                  upgradeId,
                  itxExpressionSteps,
                  forwardedRequest,
                  through.context,
                );
              const receiver = (await walkStepsOnRpcStub(
                this.#clientRpcStub,
                itxExpressionSteps,
              )) as {
                fetch(r: Request): Promise<unknown>;
              };
              return await dialRpcStubFetch(
                (r) => receiver.fetch(r),
                forwardedRequest,
                upgradeId,
                this.#durableObjectStub,
              );
            },
            this.#sessionPeer?.(),
          );
        } catch (e) {
          this.#recodeIfLendEnded(e, "mid-fetch");
        }
      },
    );
  }

  async invoke(itxExpressionSteps: ItxExpression): Promise<unknown> {
    return await withRemoteSpan("rpc", this.#rpcStubKey, itxExpressionSteps, async (_tp, span) => {
      try {
        const raw = await whileClientAnswers(
          this.#clientRpcStub,
          this.#rpcStubKey,
          () => walkStepsOnRpcStub(this.#clientRpcStub, itxExpressionSteps),
          this.#sessionPeer?.(),
        );
        const envelope = unwrapRemoteFrames(raw);
        if (envelope) {
          const summary = sanitizeRemoteFrames(envelope.frames);
          span?.setAttributes({
            "remote.frames": summary.frames.length,
            "remote.busy_ms": summary.busyMs,
            "remote.dropped": summary.dropped,
          });
          for (const frame of summary.frames) {
            console.log({
              event: "remote.frame",
              remote_actor: this.#rpcStubKey,
              ...frame,
            });
          }
          return envelope.result;
        }
        return raw;
      } catch (e) {
        this.#recodeIfLendEnded(e, "mid-invoke");
      }
    });
  }
}

// Record outcome in attributes, never recordException (offline lends are normal, not Worker errors).
export async function withRemoteSpan<T>(
  kind: "rpc" | "fetch",
  rpcStubKey: string,
  steps: ItxExpression,
  fn: (traceparent: string | undefined, span: Span | undefined) => Promise<T>,
  tracing: Pick<Tracing, "enterSpan"> | undefined = cloudflareWorkers.tracing,
): Promise<T> {
  if (!tracing?.enterSpan) return await fn(undefined, undefined);
  const op =
    steps
      .map((s) => itxExpressionStepName(s))
      .filter(Boolean)
      .join(".")
      .slice(0, 64) || kind;
  return await tracing.enterSpan(`itx.remote ${kind}`.slice(0, 64), async (span) => {
    span.setAttributes({
      "iterate.remote_actor": rpcStubKey.slice(0, 128),
      "iterate.remote_kind": kind,
      "iterate.remote_op": op,
    });
    const traceparent = formatTraceparent(span.spanContext());
    try {
      const answer = await fn(traceparent, span);
      span.setAttributes({ "iterate.remote_outcome": "ok" });
      return answer;
    } catch (error) {
      const code = errorCode(error);
      span.setAttributes({
        "iterate.remote_outcome": code === "RPC_STUB_OFFLINE" ? "offline" : "error",
        "iterate.remote_error_code": typeof code === "string" ? code.slice(0, 64) : undefined,
      });
      throw error;
    }
  });
}

export async function whileClientAnswers(
  clientRpcStub: ClientRpcStub,
  rpcStubKey: string,
  makeCall: () => unknown,
  sessionPeer?: SessionPeer,
): Promise<unknown> {
  const call = Promise.resolve().then(makeCall);
  const settled = call.then(
    () => "settled" as const,
    () => "settled" as const,
  );
  const within = <A>(answer: Promise<A>, ms: number): Promise<A | "silent"> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      answer,
      new Promise<"silent">((resolve) => (timer = setTimeout(() => resolve("silent"), ms))),
    ]).finally(() => clearTimeout(timer));
  };
  const startedAt = Date.now();
  while ((await within(settled, ITX_SILENCE.answerWithinMs)) === "silent") {
    const probedAt = Date.now();
    const probe = Promise.resolve()
      .then(() => (clientRpcStub.itxLivenessProbe as () => Promise<unknown>)())
      .then(disposeRpcStub, () => undefined)
      .then(() => "answered" as const);
    if ((await within(Promise.race([settled, probe]), ITX_SILENCE.answerWithinMs)) !== "silent") continue;
    if (sessionPeer && sessionPeer.heardAt() < probedAt) sessionPeer.endSilent(rpcStubKey);
    else
      console.warn({
        event: "rpc-stub-client-unanswered",
        namespace: "rpc-stubs",
        message:
          "a lent stub's client answered neither a call nor a liveness probe; the call fails RPC_STUB_OFFLINE",
        rpcStubKey,
        waitedMs: Date.now() - startedAt,
      });
    throw codedError(
      "RPC_STUB_OFFLINE",
      `rpc stub ${JSON.stringify(rpcStubKey)}: its client stopped answering`,
    );
  }
  return await call;
}

type ThroughHolder = { holder: LentFetchHolder; context: string };

export async function lendRpcStubOverPager(
  durableObjectStub: () => IterateContextDurableObjectStub,
  clientRpcStub: ClientRpcStub,
  rpcStubKey: string,
  appendEvents: StreamEventInput[],
  waitUntil: (p: Promise<unknown>) => void,
  lenderStamp: LenderStamp,
  onlyFrom?: string,
  through?: ThroughHolder,
  sessionPeer?: () => SessionPeer | undefined,
  kind?: string,
  presentation?: GadgetPresentation,
  renewFrom?: string,
): Promise<{
  dispose(reason?: SessionLendEnd): void;
  drop(): void;
  lendEnded: Promise<LendEnd>;
  headOffset: number | undefined;
  readonly registration?: string;
  readonly lostPager?: string;
}> {
  const sessionRpcStub = clientRpcStub.dup();
  const throughHolder = through && { ...through, holder: through.holder.dup() };
  const lendEnded: { reason: LendEnd | null } = { reason: null };
  // One identity per provide, shared by its recovery dials and page replies.
  // It is minted inside the relay and never supplied by the lender.
  const registration = crypto.randomUUID();
  const lend = { rpcStubKey, registration, appendEvents, onlyFrom, lenderStamp, kind, presentation } satisfies RpcStubPagerAttachRequest;
  let publicId: string | undefined;
  let refused: "replaced" | "revoked" | undefined;
  const dialPager = async (redial = false) => {
    const reply = await durableObjectStub().fetch("https://rpc-stub-pager.internal/", {
      headers: {
        Upgrade: "websocket",
        [RPC_STUB_PAGER_WEBSOCKET_HEADER]: encodeURIComponent(JSON.stringify({ ...lend, redial, renewFrom: redial ? undefined : renewFrom })),
      },
    });
    if (redial && reply.status === 409) {
      const reason = reply.headers.get(RPC_STUB_END_HEADER);
      if (reason === "replaced" || reason === "revoked") refused = reason;
    }
    if (isRegisteredLend(lend) && reply.status === 101) {
      const receipt = reply.headers.get(RPC_STUB_REGISTRATION_HEADER);
      if (!receipt || (redial && receipt !== publicId)) {
        try {
          reply.webSocket?.accept();
          reply.webSocket?.close(1000, "invalid registration receipt");
        } catch {
          // already closing
        }
        return Response.json({ message: "invalid registration receipt" }, { status: 409 });
      }
      publicId = receipt;
    }
    return reply;
  };
  let response: Response;
  try {
    response = await dialPager();
  } catch (error) {
    disposeRpcStub(sessionRpcStub);
    disposeRpcStub(throughHolder?.holder);
    throw error;
  }
  if (response.status !== 101 || !response.webSocket) {
    disposeRpcStub(sessionRpcStub);
    disposeRpcStub(throughHolder?.holder);
    const refusal = (await response.json().catch(() => null)) as {
      code?: string | null;
      message?: string;
    } | null;
    throw Object.assign(
      new Error(
        refusal?.message ||
          `rpc stub pager upgrade returned ${response.status} without a WebSocket`,
      ),
      refusal?.code ? { code: refusal.code } : {},
    );
  }
  const ended = Promise.withResolvers<LendEnd>();
  const disposeSessionRpcStub = (reason: LendEnd) => {
    if (lendEnded.reason) return;
    lendEnded.reason = reason;
    disposeRpcStub(sessionRpcStub);
    disposeRpcStub(throughHolder?.holder);
    ended.resolve(reason);
  };
  const answerPage = async (): Promise<void> => {
    try {
      await retryPlatformFailures(
        async () => {
          if (lendEnded.reason) return;
          await durableObjectStub().lendRpcStub({
            rpcStubKey,
            registration,
            stub: new LentRpcStub(
              sessionRpcStub,
              rpcStubKey,
              lendEnded,
              durableObjectStub,
              throughHolder,
              sessionPeer,
            ),
          });
        },
        {
          area: "rpc-stubs",
          schedule: RELAY_BURST,
          idempotent: true,
          kind: (error) => (lendEnded.reason ? "failed" : failureKind(error)),
          describe: () => ({ name: "lendRpcStub", rpcStubKey }),
        },
      );
    } catch (error) {
      if (lendEnded.reason) return;
      console.warn({
        event: "rpc-stub-lend-failed",
        namespace: "rpc-stubs",
        message: "a page's lend failed: the DO's page times out, and a push waiting on it is lost",
        rpcStubKey,
        error: String(error),
      });
    }
  };
  let pagerWebSocket = response.webSocket;
  const attachPager = (ws: WebSocket): void => {
    pagerWebSocket = ws;
    let answeredAt = Date.now();
    let unanswered = 0;
    let retired = false;
    const keepalive = setInterval(() => {
      if (unanswered >= 3) {
        retired = true;
        clearInterval(keepalive);
        waitUntil(
          redialPager({
            code: 4000,
            reason: `${unanswered} keepalives unanswered`,
            answeredAt,
          }).finally(() => {
            try {
              ws.close(4000, "keepalive unanswered");
            } catch {
              // already closing
            }
          }),
        );
        return;
      }
      unanswered += 1;
      try {
        ws.send(RPC_STUB_PAGER_KEEPALIVE_REQUEST);
      } catch {
      }
    }, 500);
    ws.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      answeredAt = Date.now();
      unanswered = 0;
      if (event.data === RPC_STUB_PAGER_KEEPALIVE_RESPONSE) return;
      let page: unknown;
      try {
        page = JSON.parse(event.data);
      } catch {
        return;
      }
      if ((page as { type?: string } | null)?.type !== "page") return;
      waitUntil(answerPage());
    });
    ws.addEventListener("close", (event: CloseEvent) => {
      clearInterval(keepalive);
      if (retired) return;
      retired = true;
      if (lendEnded.reason) return;
      if (event.code === 1000) {
        const { reason } = event;
        disposeSessionRpcStub(reason === "revoked" || reason === "replaced" ? reason : "closed");
        return;
      }
      waitUntil(redialPager({ code: event.code, reason: event.reason, answeredAt }));
    });
  };
  const redialPager = async (dropped: {
    code: number;
    reason: string;
    answeredAt: number;
  }): Promise<void> => {
    const redialed = await redial(
      () => dialPager(true),
      () => Boolean(lendEnded.reason),
      RPC_STUB_PAGER_REDIAL_DEADLINE_MS,
    );
    if (!redialed) return;
    const drop = {
      namespace: "rpc-stubs",
      rpcStubKey,
      code: dropped.code,
      reason: dropped.reason,
      downMs: Date.now() - dropped.answeredAt,
    };
    if ("socket" in redialed) {
      attachPager(redialed.socket);
      console.warn({
        event: "rpc-stub-pager-redialed",
        message:
          "a lent stub's pager dropped under a live session and is back in service; the DO set again what it had un-set of the key's rows",
        ...drop,
        attempt: redialed.dials,
      });
      return;
    }
    if (refused) return disposeSessionRpcStub(refused);
    console.error({
      event: "rpc-stub-pager-redial-failed",
      message:
        "a lent stub's pager dropped under a live session and could not be re-dialed; the lend ends, and the DO un-sets what named it when the grace after the pager's drop ends or, when the DO reset took the pager with no close run, when the same grace after its next wake ends",
      ...drop,
      lastFailure: redialed.gaveUp,
    });
    disposeSessionRpcStub("lost");
  };
  pagerWebSocket.accept();
  attachPager(pagerWebSocket);
  const closePager = (reason: SessionLendEnd | "recalled", code = 1000) => {
    if (lendEnded.reason) return;
    disposeSessionRpcStub(reason);
    try {
      pagerWebSocket.close(code, reason);
    } catch {
      // already closing
    }
  };
  (sessionRpcStub as { onRpcBroken?: (cb: () => void) => void }).onRpcBroken?.(() => closePager("disconnected"));
  const headOffsetHeader = response.headers.get(RPC_STUB_PAGER_HEAD_OFFSET_HEADER);
  return {
    get lostPager() {
      return publicId && lendEnded.reason === "lost" ? registration : undefined;
    },
    get registration() {
      return lendEnded.reason ? undefined : publicId;
    },
    dispose: (reason) => closePager(reason ?? "recalled"),
    // A dropped session still gets the pager redial grace at the DO.
    drop: () => closePager("disconnected", 4000),
    lendEnded: ended.promise,
    headOffset: headOffsetHeader === null ? undefined : Number(headOffsetHeader),
  };
}
