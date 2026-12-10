import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ITX_SILENCE } from "../lib.ts";
import { createReconnectingRpcSession } from "./reconnecting-rpc.ts";

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static dialled: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  closedWith: number | null = null;
  constructor() { FakeSocket.dialled.push(this); }
  close(code?: number) { this.readyState = 3; this.closedWith = code ?? 1000; }
  addEventListener() {}
  removeEventListener() {}
}

// A dead line: the socket stays OPEN and nothing comes back, as after a network change with no gap.
const openOnADeadLine = () =>
  createReconnectingRpcSession({
    url: "wss://mind.example/api",
    WebSocketImpl: FakeSocket,
    createRpcSession: () => ({}),
    heartbeat: () => new Promise(() => {}),
  });

beforeEach(() => { vi.useFakeTimers(); FakeSocket.dialled = []; });
afterEach(() => { vi.useRealTimers(); });

test("a page replaces a silent socket before the kernel can end the silent session", async () => {
  const conn = openOnADeadLine();
  await vi.advanceTimersByTimeAsync(0);
  expect(conn.session.get().state).toBe("open");

  await vi.advanceTimersByTimeAsync(ITX_SILENCE.silentMs - 1);
  expect(FakeSocket.dialled).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(FakeSocket.dialled[0]!.closedWith).toBe(4003);
  expect(FakeSocket.dialled).toHaveLength(2);
  conn.dispose();
});

test("probe() asks the line at once, however recently it was heard", async () => {
  const conn = openOnADeadLine();
  await vi.advanceTimersByTimeAsync(0);
  conn.session.probe();
  await vi.advanceTimersByTimeAsync(ITX_SILENCE.answerWithinMs);
  expect(FakeSocket.dialled[0]!.closedWith).toBe(4003);
  expect(FakeSocket.dialled).toHaveLength(2);
  conn.dispose();
});
