// live-subscription-wake.test.ts — a live callback's subscription across a context's sleep, in
// workerd (./fixtures/live-subscription-wake.ts): the real context's class, a client's capnweb
// session, and the runtime's own hibernation of the pager's socket. At each wake the context ends
// the subscription pagers that no row names (core/itx/src/iterate-context-durable-object.ts
// `#endLiveSubscriptionsWithNoRow`): this shows that it ends the one whose row went with the sleep,
// and no other.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

const WOKEN = "events.iterate.com/itx/woken";
// the runtime's limit of a socket's attachment (16 KiB, `/attachment-limit` measures it)
const ATTACHMENT_LIMIT = 16_384;

test(
  "after a context's sleep, a live subscription whose row its pager kept delivers on, one whose row did not fit is ended with the reason, and one that is new at the wake is not ended",
  { timeout: 90_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime);
    expect(await get(runtime, "/attachment-limit?context=/rooms/probe")).toBeLessThan(
      ATTACHMENT_LIMIT,
    );

    // (a) a row that fits its pager's attachment, and (b) one that does not: it lives while the
    // context is resident. Each context is born first: a follow alone bears none
    for (const path of ["/rooms/fits", "/rooms/too-long", "/rooms/read-only"])
      await itx.cd(path).append({ type: "demo/opened", payload: {} });
    const fits = await subscribed(itx, "/rooms/fits", "fits", ["demo/noted"]);
    const manyTypes = Array.from(
      { length: 400 },
      (_, index) => `demo/a-type-with-a-long-name-so-that-the-row-is-over-the-limit/${index}`,
    );
    expect(JSON.stringify(manyTypes).length).toBeGreaterThan(ATTACHMENT_LIMIT);
    const tooLong = await subscribed(itx, "/rooms/too-long", "too-long", [
      "demo/noted",
      ...manyTypes,
    ]);
    // (d) the same, at a context that only a read wakes
    const readOnly = await subscribed(itx, "/rooms/read-only", "read-only", [
      "demo/noted",
      ...manyTypes,
    ]);
    // (c) a context that lived, with no subscription
    await itx.cd("/rooms/new").append({ type: "demo/noted", payload: { n: 0 } });
    expect(await get(runtime, "/pagers?context=/rooms/fits")).toEqual([
      { rpcStubKey: "subscription:fits", holdsRow: true },
    ]);
    expect(await get(runtime, "/pagers?context=/rooms/too-long")).toEqual([
      { rpcStubKey: "subscription:too-long", holdsRow: false },
    ]);

    // THE SLEEP: the runtime hibernates an object that has its sockets alone after 10 s with no
    // entry, and nothing says so to anyone, so this waits by the clock. The wake records below
    // show that each context did sleep. /rooms/new has no socket to be kept for: it is ended.
    await get(runtime, "/die?context=/rooms/new");
    await new Promise((resolve) => setTimeout(resolve, 16_000));

    // (a) the pager is the same one, the next event is delivered, and nothing is ended
    await itx.cd("/rooms/fits").append({ type: "demo/noted", payload: { n: 1 } });
    await until(() => fits.got.length === 1);
    await until(async () => (await wakes(itx, "/rooms/fits")) === 2);
    expect(await get(runtime, "/pagers?context=/rooms/fits")).toEqual([
      { rpcStubKey: "subscription:fits", holdsRow: true },
    ]);

    // (b) the row went with the sleep: the pager is closed as a lend that is over, and the handle
    // says so
    await itx.cd("/rooms/too-long").append({ type: "demo/noted", payload: { n: 1 } });
    await until(() => tooLong.ended !== undefined);
    expect(tooLong.ended).toBe("ended at the context (no row of it names this subscription now)");
    expect(tooLong.got).toEqual([]);
    await until(async () => (await wakes(itx, "/rooms/too-long")) === 2);
    expect(await get(runtime, "/pagers?context=/rooms/too-long")).toEqual([]);

    // (d) a wake that only reads stores no record, and is said: the pager whose row went is ended
    await itx.cd("/rooms/read-only").readEvents(0, 1);
    await until(() => readOnly.ended !== undefined);
    expect(readOnly.ended).toBe("ended at the context (no row of it names this subscription now)");
    expect(await get(runtime, "/pagers?context=/rooms/read-only")).toEqual([]);
    expect(await wakes(itx, "/rooms/read-only")).toBe(1);

    // (c) the wake's first entry is the attach of a new subscription: the wake record and the row
    // are of one turn, and the pager stays
    const fresh = await subscribed(itx, "/rooms/new", "new", ["demo/noted"]);
    await until(async () => (await wakes(itx, "/rooms/new")) === 2);
    await itx.cd("/rooms/new").append({ type: "demo/noted", payload: { n: 1 } });
    await until(() => fresh.got.length === 1);
    expect(await get(runtime, "/pagers?context=/rooms/new")).toEqual([
      { rpcStubKey: "subscription:new", holdsRow: true },
    ]);

    expect(await get(runtime, "/ended-with-no-row?context=/rooms/fits")).toEqual([
      "subscription:too-long",
      "subscription:read-only",
    ]);
    expect([fits.ended, fresh.ended]).toEqual([undefined, undefined]);
  },
);

type Session = {
  cd(path: string): Session;
  append(event: { type: string; payload: unknown }): Promise<unknown>;
  readEvents(afterOffset: number, limit: number): Promise<{ events: { type: string }[] }>;
  subscribe(input: {
    name: string;
    consumes: string[];
    target: (events: unknown[]) => void;
  }): Promise<{ lendEnded(): Promise<string> }>;
};

/** A live callback's subscription at `path`: the `n` of each event it got, and why it ended. */
async function subscribed(itx: Session, path: string, name: string, consumes: string[]) {
  const room = { path, got: [] as number[], ended: undefined as string | undefined };
  const handle = await itx.cd(path).subscribe({
    name,
    consumes,
    target: (events: unknown[]) => {
      for (const event of events as { type: string; payload: { n: number } }[])
        if (event.type === "demo/noted") room.got.push(event.payload.n);
    },
  });
  void handle.lendEnded().then(
    (why) => (room.ended = why),
    (error: unknown) => (room.ended = `refused: ${String(error)}`),
  );
  return room;
}

/** How many times the context at `path` woke, by its own log. A wake's record is written a turn
 *  after the entry that woke it (`#wakeForACall`). */
async function wakes(itx: Session, path: string): Promise<number> {
  const { events } = await itx.cd(path).readEvents(0, 100);
  return events.filter(({ type }) => type === WOKEN).length;
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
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
