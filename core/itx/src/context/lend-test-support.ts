// lend-test-support.ts — a context that takes lends, for a unit test: the real directory of lent
// stubs (./rpc-stubs.ts) over sockets held in memory, and what the context says to itself when a
// key comes and goes. The lender's end is the real one (../iterate-context.ts over
// ./rpc-stub-relay.ts): give `namespace` to an `IterateContextRpcTarget`.
import { RpcSession } from "capnweb";
import type { ItxExpression } from "iterate/expression";
import { errorCode } from "iterate/lib";
import type { Caller } from "../caller.ts";
import type { IterateContextNamespace } from "../iterate-context.ts";
import {
  RPC_STUB_PAGER_KEEPALIVE_REQUEST,
  RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
  RpcStubDirectory,
  rpcStubLendTicket,
  type BorrowedRpcStub,
} from "./rpc-stubs.ts";

type Listener = (event: { data?: unknown; code?: number; reason?: string }) => void;

/** One end of a socket in memory. A frame reaches the other end in a later turn, and a close
 *  both ends, as a runtime's do. */
class SocketEnd {
  readyState: number = WebSocket.OPEN;
  peer!: SocketEnd;
  #listeners = new Map<string, Listener[]>();
  #attachment: unknown;
  accept(): void {}
  addEventListener(type: string, listener: Listener): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) || []), listener]);
  }
  fire(type: string, event: Parameters<Listener>[0]): void {
    for (const listener of this.#listeners.get(type) || []) listener(event);
  }
  send(data: unknown): void {
    if (this.readyState !== WebSocket.OPEN) throw new Error("the socket is closed");
    queueMicrotask(() => this.peer.fire("message", { data }));
  }
  close(code: number, reason: string): void {
    if (this.readyState !== WebSocket.OPEN) return;
    this.readyState = this.peer.readyState = WebSocket.CLOSED;
    queueMicrotask(() => {
      this.peer.fire("close", { code, reason });
      this.fire("close", { code, reason });
    });
  }
  serializeAttachment(value: unknown): void {
    this.#attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.#attachment;
  }
}

/** `WebSocketPair` is the class to stub the global with (`vi.stubGlobal`) while the context is in
 *  use. `events` are the context's presence events, as it appends them to its own log, and
 *  `said(count)` settles when there are that many: no clock is read to wait for one. `call` walks
 *  `steps` on the stub lent under a key, as `itx.rpcStubs.get(key)` does. */
export function contextTakingLends(path = "/") {
  const events: { type: string; payload: { rpcStubKey: string } }[] = [];
  const waiting: { count: number; settle: () => void }[] = [];
  const accepted: SocketEnd[] = [];
  let dialed: SocketEnd | undefined;
  const directory = new RpcStubDirectory({
    ctx: {
      acceptWebSocket: (ws) => {
        // the cast: the directory made it from the pair below
        const end = ws as unknown as SocketEnd;
        accepted.push(end);
        end.addEventListener("message", ({ data }) => {
          if (data === RPC_STUB_PAGER_KEEPALIVE_REQUEST) end.send(RPC_STUB_PAGER_KEEPALIVE_RESPONSE);
        });
        end.addEventListener("close", ({ code }) =>
          directory.rpcStubPagerClosed(ws, code ?? 1006),
        );
      },
      getWebSockets: () => accepted as unknown as WebSocket[],
    },
    onPresence: (kind, rpcStubKey) => {
      events.push({ type: `events.iterate.com/itx/rpc-stub-${kind}`, payload: { rpcStubKey } });
      for (const { count, settle } of waiting) if (events.length >= count) settle();
    },
    unsetWhatNamesRpcStub: () => {},
    // only its type is read here: no lent stub is fetched through
    rpcStubFetch: {} as ConstructorParameters<typeof RpcStubDirectory>[0]["rpcStubFetch"],
    appendEvents: () => {},
  });
  const context = {
    fetch: async (url: string, init: RequestInit) => {
      try {
        // a refusal is an answer; the attach's own answer is a 101, which Node's Response has not got
        return directory.acceptRpcStubPagerWebSocket(new Request(url, init));
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return { status: 101, webSocket: dialed, headers: new Headers() };
      }
    },
    invokeSafe: async (expression: ItxExpression) => {
      const last = expression.at(-1);
      try {
        if (Array.isArray(last) && last[0] === "lend")
          return { ok: true, data: rpcStubLendTicket(last[1], path) };
        return { ok: true, data: [{ offset: 1, path }] };
      } catch (error) {
        return { ok: false, error: { code: errorCode(error), message: String(error) } };
      }
    },
    lendRpcStub: async (input: { rpcStubKey: string; stub: BorrowedRpcStub }) =>
      directory.lendRpcStub(input),
  };
  return {
    // The one cast: the lender's end reaches the context by these three calls alone.
    namespace: { getByName: () => context } as unknown as IterateContextNamespace,
    events,
    said: (count: number) =>
      new Promise<void>((settle) =>
        events.length >= count ? settle() : waiting.push({ count, settle }),
      ),
    keys: () => directory.listRpcStubKeys(),
    call: (rpcStubKey: string, steps: ItxExpression, caller: Caller = { principal: null }) =>
      directory.invokeRpcStub(rpcStubKey, steps, caller),
    WebSocketPair: class {
      0 = new SocketEnd();
      1 = new SocketEnd();
      constructor() {
        this[0].peer = this[1];
        this[1].peer = this[0];
        dialed = this[0];
      }
    },
  };
}

/** A capnweb session's two transports, joined in memory; `stubOf(main)`, the stub that the near
 *  end holds of what the far end serves; and `drop`, which ends both as a closed socket does. */
export function capnwebLine() {
  const end = () => {
    const waiting: ((message: string) => void)[] = [];
    const queued: string[] = [];
    let fail = (_error: Error) => {};
    const dropped = new Promise<string>((_, reject) => (fail = reject));
    dropped.catch(() => undefined);
    return {
      deliver: (message: string) => {
        const next = waiting.shift();
        if (next) next(message);
        else queued.push(message);
      },
      receive: () =>
        queued.length > 0
          ? Promise.resolve(queued.shift()!)
          : Promise.race([dropped, new Promise<string>((resolve) => waiting.push(resolve))]),
      drop: () => fail(new Error("the socket closed")),
    };
  };
  const [a, b] = [end(), end()];
  const transport = (own: typeof a, far: typeof a) => ({
    send: (message: string) => far.deliver(message),
    receive: own.receive,
    abort: () => {},
  });
  return {
    here: transport(a, b),
    there: transport(b, a),
    stubOf(main: object) {
      new RpcSession(this.there, main);
      return new RpcSession(this.here).getRemoteMain();
    },
    drop: () => {
      a.drop();
      b.drop();
    },
  };
}
