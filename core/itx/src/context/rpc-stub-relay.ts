// The client's stub lives in this stateless relay, never in the Durable Object, or the DO could not
// hibernate while a client is connected. The DO pages the relay, which lends a fresh leg per page.
import * as cloudflareWorkers from "cloudflare:workers";
import { RpcTarget as WorkersRpcTarget } from "cloudflare:workers";
import { failureKind, RELAY_BURST, retryPlatformFailures } from "iterate/platform-retry";
import { codedError, errorCode } from "iterate/lib";
import type { StreamEventInput } from "iterate/stream/processor";
import { itxExpressionStepName, type ItxExpression, walkStepsOnRpcStub } from "iterate/expression";
import {
  formatTraceparent,
  requestWithTraceparent,
  sanitizeRemoteFrames,
  unwrapRemoteFrames,
} from "../handoff.ts";
import type { IterateContextDurableObject } from "../iterate-context-durable-object.ts";
import type { SessionPeer } from "../session.ts";
import { dialRpcStubFetch, type LentFetchHolder } from "./fetch-upgrade.ts";
import { redial } from "./redial.ts";
import {
  disposeRpcStub,
  type LenderStamp,
  type RpcStubPagerAttachRequest,
  RPC_STUB_PAGER_HEAD_OFFSET_HEADER,
  RPC_STUB_PAGER_KEEPALIVE_REQUEST,
  RPC_STUB_PAGER_WEBSOCKET_HEADER,
  SUBSCRIPTION_ENDED_CLOSE_REASON,
} from "./rpc-stubs.ts";

/** All prd pager re-dials were answered within ~6 s; the tenfold headroom keeps a slow deploy's
 *  reset from ending a lend. */
const RPC_STUB_PAGER_REDIAL_DEADLINE_MS = 60_000;

export type IterateContextDurableObjectStub = DurableObjectStub<IterateContextDurableObject>;

// On the wire a callable stub Proxy (`typeof === "function"`): nothing structural can inspect it.
export type ClientRpcStub = { dup(): ClientRpcStub; [k: string]: unknown };

