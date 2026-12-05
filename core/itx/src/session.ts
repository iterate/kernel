import { newWebSocketRpcSession, type RpcTarget } from "capnweb";
import type { Caller } from "./caller.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { disposeRpcStub } from "./context/rpc-stubs.ts";
import { endWhenSilent } from "./end-when-silent.ts";
import { truncateCloseReason } from "./context/websocket-close.ts";
import { contexts } from "./host.ts";
import { IterateContextRpcTarget, sessionStatelessReach } from "./iterate-context.ts";

// The longest delay a timer takes (2^31 − 1 ms).
const MAX_TIMER_MS = 2 ** 31 - 1;

// A SESSION THAT ENDS IN THE MIND'S OWN WORKER: a page of one of the mind's hostnames opens it
// (./serve-host.ts `itxSession`, ./person-context.ts), and each caller has checked that the request
// is a WebSocket upgrade. A session of the API ends in the boundary (./iterate-context.ts
// `sessionContext`). The socket closes with 1008 (policy violation, RFC 6455 7.4.1) when the
// caller's credential ends.
export function serveSession(
  ctx: ExecutionContext,
  session: {
    caller: Caller;
    endsAt: number | null;
    endReason: string;
    // The context the session's root is, `/` with none. A `cd` from `/` is not the same: the first
    // hop would stamp `/` as the origin of what the session writes.
    path?: string;
    // Told of each message the client sends on a socket. A reason it answers ends the session.
    onFrame?: () => string | void | Promise<string | void>;
    // `teardown` ends with the session: a lend made through another caller on it ends with it too.
    // `end` closes the socket and ends the session, as its credential's end does.
    root?: (
      context: IterateContextRpcTarget,
      teardown: SessionTeardown,
      end: (code: number, reason: string) => void,
    ) => RpcTarget;
    // THE SESSION'S CALLS ARE RESOLVED HERE, IN THIS INVOCATION, as loaded code's are
    // (./iterate-context.ts `statelessReach`): a worker's verb (`itx.config.<method>`) and a
    // portable root run with no context's Durable Object on their way, and only a call into a
    // context's own root goes to that context. Without it every call of the session is an
    // `invoke` on the session's context, which then runs the mind's loaded code in its own
    // invocation: on 1 Dec 2026 the open Dash pages held the root's answers that way.
    // Who asks stays `caller`, and the table's rows decide as they do there.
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
  // The peer's main: a stub here only to probe (`silence` below). The cast: capnweb types an
  // untyped peer's main with no members, and the probe calls one that no peer need have.
  const peer = newWebSocketRpcSession(server, root) as unknown as {
    itxLivenessProbe(): Promise<unknown>;
  };
  const { endsAt, endReason, onFrame } = session;
  let heardAt = Date.now();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    if (timer) clearTimeout(timer);
    silence.stop();
    teardown.disposeAll();
  };
  // A socket this side closes may be half open, and then its `close` event never comes: the
  // session ends here, and the later event finds it ended.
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
    // Any answer is a frame from the peer, a rejection too: a capnweb peer answers a member it
    // has not got, or a call on a main it never gave, with an error. Each answer is heard below.
    probe: () =>
      void Promise.resolve()
        .then(() => peer.itxLivenessProbe())
        .then(disposeRpcStub, () => {}),
    end: (silentMs) => endSilent(silentMs, {}),
  });
  // One line for a session, whoever saw the silence first: the watch above, or a call on a stub
  // that the session lent (`SessionPeer`). An everyday end, so never a warning: a browser keeps a
  // page that its person left in its back/forward cache, or freezes a tab in the background, with
  // the socket open and no script running (Chrome 156, measured 4 Dec 2026: such a socket stayed
  // open and answered nothing for the 100 s of the test).
  const endSilent = (silentMs: number, seenBy: { unansweredRpcStubKey?: string }) => {
    if (ended) return;
    console.info({
      event: "session-silent-ended",
      namespace: "session",
      message: "a session's peer sent nothing and answered no probe; the session ended",
      silentMs,
      ...seenBy,
    });
    // Not 1008, which a page reads as the end of its sign-in: a page that is still there dials
    // again.
    closeAndEnd(4000, "the peer went silent: dial again");
  };
  teardown.peer = {
    heardAt: () => heardAt,
    endSilent: (rpcStubKey) =>
      endSilent(Date.now() - heardAt, { unansweredRpcStubKey: rpcStubKey }),
  };
  // capnweb has its own listener: this one only marks the time
  server.addEventListener("message", () => {
    heardAt = Date.now();
    silence.heard();
  });
  server.addEventListener("close", end, { once: true });
  server.addEventListener("error", end, { once: true });
  return new Response(null, { status: 101, webSocket: client });
}

// A watcher that throws ends nothing: the session goes on, and the next frame asks again. Nor does
// a close that throws: a socket that is closing already takes no second close.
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

/** THE PEER OF A SESSION THAT ENDS HERE, for a call on a stub that the session lent
 *  (./context/rpc-stub-relay.ts `whileClientAnswers`): when its last frame came, and the end of
 *  the session of a peer that sent none since that call's probe. */
export type SessionPeer = {
  heardAt(): number;
  /** Ends the session as its own watch of the peer's silence does, once. `rpcStubKey`: the stub
   *  whose call saw it. */
  endSilent(rpcStubKey: string): void;
};

// Holds each lend relay so it is not GC'd. Re-adding a key is a reconnect: the incumbent is
// disposed, and the lease a stale handle holds cannot tear down its replacement.
//
// `disposeAll` is the session's end, and it is final: a lend whose attach was still on its way
// then (./iterate-context.ts `provide` awaits the pager's dial) registers after it, with nothing
// left to close its pager. Such a lend is closed as it registers.
export class SessionTeardown {
  readonly #undoByKey = new Map<string, { dispose(): void }>();
  #over = false;
  /** Set by a session that hears its peer's frames itself (`serveSession`). A session that ends
   *  in another Worker has none: the Worker that holds its socket watches the peer. */
  peer?: SessionPeer;
  add(key: string, undo: { dispose(): void }): { dispose(): void } {
    if (this.#over) {
      undo.dispose();
      return { dispose: () => {} };
    }
    this.#undoByKey.get(key)?.dispose();
    this.#undoByKey.set(key, undo);
    return {
      dispose: () => {
        if (this.#undoByKey.get(key) !== undo) return;
        this.#undoByKey.delete(key);
        undo.dispose();
      },
    };
  }
  dispose(key: string): void {
    const undo = this.#undoByKey.get(key);
    if (!undo) return;
    this.#undoByKey.delete(key);
    undo.dispose();
  }
  disposeAll(): void {
    this.#over = true;
    for (const undo of this.#undoByKey.values()) undo.dispose();
    this.#undoByKey.clear();
  }
}
