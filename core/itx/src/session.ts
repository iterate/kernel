import { newWebSocketRpcSession, type RpcTarget } from "capnweb";
import { isLineGivenUp, truncateCloseReason } from "iterate/lib";
import type { Caller } from "./caller.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { disposeRpcStub } from "./context/rpc-stubs.ts";
import { endWhenSilent } from "./end-when-silent.ts";
import { contexts } from "./host.ts";
import { IterateContextRpcTarget, sessionStatelessReach } from "./iterate-context.ts";

// setTimeout overflows signed 32-bit int past 2^31 - 1 ms (~24.85 days) and fires immediately.
export const MAX_TIMER_MS = 2 ** 31 - 1;

export function refuseNonSessionUpgrade(
  request: Request,
  origin: string,
  what: string,
): Response | null {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response(`Open this path as a WebSocket: it is ${what}.\n`, {
      status: 426,
      headers: { upgrade: "websocket" },
    });
  if (request.headers.get("origin") !== origin)
    return new Response("This socket opens from a page of this host alone\n", { status: 403 });
  return null;
}

export function serveSession(
  ctx: ExecutionContext,
  session: {
    caller: Caller;
    endsAt: number | null;
    endReason: string;
    path?: string;
    onFrame?: () => string | void | Promise<string | void>;
    root?: (
      context: IterateContextRpcTarget,
      teardown: SessionTeardown,
      end: (code: number, reason: string) => void,
    ) => RpcTarget;
    stateless?: true;
  },
): Response {
  const teardown = new SessionTeardown();
  const namespace = contexts();
  const context = new IterateContextRpcTarget(
    namespace,
    DurableObjectNameCodec.address(session.path || "/"),
    teardown,
    (promise) => ctx.waitUntil(promise),
    session.caller,
    session.stateless && sessionStatelessReach(namespace, ctx),
  );
  const root =
    session.root?.(context, teardown, (code, reason) => closeAndEnd(code, reason)) ?? context;
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  server.accept();
  const peer = newWebSocketRpcSession(server, root) as unknown as {
    itxLivenessProbe(): Promise<unknown>;
  };
  const { endsAt, endReason, onFrame } = session;
  let heardAt = Date.now();
  let ended = false;
  const end = (dropped = false) => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    silence.stop();
    teardown.disposeAll(dropped);
  };
  const closeAndEnd = (code: number, reason: string) => {
    end();
    server.close(code, reason);
  };
  if (onFrame) endedByFrames(server, onFrame, closeAndEnd);
  const timer =
    endsAt &&
    setTimeout(
      () => closeAndEnd(1008, endReason),
      Math.max(0, Math.min(endsAt - Date.now(), MAX_TIMER_MS)),
    );
  const silence = endWhenSilent({
    probe: () =>
      void Promise.resolve()
        .then(() => peer.itxLivenessProbe())
        .then(disposeRpcStub, () => {}),
    end: (silentMs) => endSilent(silentMs, {}),
  });
  const endSilent = (silentMs: number, seenBy: { unansweredRpcStubKey?: string }) => {
    if (ended) return;
    console.info({
      event: "session-silent-ended",
      namespace: "session",
      message: "a session's peer sent nothing and answered no probe; the session ended",
      silentMs,
      ...seenBy,
    });
    closeAndEnd(4000, "the peer went silent: dial again");
  };
  teardown.peer = {
    heardAt: () => heardAt,
    endSilent: (rpcStubKey) =>
      endSilent(Date.now() - heardAt, { unansweredRpcStubKey: rpcStubKey }),
  };
  server.addEventListener("message", () => {
    heardAt = Date.now();
    silence.heard();
  });
  server.addEventListener("close", (event) => end(isLineGivenUp(event.code)), { once: true });
  server.addEventListener("error", () => end(), { once: true });
  return new Response(null, { status: 101, webSocket: client });
}

export function endedByFrames(
  socket: Pick<WebSocket, "addEventListener">,
  onFrame: () => string | void | Promise<string | void>,
  close: (code: number, reason: string) => void,
): void {
  socket.addEventListener("message", () => {
    void Promise.resolve()
      .then(onFrame)
      .then((reason) => reason && close(1008, truncateCloseReason(reason)))
      .catch(() => undefined);
  });
}

export type SessionPeer = {
  heardAt(): number;
  endSilent(rpcStubKey: string): void;
};

export type SessionLendEnd = "replaced" | "disconnected" | "revoked";
type Undo = { dispose(reason?: SessionLendEnd): void; drop?(): void; readonly registration?: string; readonly lostPager?: string; listed?: boolean };

export class SessionTeardown {
  readonly #undoByKey = new Map<string, Undo>();
  #over = false;
  peer?: SessionPeer;
  lostPager(key: string): string | undefined {
    return this.#undoByKey.get(key)?.lostPager;
  }
  listedRegistration(key: string): string | undefined {
    const lend = this.#undoByKey.get(key);
    return lend?.listed ? lend.registration : undefined;
  }
  add(key: string, undo: Undo): { dispose(): void } {
    if (this.#over) {
      undo.dispose("disconnected");
      return { dispose: () => {} };
    }
    this.#undoByKey.get(key)?.dispose("replaced");
    this.#undoByKey.set(key, undo);
    return {
      dispose: () => {
        if (this.#undoByKey.get(key) !== undo) return;
        // A watcher normally disposes the handle after lendEnded. Retain just
        // the lost pager identity, never its capabilities or a live receipt.
        const { lostPager } = undo;
        if (lostPager) this.#undoByKey.set(key, { lostPager, dispose() {} });
        else this.#undoByKey.delete(key);
        undo.dispose();
      },
    };
  }
  dispose(key: string): void {
    const undo = this.#undoByKey.get(key);
    if (!undo) return;
    this.#undoByKey.delete(key);
    // An explicit rule rewrite may return before its revocation reaches the pager.
    undo.dispose(undo.registration ? "revoked" : undefined);
  }
  /** `dropped`: the session's line died, so each undo that can ends as a drop, not as a goodbye. */
  disposeAll(dropped = false): void {
    this.#over = true;
    for (const undo of this.#undoByKey.values())
      if (dropped && undo.drop) undo.drop();
      else undo.dispose("disconnected");
    this.#undoByKey.clear();
  }
}
