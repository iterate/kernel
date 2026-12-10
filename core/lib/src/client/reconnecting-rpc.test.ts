import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ITX_SILENCE } from "../lib.ts";
import { ASK_LINE_EVERY_MS, createReconnectingRpcSession } from "./reconnecting-rpc.ts";

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static dialled: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  closedWith: number | null = null;
  listeners: Record<string, ((ev?: unknown) => void)[]> = {};
  constructor() { FakeSocket.dialled.push(this); }
  close(code?: number) { this.readyState = 3; this.closedWith = code ?? 1000; }
  addEventListener(type: string, fn: (ev?: unknown) => void) { (this.listeners[type] ??= []).push(fn); }
  removeEventListener() {}
  receive() { for (const fn of this.listeners.message ?? []) fn({ data: "[]" }); }
}

const open = (heartbeat: () => Promise<unknown>) =>
  createReconnectingRpcSession({
    url: "wss://mind.example/api",
    WebSocketImpl: FakeSocket,
    createRpcSession: () => ({}),
    heartbeat,
  });
// A line whose way out is dead: the page's asks go unanswered.
const unanswered = () => new Promise(() => {});

beforeEach(() => { vi.useFakeTimers(); FakeSocket.dialled = []; });
afterEach(() => { vi.useRealTimers(); });

test("a page replaces a line that stops answering within answerWithinMs, though frames still arrive on it", async () => {
  const conn = open(unanswered);
  await vi.advanceTimersByTimeAsync(0);
  expect(conn.session.get().state).toBe("open");
  const frames = setInterval(() => FakeSocket.dialled[0]!.receive(), 1_000);

  await vi.advanceTimersByTimeAsync(ITX_SILENCE.answerWithinMs - 1);
  expect(FakeSocket.dialled).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(FakeSocket.dialled[0]!.closedWith).toBe(4003);
  expect(FakeSocket.dialled).toHaveLength(2);
  clearInterval(frames);
  conn.dispose();
});

test("a line that answers keeps its socket", async () => {
  const heartbeat = vi.fn(async () => true);
  const conn = open(heartbeat);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(FakeSocket.dialled).toHaveLength(1);
  expect(heartbeat).toHaveBeenCalledTimes(60_000 / ASK_LINE_EVERY_MS);
  conn.dispose();
});

test("probe() asks the line at once", async () => {
  const conn = open(unanswered);
  await vi.advanceTimersByTimeAsync(1_000);
  conn.session.probe();
  await vi.advanceTimersByTimeAsync(ASK_LINE_EVERY_MS);
  expect(FakeSocket.dialled[0]!.closedWith).toBe(4003);
  expect(FakeSocket.dialled).toHaveLength(2);
  conn.dispose();
});
