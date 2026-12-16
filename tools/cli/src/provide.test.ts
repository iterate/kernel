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
