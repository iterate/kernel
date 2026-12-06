// lend-handover.test.ts — a lender's handover in workerd (./fixtures/live-subscription-wake.ts): a
// bridge lends its name again over a new connection before its sign-in ends (core/lib/src/cli/provide.ts
// "THE HANDOVER"), and the context replaces the old pager with the new one. On 6 Dec 2026 a call that
// was on its way through the old lend failed RPC_STUB_OFFLINE ("was returned (its pager closed)
// mid-invoke") at every such handover of itx.claudeShortcut.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const ROOM = "/bridges/handover";

test(
  "a call on its way through a lend that a newer lend of its name replaced is answered by the old lender, and the next call goes to the new one",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const oldLender = await session(runtime);
    const newLender = await session(runtime);
    const caller = await session(runtime);

    const old = new Slow("old");
    const oldLend = await oldLender.cd(ROOM).provide("itx.demo.slow", old);
    let oldLendEnded: string | undefined;
    void oldLend.lendEnded().then((reason) => (oldLendEnded = reason));

    const onItsWay = caller
      .cd(ROOM)
      .demo.slow.answer()
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error: String(error) }),
      );
    await until(async () => old.calls === 1);

    await newLender.cd(ROOM).provide("itx.demo.slow", new Slow("new"));
    await until(async () => oldLendEnded !== undefined);
    expect(oldLendEnded).toMatch(/was returned/);

    old.release();
    expect(await onItsWay).toEqual({ value: "old" });
    expect(await caller.cd(ROOM).demo.slow.answer()).toBe("new");
    expect(old.calls).toBe(1);
  },
);

test(
  "the old lender closing its connection at the handover is what cut the call on its way",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const oldLender = await session(runtime);
    const newLender = await session(runtime);
    const caller = await session(runtime);

    const old = new Slow("old");
    const oldLend = await oldLender.cd(ROOM).provide("itx.demo.slow", old);
    const onItsWay = caller
      .cd(ROOM)
      .demo.slow.answer()
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error: String(error) }),
      );
    await until(async () => old.calls === 1);

    await newLender.cd(ROOM).provide("itx.demo.slow", new Slow("new"));
    await oldLend.lendEnded();
    (oldLender as unknown as Disposable)[Symbol.dispose]();
    // prd's words were "was returned (its pager closed)": which end the relay hears of first sets them
    expect(await onItsWay).toEqual({
      error: expect.stringMatching(/RPC_STUB_OFFLINE|mid-invoke/),
    });
  },
);

test(
  "the body of an answer that the old lender streams is read whole after a newer lend replaced it",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const oldLender = await session(runtime);
    const newLender = await session(runtime);
    const caller = await session(runtime);

    let push!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => void (push = controller),
    });
    await oldLender.cd(ROOM).provide("itx.demo.streams", new Streams(body));
    const answer = await caller.cd(ROOM).demo.streams.answer();
    push.enqueue(new TextEncoder().encode("before "));

    await newLender.cd(ROOM).provide("itx.demo.streams", new Streams(new ReadableStream()));
    push.enqueue(new TextEncoder().encode("after"));
    push.close();
    expect(await new Response(answer).text()).toBe("before after");
  },
);

class Streams extends RpcTarget {
  readonly #body: ReadableStream<Uint8Array>;
  constructor(body: ReadableStream<Uint8Array>) {
    super();
    this.#body = body;
  }
  answer(): ReadableStream<Uint8Array> {
    return this.#body;
  }
}

class Slow extends RpcTarget {
  calls = 0;
  #release = () => {};
  readonly #released = new Promise<void>((resolve) => (this.#release = resolve));
  readonly name: string;
  constructor(name: string) {
    super();
    this.name = name;
  }
  release() {
    this.#release();
  }
  async answer(): Promise<string> {
    this.calls += 1;
    if (this.name === "old") await this.#released;
    return this.name;
  }
}

type Lend = { lendEnded(): Promise<string> };
type Session = {
  cd(path: string): Session;
  provide(match: string, target: RpcTarget): Promise<Lend>;
  demo: {
    slow: { answer(): Promise<string> };
    streams: { answer(): Promise<ReadableStream<Uint8Array>> };
  };
};

async function until(done: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("it did not come within 10 s");
}

async function session(runtime: Miniflare): Promise<Session> {
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return newWebSocketRpcSession<Session>(`${origin}/page`) as unknown as Session;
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
              "worker.js": {
                type: "esm" as const,
                contents: fixture.outputFiles[0]!.text,
              },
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
            IterateContextDurableObject: {
              type: "durable-object",
              storage: "sqlite",
            },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  return Object.assign(runtime, {
    [Symbol.asyncDispose]: () => runtime.dispose(),
  });
}
