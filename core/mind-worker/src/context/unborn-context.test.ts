// unborn-context.test.ts — a wait, a read and a follow of a path that has no context do not bear
// it, in workerd (./fixtures/unborn-context.ts): the context's log stays empty, and the first
// append that lands there bears it and reaches whoever waits or follows.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const CREATED = "events.iterate.com/itx/created";
const READY = "demo/ready";

test(
  "a wait on a path with no context times out as a wait does and leaves no context; an append there bears it and ends the wait",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime);
    const context = itx.cd("/captures/none");

    await expect(context.waitForEvent({ type: READY, timeoutMs: 200 })).rejects.toThrow(
      /WAIT_TIMEOUT|no "demo\/ready" event/,
    );
    expect(await context.readEvents(0, 10)).toMatchObject({ events: [] });
    expect(await get(runtime, "/read?context=/captures/none")).toMatchObject({ events: [] });
    expect(await rows(runtime, "/captures/none")).toEqual([]);

    const waited = context.waitForEvent({ type: READY, timeoutMs: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await rows(runtime, "/captures/none")).toEqual([]);
    await itx.cd("/captures/none").append({ type: READY, payload: { n: 1 } });
    expect(await waited).toMatchObject({ type: READY, payload: { n: 1 } });
    const log = await rows(runtime, "/captures/none");
    expect(log[0]).toEqual({ offset: 1, type: CREATED });
    expect(log.at(-1)?.type).toBe(READY);
  },
);

test(
  "a follow of a path with no context leaves no context, even when it ends; an append there bears it and is delivered",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime);

    const left = await itx
      .cd("/captures/left")
      .subscribe({ name: "left", consumes: [READY], target: () => {} });
    left[Symbol.dispose]();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await rows(runtime, "/captures/left")).toEqual([]);

    const got: unknown[] = [];
    await itx.cd("/captures/followed").subscribe({
      name: "followed",
      consumes: [READY],
      target: (events) => got.push(...events),
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await rows(runtime, "/captures/followed")).toEqual([]);
    await itx.cd("/captures/followed").append({ type: READY, payload: { n: 1 } });
    await until(() => got.length === 1);
    expect(got[0]).toMatchObject({ type: READY, payload: { n: 1 } });
    expect((await rows(runtime, "/captures/followed"))[0]).toEqual({ offset: 1, type: CREATED });
  },
);

test(
  "loaded code's append of an ephemeral alone, the row of its follow, leaves no context; a durable one bears it",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const ephemeral = {
      type: "events.iterate.com/itx/subscription-configured",
      ephemeral: true,
      payload: { name: "follow", target: ["itx", "builtins", "rpcStubs", ["get", "subscription:follow"]] },
    };
    expect(await appendAsCode(runtime, "/captures/code", ephemeral)).toMatchObject({ ok: true });
    expect(await rows(runtime, "/captures/code")).toEqual([]);
    expect(
      await appendAsCode(runtime, "/captures/code", { type: READY, payload: { n: 1 } }),
    ).toMatchObject({ ok: true });
    const log = await rows(runtime, "/captures/code");
    expect(log[0]).toEqual({ offset: 1, type: CREATED });
    expect(log.at(-1)?.type).toBe(READY);
  },
);

test(
  "filtered and descending readEvents work over capnweb and itx.cd on real DO SQLite without bearing an unborn context",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime);
    const unborn = itx.cd("/captures/unborn-filtered");
    expect(
      await unborn.readEvents(0, 10, { types: [READY], before: true }),
    ).toMatchObject({ events: [], scannedThroughOffset: 0, atHead: true, atStart: true });
    expect(await rows(runtime, "/captures/unborn-filtered")).toEqual([]);

    const chat = itx.cd("/captures/chat");
    await chat.append({ type: "demo/noise", payload: { n: 1 } });
    await chat.append({ type: READY, payload: { n: 2 } });
    await chat.append({ type: "demo/noise", payload: { n: 3 } });
    await chat.append({ type: READY, payload: { n: 4 } });
    await chat.append({ type: "demo/noise", payload: { n: 5 } });

    const newest = await chat.readEvents(0, 1, { types: [READY], before: true });
    expect(newest.events).toMatchObject([{ type: READY, payload: { n: 4 } }]);
    expect(newest.atHead).toBe(true);
    expect(newest.atStart).toBe(false);

    const older = await chat.readEvents(0, 1, {
      types: [READY],
      before: newest.scannedThroughOffset,
    });
    expect(older.events).toMatchObject([{ type: READY, payload: { n: 2 } }]);
    expect(older.atHead).toBe(false);

    const forward = await chat.readEvents(0, 10, { types: [READY] });
    expect(forward.events).toMatchObject([
      { type: READY, payload: { n: 2 } },
      { type: READY, payload: { n: 4 } },
    ]);
    expect(forward.atHead).toBe(true);
  },
);

async function appendAsCode(runtime: Miniflare, path: string, event: object): Promise<unknown> {
  return get(
    runtime,
    `/append-as-code?context=${path}&event=${encodeURIComponent(JSON.stringify(event))}`,
  );
}

type Session = {
  cd(path: string): Session;
  append(event: { type: string; payload: unknown }): Promise<unknown>;
  readEvents(
    afterOffset: number,
    limit: number,
    options?: { types?: string[]; before?: number | true },
  ): Promise<{
    events: { type: string; payload?: unknown; offset?: number }[];
    scannedThroughOffset: number;
    atHead: boolean;
    atStart?: boolean;
  }>;
  waitForEvent(filter: { type: string; timeoutMs: number }): Promise<unknown>;
  subscribe(input: {
    name: string;
    consumes: string[];
    target: (events: unknown[]) => void;
  }): Promise<Disposable>;
};

async function rows(runtime: Miniflare, path: string): Promise<{ offset: number; type: string }[]> {
  return (await get(runtime, `/rows?context=${path}`)) as { offset: number; type: string }[];
}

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

async function get(runtime: Miniflare, path: string): Promise<unknown> {
  const response = await runtime.dispatchFetch(`http://mind.example${path}`);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/unborn-context.ts", import.meta.url).href)],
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
