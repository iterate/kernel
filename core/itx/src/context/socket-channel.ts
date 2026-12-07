import { RpcTarget } from "capnweb";
import { codedError } from "iterate/lib";
import { unavailableError } from "../unavailable.ts";
import {
  disposeRpcStub,
  RPC_STUB_PAGER_KEEPALIVE_REQUEST,
  RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
} from "./rpc-stubs.ts";

const KEEPALIVE_EVERY_MS = 5_000;

type MessageCallback = ((data: string) => unknown) & {
  dup?(): MessageCallback;
  onRpcBroken?(broken: () => void): void;
};

export class SocketHandle extends RpcTarget {
  readonly #send: (data: string) => void;
  readonly #close: () => void;
  readonly #ended: Promise<string>;

  constructor(send: (data: string) => void, close: () => void, ended: Promise<string>) {
    super();
    this.#send = send;
    this.#close = close;
    this.#ended = ended;
  }

  send(data: string): void {
    this.#send(data);
  }

  ended(): Promise<string> {
    return this.#ended;
  }

  [Symbol.dispose](): void {
    this.#close();
  }
}

export async function openSocketChannel(deps: {
  dial: () => Promise<unknown>;
  onMessage: MessageCallback;
  register: (disposable: { dispose(): void }) => { dispose(): void };
}): Promise<SocketHandle> {
  const answer = await deps.dial();
  if (!(answer instanceof Response))
    throw codedError("INVALID_INPUT", "openSocket: target did not answer with a WebSocket upgrade");
  if (answer.status !== 101 || !answer.webSocket) {
    const text = (await answer.text().catch(() => "")).trim().slice(0, 500) || `HTTP ${answer.status}`;
    if (answer.status === 502 || answer.status === 503) throw unavailableError("overloaded", text);
    if (answer.status === 404) throw codedError("NO_ITX_EXPRESSION_MATCH", text);
    if (answer.status >= 400 && answer.status < 500) throw codedError("INVALID_INPUT", text);
    throw new Error(`openSocket: ${text}`);
  }
  const ws = answer.webSocket;
  ws.accept();
  const callback = deps.onMessage.dup ? deps.onMessage.dup() : deps.onMessage;
  let closed = false;
  let unanswered = 0;
  let settleEnded = (_reason: string) => {};
  const ended = new Promise<string>((resolve) => (settleEnded = resolve));
  let lease: { dispose(): void } | undefined;

  const keepalive = setInterval(() => {
    if (closed) return;
    if (unanswered >= 3) {
      finish("keepalives went unanswered");
      return;
    }
    unanswered += 1;
    try {
      ws.send(RPC_STUB_PAGER_KEEPALIVE_REQUEST);
    } catch {
      finish("send failed");
    }
  }, KEEPALIVE_EVERY_MS);

  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    clearInterval(keepalive);
    try {
      ws.close(1000, reason.slice(0, 120));
    } catch {
      // already closing
    }
    disposeRpcStub(callback);
    const held = lease;
    lease = undefined;
    held?.dispose();
    settleEnded(reason);
  };

  ws.addEventListener("message", (event) => {
    unanswered = 0;
    if (closed || typeof event.data !== "string") return;
    if (event.data === RPC_STUB_PAGER_KEEPALIVE_RESPONSE) return;
    try {
      void Promise.resolve(callback(event.data)).then(disposeRpcStub, () => {});
    } catch {
    }
  });
  ws.addEventListener("close", (event) => finish(event.reason || "closed"));
  ws.addEventListener("error", () => finish("transport error"));
  callback.onRpcBroken?.(() => finish("the session broke"));
  lease = deps.register({ dispose: () => finish("the session ended") });

  return new SocketHandle(
    (data: string) => {
      if (closed) throw unavailableError("disconnected", "openSocket: the socket is closed");
      if (typeof data !== "string")
        throw codedError("INVALID_INPUT", "openSocket.send(data): data must be a string");
      ws.send(data);
    },
    () => finish("the caller closed it"),
    ended,
  );
}
