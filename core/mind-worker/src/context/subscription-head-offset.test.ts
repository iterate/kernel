// subscription-head-offset.test.ts — a live callback's subscription "from now" names the offset it
// attached at (core/itx/src/iterate-context.ts `SubscriptionHandleRpcTarget.headOffset`), in
// workerd (./fixtures/live-subscription-wake.ts): a page whose socket cuts before its first push
// reads what it missed from there, where a new subscription would start past it.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const ROOM = "/rooms/head";

test(
  "a socket cut before the first push loses no event: it is above the handle's headOffset",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const writer = await session(runtime);
    for (const n of [1, 2, 3])
      await writer.cd(ROOM).append({ type: "demo/noted", payload: { n } });
    const head = await lastDurableOffset(writer);
    // an ephemeral takes an offset too, which the context's next incarnation gives again
    const [ephemeral] = (await writer
      .cd(ROOM)
      .append({ type: "demo/typing", ephemeral: true, payload: {} })) as { offset: number }[];
    expect(ephemeral!.offset).toBeGreaterThan(head);

    const page = await session(runtime);
    const got: number[] = [];
    const handle = await page.cd(ROOM).subscribe({
      consumes: ["demo/noted"],
      target: (events: unknown[]) => {
        for (const event of events as { payload: { n: number } }[]) got.push(event.payload.n);
      },
    });
    const headOffset = await handle.headOffset;
    expect(headOffset).toBe(head);

    // the cut, then the event that the page was away for
    page[Symbol.dispose]();
    await writer.cd(ROOM).append({ type: "demo/noted", payload: { n: 4 } });

    const again = await session(runtime);
    const missed = await again.cd(ROOM).readEvents(headOffset, 100);
    expect(
      missed.events.filter(({ type }) => type === "demo/noted").map(({ payload }) => payload.n),
    ).toEqual([4]);
    expect(got).toEqual([]);
    // what a subscription from the new head would have started past
    const fresh = await again.cd(ROOM).subscribe({ consumes: ["demo/noted"], target: () => {} });
    expect(await fresh.headOffset).toBeGreaterThan(headOffset);
  },
);

type Session = {
  cd(path: string): Session;
  append(event: { type: string; ephemeral?: true; payload: unknown }): Promise<unknown>;
  readEvents(
    afterOffset: number,
    limit: number,
  ): Promise<{
    events: { type: string; offset: number; ephemeral?: true; payload: { n: number } }[];
  }>;
  subscribe(input: {
    consumes: string[];
    target: (events: unknown[]) => void;
  }): Promise<{ headOffset: number | Promise<number> }>;
  [Symbol.dispose](): void;
};

async function lastDurableOffset(itx: Session): Promise<number> {
  const { events } = await itx.cd(ROOM).readEvents(0, 100);
  return events.filter((event) => !event.ephemeral).at(-1)!.offset;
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