class LentRpcStub extends WorkersRpcTarget {
  #clientRpcStub: ClientRpcStub;
  #rpcStubKey: string;
  // Shared by every page of one pager, because capnweb has no `offRpcBroken`. Set before the dup is
  // disposed, and capnweb fires onRpcBroken before rejecting, so a caught call sees the reason.
  #lendEnded: { reason: string | null };
  // minted per dial: a stub that saw a reset replays it
  #durableObjectStub: () => IterateContextDurableObjectStub;
  // Set for a lend whose lender's session ends in another Worker: that Worker makes the fetch.
  #throughHolder: ThroughHolder | undefined;
  // The lender's session, when it ends in this Worker (`whileClientAnswers`).
  #sessionPeer: (() => SessionPeer | undefined) | undefined;
  constructor(
    clientRpcStub: ClientRpcStub,
    rpcStubKey: string,
    lendEnded: { reason: string | null },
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

  // capnweb throws a raw, uncoded error when the lend ended mid-call: re-coded here, where the break
  // is local, so the code crosses the Workers-RPC hop. A genuine app error propagates untouched.
  #recodeIfLendEnded(e: unknown, what: string): never {
    if (this.#lendEnded.reason)
      throw codedError("RPC_STUB_OFFLINE", `the lent rpc stub ${this.#lendEnded.reason} ${what}`);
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
              // the steps stop short of the terminal `fetch`: the receiver is what serves it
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

// A call that fails is the caller's to report: the context hears the rejection and decides. So
// the span says how the call ended in attributes and never `recordException`s: Cloudflare writes
// each recorded exception as an error log line, and a lend that ended mid-call (a closed tab, a
// client that stopped answering) is an everyday end, not a fault of this Worker.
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

// A client whose network vanished without a close would stay open at the edge until TCP gives up
// (12 to 16 minutes), so an unanswered call is followed by a probe; no answer to it fails the call.
//
// WHO IS AT FAULT. `sessionPeer` is the lender's session, when its socket ends in this Worker. A
// peer that sent no frame at all since the probe went away: a page that its person left, which
// the browser keeps frozen with its socket open (./session.ts `endSilent`). Nothing failed, so
// the session ends with its one info line, and its other calls in flight add none. A peer whose
// frames still come, with the call and the probe unanswered, is a fault on the way of the call:
// that stays the warning, as does every call of a session that ends in another Worker.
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
  while ((await within(settled, 10_000)) === "silent") {
    // a capnweb stub answers every member name as a remote callable: the rejection is the answer
    const probedAt = Date.now();
    const probe = Promise.resolve()
      .then(() => (clientRpcStub.itxLivenessProbe as () => Promise<unknown>)())
      .then(disposeRpcStub, () => undefined)
      .then(() => "answered" as const);
    if ((await within(Promise.race([settled, probe]), 10_000)) !== "silent") continue;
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

/** Where a lent stub's `fetch` is made when the lender's session ends in another Worker
 *  (./fetch-upgrade.ts `LentFetchHolder`), and the context that the lend is at, by the name of
 *  its Durable Object. */
type ThroughHolder = { holder: LentFetchHolder; context: string };

// The lend is the session's, not the socket's: a pager that closes with neither side having ended
// the lend is re-dialed, and the DO's attach re-appends `appendEvents` as a reconnect.
export async function lendRpcStubOverPager(
  // Minted per use, never held: a DurableObjectStub that saw a reset replays it on every later call.
  durableObjectStub: () => IterateContextDurableObjectStub,
  clientRpcStub: ClientRpcStub,
  rpcStubKey: string,
  appendEvents: StreamEventInput[],
  waitUntil: (p: Promise<unknown>) => void,
  // Who lends: sent at every dial, so a redial sets the rows again with the same stamp.
  lenderStamp: LenderStamp,
  // The lender this lend may take the name's lend from, at the first dial (rpc-stubs.ts
  // `appendAtAttach`). Sent at each redial too, where the context does not check it.
  onlyFrom?: string,
  // The holder is its caller's for the call alone, as the stub is: the lend keeps a dup of each.
  through?: ThroughHolder,
  // The lender's session, when it ends in this Worker: read at each call (`whileClientAnswers`).
  sessionPeer?: () => SessionPeer | undefined,
  device?: true,
): Promise<{ dispose(): void; lendEnded: Promise<string>; headOffset: number | undefined }> {
  // dup first: a value that is not a stub fails here, before any socket
  const sessionRpcStub = clientRpcStub.dup();
  const throughHolder = through && { ...through, holder: through.holder.dup() };
  const lendEnded: { reason: string | null } = { reason: null };
  const dialPager = (redial = false) =>
    durableObjectStub().fetch("https://rpc-stub-pager.internal/", {
      headers: {
        Upgrade: "websocket",
        // URI-encoded: a header is a ByteString, and a key or an event is not
        [RPC_STUB_PAGER_WEBSOCKET_HEADER]: encodeURIComponent(
          JSON.stringify({
            rpcStubKey,
            appendEvents,
            redial,
            onlyFrom,
            lenderStamp,
            device,
          } satisfies RpcStubPagerAttachRequest),
        ),
      },
    });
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
  // The one place the session's dup is disposed; the reason is set first so a call walking it re-codes.
  let resolveLendEnded = (_reason: string) => {};
  const lendEndedPromise = new Promise<string>((resolve) => (resolveLendEnded = resolve));
  const disposeSessionRpcStub = (reason: string) => {
    lendEnded.reason ||= reason;
    disposeRpcStub(sessionRpcStub);
    disposeRpcStub(throughHolder?.holder);
    resolveLendEnded(lendEnded.reason);
  };
  // A relay's connection to the DO can drop under a burst of lends, failing every lend in flight:
  // lent again on RELAY_BURST. Re-lending a key replaces its stub, so a repeat is harmless.
  const answerPage = async (): Promise<void> => {
    try {
      await retryPlatformFailures(
        async () => {
          if (lendEnded.reason) return;
          await durableObjectStub().lendRpcStub({
            rpcStubKey,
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
    // A deploy resets the DO, but this end may hear no close for a minute. Counted in keepalives sent,
    // never wall time, so an isolate that stalls does not read its own stall as the DO's silence.
    const keepalive = setInterval(() => {
      if (unanswered >= 3) {
        retired = true;
        clearInterval(keepalive);
        // re-dial before closing: a DO that was only slow sees a swap, never a detach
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
      // counted before the send: a send that throws is a keepalive the DO never answers
      unanswered += 1;
      try {
        ws.send(RPC_STUB_PAGER_KEEPALIVE_REQUEST);
      } catch {
        // closing: its close event, or three unanswered keepalives, takes it out of service
      }
    }, 500);
    ws.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data !== "string") return;
      answeredAt = Date.now();
      unanswered = 0;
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
      // the lender ended it, or the DO replaced it with a newer pager: the lend is over
      if (lendEnded.reason || event.code === 1000) {
        disposeSessionRpcStub(
          event.reason === SUBSCRIPTION_ENDED_CLOSE_REASON
            ? "ended at the context (no row of it names this subscription now)"
            : "was returned (its pager closed)",
        );
        return;
      }
      waitUntil(redialPager({ code: event.code, reason: event.reason, answeredAt }));
    });
  };
  // A session that is ending often loses its pager a moment before its end reaches this lend, so a
  // drop is logged only once the session proved live. The failure is an error: prd's alarm pages.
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
    console.error({
      event: "rpc-stub-pager-redial-failed",
      message:
        "a lent stub's pager dropped under a live session and could not be re-dialed; the lend ends, and the DO un-sets what named it when the grace after the pager's drop ends or, when the DO reset took the pager with no close run, on its next wake",
      ...drop,
      lastFailure: redialed.gaveUp,
    });
    disposeSessionRpcStub("went offline (its pager dropped and could not be re-dialed)");
  };
  pagerWebSocket.accept();
  attachPager(pagerWebSocket);
  // capnweb's death signal: close the pager now, or the presence list lies until a page times out.
  (sessionRpcStub as { onRpcBroken?: (cb: () => void) => void }).onRpcBroken?.(() => {
    lendEnded.reason = "went offline (its client session broke)";
    try {
      pagerWebSocket.close(1000, "client session broke");
    } catch {
      // already closing
    }
  });
  // Absent from a context that still runs older code: no mark, never 0, which reads a whole log.
  const headOffsetHeader = response.headers.get(RPC_STUB_PAGER_HEAD_OFFSET_HEADER);
  return {
    dispose: () => {
      disposeSessionRpcStub("was recalled by its lender");
      try {
        pagerWebSocket.close(1000, "pager disposed");
      } catch {
        // already closing
      }
    },
    lendEnded: lendEndedPromise,
    headOffset: headOffsetHeader === null ? undefined : Number(headOffsetHeader),
  };
}
