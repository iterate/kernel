import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PROBE_TIMEOUT_MS, createReconnectingRpcSession } from "./reconnecting-rpc.ts";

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

const open = (probe: () => Promise<unknown>) =>
  createReconnectingRpcSession({
    url: "wss://mind.example/api",
    WebSocketImpl: FakeSocket,
    createRpcSession: () => ({}),
    probe,
  });
// A line whose way out is dead: the page's asks go unanswered.
const unanswered = () => new Promise(() => {});

beforeEach(() => { vi.useFakeTimers(); FakeSocket.dialled = []; });
afterEach(() => { vi.useRealTimers(); });

test.each(["close", "error"])("a socket %s reconnects once without periodic probes", async (event) => {
  const probe = vi.fn(async () => true);
  const conn = open(probe);
  await vi.advanceTimersByTimeAsync(60_000);
  const first = FakeSocket.dialled[0]!;
  first.receive();
  for (const fn of first.listeners[event]!) fn();
  for (const fn of first.listeners.close!) fn();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(FakeSocket.dialled).toHaveLength(2);
  expect(probe).not.toHaveBeenCalled();
  expect(conn.session.get().state).toBe("open");
  conn.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

test("a successful explicit probe does not schedule another", async () => {
  const probe = vi.fn(async () => true);
  const conn = open(probe);
  await vi.advanceTimersByTimeAsync(0);
  conn.session.probe();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(probe).toHaveBeenCalledOnce();
  conn.dispose();
});

test("probe() asks the line at once", async () => {
  const conn = open(unanswered);
  await vi.advanceTimersByTimeAsync(1_000);
  conn.session.probe();
  await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS);
  expect(FakeSocket.dialled[0]!.closedWith).toBe(4003);
  expect(FakeSocket.dialled).toHaveLength(2);
  conn.dispose();
});

test("disposing during a pending resume check clears its deadline", async () => {
  const conn = open(unanswered);
  await vi.advanceTimersByTimeAsync(0);
  conn.session.probe();
  await vi.advanceTimersByTimeAsync(1);
  conn.dispose();
  expect(vi.getTimerCount()).toBe(0);
  expect(FakeSocket.dialled[0]!.closedWith).toBe(1000);
});
