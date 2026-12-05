// device-lend-facts.test.ts — a device's lend says its start and its end on /devices/<name>, in
// workerd (./fixtures/live-subscription-wake.ts: the real context's class and a member's capnweb
// session), so that a page follows a person's devices and asks nobody again
// (core/itx/src/iterate-context-durable-object.ts `#sayLendConnected`).
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const CONNECTED = "events.iterate.com/devices/lend-connected";
const ENDED = "events.iterate.com/devices/lend-ended";

test(
  "a device's lend says one fact when it connects and one when it ends, to a follower that came before; a context's reset that its lender dials back says neither",
  { timeout: 90_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime);
    // a follow alone bears no context
    await itx.cd("/devices/demo.mac").append({ type: "demo/opened", payload: {} });
    const said: { type: string; payload: Record<string, unknown> }[] = [];
    await itx.cd("/devices/demo.mac").subscribe({
      name: "page",
      consumes: [CONNECTED, ENDED],
      target: (events) => said.push(...(events as typeof said)),
    });

    const lend = await itx.provide("itx.demo.mac", new Mac(), { device: true });
    await until(() => said.length === 1);
    // who lends by their id alone: no address rides the fact
    expect(said[0]).toMatchObject({
      type: CONNECTED,
      payload: { rpcStubKey: "itx.demo.mac", actor: "usr_aaaaabbbbbccccc" },
    });
    expect(JSON.stringify(said[0])).not.toContain("member@mind.example");

    await get(runtime, "/die?context=/");
    expect(await itx.demo.mac.ping()).toBe("pong");
    // the root did wake again, and its lender's relay dialed back to it
    const { events: root } = await itx.readEvents(0, 100);
    expect(root.filter(({ type }) => type === "events.iterate.com/itx/woken")).toHaveLength(2);
    lend[Symbol.dispose]();
    await until(() => said.length === 2);
    expect(said[1]).toMatchObject({
      type: ENDED,
      payload: { rpcStubKey: "itx.demo.mac", reason: "closed" },
    });

    // a lend that is no device's says nothing there, and nobody else says a device's facts
    using other = await itx.provide("itx.demo.phone", new Mac());
    expect(await itx.demo.phone.ping()).toBe("pong");
    await expect(
      itx.cd("/devices/demo.mac").append({ type: CONNECTED, payload: { rpcStubKey: "itx.x" } }),
    ).rejects.toThrow(/the platform's own fact/);
    await expect(
      itx.cd("/rooms/a").provide("itx.demo.mac", new Mac(), { device: true }),
    ).rejects.toThrow(/on the mind's root/);
    const { events } = await itx.cd("/devices/demo.mac").readEvents(0, 100);
    expect(events.filter(({ type }) => type === CONNECTED || type === ENDED)).toHaveLength(2);
    expect(said).toHaveLength(2);
    void other;
  },
);

class Mac extends RpcTarget {
  ping() {
    return "pong";
  }
}

type Lend = { [Symbol.dispose](): void };
type Session = {
  cd(path: string): Session;
  append(event: { type: string; payload: unknown }): Promise<unknown>;
  readEvents(afterOffset: number, limit: number): Promise<{ events: { type: string }[] }>;
  subscribe(input: {
    name: string;
    consumes: string[];
    target: (events: unknown[]) => void;
  }): Promise<unknown>;
  provide(match: string, target: RpcTarget, options?: { device?: true }): Promise<Lend>;
  demo: { mac: { ping(): Promise<string> }; phone: { ping(): Promise<string> } };
};

async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("it did not come within 10 s");
}

async function session(runtime: Miniflare): Promise<Session> {
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return newWebSocketRpcSession<Session>(`${origin}/page`) as unknown as Session;
}

async function get(runtime: Miniflare, path: string): Promise<string> {
  return (await runtime.dispatchFetch(`http://mind.example${path}`)).text();
}

async function mind() {
  const fixture = await build({
    entryPoints: [
      fileURLToPath(new URL("./fixtures/live-subscription-wake.ts", import.meta.url).href),
    ],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: {
              "worker.js": { type: "esm" as const, contents: fixture.outputFiles[0]!.text },
            },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}
