import { expect, it, vi } from "vitest";
import { DurableObjectNameCodec } from "core-itx";
import { SandboxContainer } from "./container.ts";

function sandbox(exec: () => unknown) {
  const container = {
    running: false, images: {}, start() { this.running = true; }, exec: vi.fn(exec),
    destroy: vi.fn(async () => {}), monitor: async () => {},
    setInactivityTimeout() {}, interceptAllOutboundHttp() {}, interceptOutboundHttps() {},
  };
  const ctx = {
    container, id: { name: DurableObjectNameCodec.stringify("/probe") },
    exports: { SandboxEgress: () => ({}) }, storage: { get: async () => null, put: async () => {} },
    blockConcurrencyWhile: (run: () => Promise<void>) => run(),
  } as unknown as DurableObjectState;
  const env = { ITERATE: {
    mindId: "a".repeat(64), controlPlaneHostname: "iterate.test.example", zones: ["test.example"],
    ownerEmails: ["qa@test.example"], topology: "full-cloudflare", signingKey: "test",
    repos: [{ path: "/repos/config", origin: null }], entry: { repo: "/repos/config", module: "worker.ts" },
    gadgetStorage: { mindId: "a".repeat(64), paths: [] },
    reposRemote: "https://git.test.example", kernel: { commit: "a".repeat(40), dirty: false },
  } } as unknown as Cloudflare.Env;
  return { worker: new SandboxContainer(ctx, env), container };
}

it("waits for the first exec to exit and skips the probe on a warm start", async () => {
  const exit = Promise.withResolvers<number>();
  const { worker, container } = sandbox(async () => ({ exitCode: exit.promise }));
  const started = worker.begin();
  await vi.waitFor(() => expect(container.exec).toHaveBeenCalledOnce());
  expect(container.exec).toHaveBeenCalledWith(["true"], { signal: expect.any(AbortSignal) });
  expect(await Promise.race([started, Promise.resolve("waiting")])).toBe("waiting");
  exit.resolve(0);
  await expect(started).resolves.toHaveProperty("image");
  await expect(worker.begin()).resolves.toBeNull();
  expect(container.exec).toHaveBeenCalledOnce();
});

it("reports a startup failure and destroys the failed container", async () => {
  const { worker, container } = sandbox(async () => ({ exitCode: Promise.resolve(0) }));
  container.exec.mockRejectedValueOnce(new Error("startup failed"));
  await expect(worker.begin()).rejects.toThrow("startup failed");
  expect(container.exec).toHaveBeenCalledOnce();
  expect(container.destroy).toHaveBeenCalledOnce();
});
