import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { RpcTarget } from "capnweb";
import { importProvidedFile, runProvide } from "./provide.ts";
import type { MindConnection } from "./node.ts";

test("each lost standalone registration gets one fresh factory attempt, and failure stops recovery", async () => {
  const signals: AbortSignal[] = [];
  const connections: AbortSignal[] = [];
  const publish = vi.fn(async (_name, _target, _options) => ({
    lendEnded: async () => "lost",
    [Symbol.dispose]() {},
  }));
  const connection = () => ({
    address: "mind.example",
    itx: { provide: publish, whoami: async () => ({ path: "/" }) },
    closed: new Promise(() => {}),
    [Symbol.dispose]() {},
  }) as unknown as MindConnection;
  const reconnect = vi.fn(async (): Promise<MindConnection> => {
    expect(signals.at(-1)!.aborted).toBe(true);
    expect(connections.at(-1)!.aborted).toBe(false);
    if (signals.length >= 3) throw Error("offline");
    return connection();
  });
  const typescript = "interface Actor { health(): Promise<boolean> }";
  await expect(runProvide({
    name: "example",
    connection: connection(),
    reconnect, reconnectDelaysMs: [1, 1], report() {},
    file: {
      gadget: "custom", typescript,
      provide({ signal, connectionSignal, rpcTargetOf }) {
        signals.push(signal);
        connections.push(connectionSignal);
        expect(rpcTargetOf({ close() {} })).toBeInstanceOf(RpcTarget);
        return { health: () => !signal.aborted };
      },
    },
  })).rejects.toThrow("could not reconnect");
  expect(new Set(signals).size).toBe(3);
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(connections.every(signal => signal.aborted)).toBe(true);
  expect(reconnect).toHaveBeenCalledTimes(3);
  expect(publish).toHaveBeenCalledTimes(3);
  expect(publish).toHaveBeenNthCalledWith(1, "itx.example", expect.any(RpcTarget), { gadget: "custom", typescript });
  for (const n of [2, 3])
    expect(publish).toHaveBeenNthCalledWith(n, "itx.example", expect.any(RpcTarget), { gadget: "custom", typescript, onlyFromItself: true });
});

test("renewal retires the grant immediately, drains direct calls and stops on revocation", async () => {
  const grants: AbortSignal[] = [];
  const connections: AbortSignal[] = [];
  const old = Promise.withResolvers<string>();
  const current = Promise.withResolvers<string>();
  const connection = (ended: typeof old) => ({
    address: "mind.example",
    itx: {
      async provide(_name: string, _target: unknown, options: unknown) {
        expect(options).toEqual({ gadget: "mac", presentation: { title: "Mac", room: "/agents/main" } });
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
    append: async () => {},
    file: {
      gadget: "mac", presentation: { title: "Mac", room: "/agents/main" },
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
  current.resolve("revoked");
  await pending;
  expect(reconnect).toHaveBeenCalledOnce();
  expect(connections.every(signal => signal.aborted)).toBe(true);
  expect(grants.every(signal => signal.aborted)).toBe(true);
});

test.each(["revoked", "replaced", "closed", "recalled"] as const)("terminal %s returns its code without reconnecting", async (reason) => {
  let grant!: AbortSignal;
  let transport!: AbortSignal;
  const reconnect = vi.fn();
  const connection = {
    address: "mind.example",
    itx: { provide: async () => ({ lendEnded: async () => reason, [Symbol.dispose]() {} }), whoami: async () => ({ path: "/" }) },
    closed: new Promise(() => {}),
    [Symbol.dispose]() {},
  } as unknown as MindConnection;
  await expect(runProvide({
    name: "example", connection, reconnect, report() {},
    file: {
      gadget: "mac",
      provide({ signal, connectionSignal }) { grant = signal; transport = connectionSignal; return { health: () => !signal.aborted }; },
    },
  })).resolves.toBe(reason);
  expect(reconnect).not.toHaveBeenCalled();
  expect(grant.aborted).toBe(true);
  expect(transport.aborted).toBe(true);
});

test("revoking the old grant while renewal reconnect is pending prevents providing and disposes the late connection", async () => {
  let grants = 0;
  let grant!: AbortSignal;
  let transport!: AbortSignal;
  const oldEnded = Promise.withResolvers<string>();
  const reconnecting = Promise.withResolvers<MindConnection>();
  const lateProvide = vi.fn();
  const lateDispose = vi.fn();
  const old = {
    address: "mind.example",
    itx: { provide: async () => ({ lendEnded: () => oldEnded.promise, [Symbol.dispose]() {} }), whoami: async () => ({ path: "/" }) },
    closed: new Promise(() => {}),
    [Symbol.dispose]() {},
  } as unknown as MindConnection;
  const late = { address: "mind.example", itx: { provide: lateProvide, whoami: async () => ({ path: "/" }) }, closed: new Promise(() => {}), [Symbol.dispose]: lateDispose } as unknown as MindConnection;
  const reconnect = vi.fn(() => reconnecting.promise);
  const pending = runProvide({
    name: "example", connection: old, reconnect, reconnectDelaysMs: [], report() {},
    endsAt: () => (grants === 1 ? Date.now() : undefined),
    renewBeforeMs: 1, retireAfterMs: 5000,
    file: { gadget: "mac", provide({ signal, connectionSignal }) { grants += 1; grant = signal; transport = connectionSignal; return { health: () => !signal.aborted }; } },
  });
  await vi.waitFor(() => expect(reconnect).toHaveBeenCalledOnce());
  oldEnded.resolve("revoked");
  await vi.waitFor(() => expect(grant.aborted).toBe(true));
  reconnecting.resolve(late);
  await expect(pending).resolves.toBe("revoked");
  await vi.waitFor(() => expect(lateDispose).toHaveBeenCalledOnce());
  expect(lateProvide).not.toHaveBeenCalled();
  expect(grants).toBe(1);
  expect(transport.aborted).toBe(true);
});

test("importProvidedFile reads optional presentation and rejects an invalid room", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iterate-provide-"));
  const valid = join(dir, "valid.mjs");
  const presentation = { title: "Desk Mac", icon: "mac", detail: "status", room: "/rooms/desk" };
  try {
    writeFileSync(valid, `export const gadget = "mac";\nexport const presentation = ${JSON.stringify(presentation)};\nexport default () => ({ ping: () => true });\n`);
    const loaded = await importProvidedFile(valid);
    expect(loaded.gadget).toBe("mac");
    expect(loaded.presentation).toEqual(presentation);
    for (const [file, room] of [["relative.mjs", "rooms/desk"], ["traversal.mjs", "/rooms/../desk"]] as const) {
      const path = join(dir, file);
      writeFileSync(path, `export const gadget = "mac";\nexport const presentation = { room: ${JSON.stringify(room)} };\nexport default () => ({ ping: () => true });\n`);
      await expect(importProvidedFile(path)).rejects.toThrow(/absolute presentation room/i);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
