import { afterEach, describe, expect, test, vi } from "vitest";
import {
  contextMetaOf,
  createReconnectingRpcSession,
  ITX_RAW_STUB,
  itxSessionOf,
  SIGN_IN_ENDED,
} from "./reconnecting-rpc.ts";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  url: string;
  readyState = FakeWebSocket.CONNECTING;
  closedWith: Array<{ code?: number; reason?: string }> = [];
  #listeners = new Map<string, Set<(ev?: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, fn: (ev?: unknown) => void) {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev?: unknown) => void) {
    this.#listeners.get(type)?.delete(fn);
  }

  emit(type: string, ev?: unknown) {
    for (const fn of [...(this.#listeners.get(type) ?? [])]) fn(ev);
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  message() {
    this.emit("message", { data: "{}" });
  }

  drop(code = 1006, reason = "dropped") {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code, reason });
  }

  close(code?: number, reason?: string) {
    this.closedWith.push({ code, reason });
    this.readyState = FakeWebSocket.CLOSED;
  }
}

afterEach(() => {
  FakeWebSocket.instances = [];
  vi.useRealTimers();
});

describe("createReconnectingRpcSession", () => {
  test("queues pipelined calls during opening, stamps CONTEXT_META, and recovers after drop", async () => {
    vi.useFakeTimers();
    const epochs: number[] = [];
    let rpcEpoch = 0;

    const conn = createReconnectingRpcSession({
      url: "wss://iterate.example.com/api",
      WebSocketImpl: FakeWebSocket,
      quickWaitsMs: [0, 50],
      createRpcSession: () => {
        const myEpoch = ++rpcEpoch;
        return {
          authenticate() {
            return {
              mind: {
                whoami: async () => ({ epoch: myEpoch }),
                cd: (path: string) => ({ path, epoch: myEpoch }),
              },
            };
          },
        };
      },
      enter: (rpc) => {
        const auth = (rpc as { authenticate(): { mind: unknown } }).authenticate();
        return { main: auth.mind, verify: Promise.resolve() };
      },
    });

    const sess = itxSessionOf(conn.itx);
    sess.watch(() => {
      const snap = sess.get();
      if (snap.state === "open") epochs.push(snap.epoch);
    });

    const mind = conn.itx as {
      whoami(): Promise<{ epoch: number }>;
      cd(path: string): { path: string; epoch: number };
    };

    // Call queued BEFORE the first WebSocket opens
    const queuedWho = mind.whoami();
    expect(FakeWebSocket.instances).toHaveLength(1);

    FakeWebSocket.instances[0]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(await queuedWho).toEqual({ epoch: 1 });
    expect(epochs).toEqual([1]);

    // CONTEXT_META stamped on mind.cd(path) and raw stub exposed for MessagePort unwrap
    const ctxStub = mind.cd("/apps/petshop");
    expect(contextMetaOf(ctxStub)).toMatchObject({ path: "/apps/petshop", session: sess });
    expect(Reflect.get(conn.itx as object, ITX_RAW_STUB)).toBeTruthy();

    // Simulate network drop (1006) -> immediate retry (0ms backoff) -> epoch bumps to 2
    FakeWebSocket.instances[0]!.drop(1006, "network drop");
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(sess.get().state).toBe("reconnecting");

    FakeWebSocket.instances[1]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(epochs).toEqual([1, 2]);
    expect(await mind.whoami()).toEqual({ epoch: 2 });

    conn.dispose();
    expect(sess.get().state).toBe("closed");
  });

  test("tears down hung handshake after handshakeTimeoutMs and reconnects", async () => {
    vi.useFakeTimers();
    const conn = createReconnectingRpcSession({
      url: "wss://iterate.example.com/api",
      WebSocketImpl: FakeWebSocket,
      handshakeTimeoutMs: 500,
      quickWaitsMs: [0, 100],
      createRpcSession: () => ({ ping: async () => "ok" }),
    });

    expect(FakeWebSocket.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeWebSocket.instances[0]!.closedWith[0]?.code).toBe(4001);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.instances[1]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.session.get().state).toBe("open");
    conn.dispose();
  });

  test("client silence heartbeat detects half-open dead socket and reconnects automatically", async () => {
    vi.useFakeTimers();
    let clock = 1_000;
    let probeCount = 0;

    const conn = createReconnectingRpcSession({
      url: "wss://iterate.example.com/api",
      WebSocketImpl: FakeWebSocket,
      now: () => clock,
      silenceProbeAfterMs: 1_000,
      probeTimeoutMs: 250,
      quickWaitsMs: [0],
      createRpcSession: () => ({ ok: true }),
      heartbeat: () => {
        probeCount += 1;
        // First probe hangs forever (simulates dead half-open TCP socket)
        if (probeCount === 1) return new Promise(() => {});
        return Promise.resolve({ ok: true });
      },
    });

    FakeWebSocket.instances[0]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.session.get().epoch).toBe(1);

    // Advance past silenceProbeAfterMs -> triggers hanging probe -> times out after 250ms -> reconnects!
    clock += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeCount).toBe(1);

    clock += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(FakeWebSocket.instances[0]!.closedWith[0]?.code).toBe(4003);
    expect(FakeWebSocket.instances).toHaveLength(2);

    FakeWebSocket.instances[1]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.session.get().epoch).toBe(2);
    conn.dispose();
  });

  test("1008 auth-ended invokes onAuthEnded once for token rotation, then enters error state if still refused", async () => {
    vi.useFakeTimers();
    let refreshCalls = 0;

    const conn = createReconnectingRpcSession({
      url: "wss://iterate.example.com/api",
      WebSocketImpl: FakeWebSocket,
      quickWaitsMs: [0],
      createRpcSession: () => ({ ok: true }),
      onAuthEnded: async () => {
        refreshCalls += 1;
        return refreshCalls === 1; // first 1008 rotates token and retries; second ends auth
      },
    });

    FakeWebSocket.instances[0]!.open();
    await vi.advanceTimersByTimeAsync(0);

    // First 1008 triggers token rotation + redial
    FakeWebSocket.instances[0]!.drop(SIGN_IN_ENDED, "token expired");
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshCalls).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Second 1008 (before session reopened) stops retrying and enters error state
    FakeWebSocket.instances[1]!.drop(SIGN_IN_ENDED, "revoked");
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.session.get().state).toBe("error");
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Manual retry() resets auth-ended state and redials
    conn.retry();
    expect(FakeWebSocket.instances).toHaveLength(3);
    FakeWebSocket.instances[2]!.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.session.get().state).toBe("open");
    conn.dispose();
  });
});
