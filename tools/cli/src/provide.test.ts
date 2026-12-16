import { expect, test, vi } from "vitest";
import { RpcTarget } from "capnweb";
import { runProvide } from "./provide.ts";
import type { MindConnection } from "./node.ts";

test("a standalone gadget starts a fresh factory on lend loss and aborts each retired grant", async () => {
  const signals: AbortSignal[] = [];
  const publish = vi.fn(async (_name, _target, _options) => ({
    lendEnded: async () => "registration ended",
    [Symbol.dispose]() {},
  }));
  const connection = () => ({
    address: "mind.example",
    itx: { provide: publish, whoami: async () => ({ path: "/" }) },
    closed: new Promise(() => {}),
    [Symbol.dispose]() {},
  }) as unknown as MindConnection;
  const reconnect = vi.fn(async (): Promise<MindConnection> => {
    expect(signals[0]!.aborted).toBe(true);
    throw Error("offline");
  });
  reconnect.mockImplementationOnce(async () => {
    expect(signals[0]!.aborted).toBe(true);
    return connection();
  });
  const typescript = "interface Actor { health(): Promise<boolean> }";
  await expect(runProvide({
    name: "example",
    connection: connection(),
    reconnect, reconnectDelaysMs: [1], report() {},
    file: {
      gadget: "custom", typescript,
      provide({ signal, rpcTargetOf }) {
        signals.push(signal);
        expect(rpcTargetOf({ close() {} })).toBeInstanceOf(RpcTarget);
        return { health: () => !signal.aborted };
      },
    },
  })).rejects.toThrow("could not reconnect");
  expect(signals).toHaveLength(2);
  expect(signals[0]).not.toBe(signals[1]);
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(publish).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledWith("itx.example", expect.any(RpcTarget), { gadget: "custom", typescript });
});

test("renewal retires the grant immediately, drains direct calls and stops on revocation", async () => {
  const grants: AbortSignal[] = [];
  const connections: AbortSignal[] = [];
  const old = Promise.withResolvers<string>();
  const current = Promise.withResolvers<string>();
  const connection = (ended: typeof old) => ({
    address: "mind.example",
    itx: {
      async provide() {
        if (ended === current) old.resolve("replaced");
        return { lendEnded: () => ended.promise, [Symbol.dispose]() {} };
      },
      whoami: async () => ({ path: "/" }),
    },
    closed: new Promise(() => {}),
    [Symbol.dispose]() {},
  }) as unknown as MindConnection;
  const reconnect = vi.fn(async () => connection(current));
  const pending = runProvide({
    name: "example",
    connection: connection(old),
    reconnect, reconnectDelaysMs: [], report() {},
    endsAt: () => grants.length === 1 ? Date.now() : undefined,
    renewBeforeMs: 1, retireAfterMs: 5000,
    file: {
      gadget: "mac",
      provide({ signal, connectionSignal }) {
        grants.push(signal);
        connections.push(connectionSignal);
        return { health: () => !signal.aborted };
      },
    },
  });
  await vi.waitFor(() => expect(grants[0]?.aborted).toBe(true));
  expect(connections[0]!.aborted).toBe(false);
  expect(grants[1]!.aborted).toBe(false);
  current.resolve("gadget registration revoked");
  await pending;
  expect(reconnect).toHaveBeenCalledOnce();
  expect(connections.every(signal => signal.aborted)).toBe(true);
  expect(grants.every(signal => signal.aborted)).toBe(true);
});
