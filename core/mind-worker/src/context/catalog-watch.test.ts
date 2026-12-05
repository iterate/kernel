// catalog-watch.test.ts — `itx.contexts.watch` in workerd (./fixtures/catalog-watch.ts): a client
// with one capnweb connection and a callback, real contexts that say what they are through their
// own logs, the object that accepts their awake sockets with its SQLite, and the hibernation API's
// sockets between them. Nothing here writes a row of the catalog: every row comes from a context's
// `events.iterate.com/itx/described` on its own log, as it does in a mind.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession } from "capnweb";
import type {
  CatalogAwakeRow,
  CatalogCursor,
  CatalogFrame,
  CatalogQuery,
  CatalogRow,
  CatalogWatches,
  ContextListing,
} from "iterate/api";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

test.for([
  { ends: "the mind's own Worker, as a page's /itx does", path: "/page" },
  { ends: "the boundary, as the API's does", path: "/" },
])(
  "a session that ends in $ends: the answer and then each change come to the watcher's callback",
  { timeout: 60_000 },
  async ({ path }) => {
    await using runtime = await mind();
    using itx = await session(runtime, path);
    await described(itx, "/tasks/one", { status: "open", title: "One" });
    await described(itx, "/tasks/two", { status: "closed", title: "Two" });
    await listed(itx, { "/tasks/one": "open", "/tasks/two": "closed" });

    // 1. the answer: the open task, and no other context. The call resolves when the watcher's
    // function has returned from it, so the answer is here.
    const open = watcher();
    using _watch = await itx.contexts.watch({ where: { status: "open" }, limit: 5 }, open.take);
    expect(open.frames[0]).toMatchObject({
      type: "reset",
      full: false,
      rows: [
        {
          path: "/tasks/one",
          metadata: { status: "open", title: "One" },
          description: "What /tasks/one is for",
          processors: [],
        },
      ],
    });
    // a watched row is the context's listing, with the two times that the orders sort by
    const [one] = open.rows();
    expect(one).toMatchObject({
      activeMs: Date.parse(one!.lastActivityAt || one!.lastEventAt || ""),
      createdMs: Date.parse(one!.createdAt || ""),
      eventCount: expect.any(Number),
      eventTypes: { "events.iterate.com/itx/described": 1 },
    });

    // 2. a context enters the answer: a frame with its row. (A context that works says a little
    // more of itself when it goes quiet, so a frame for a row of the answer may follow any time.)
    await described(itx, "/tasks/two", { status: "open", title: "Two" });
    await open.until((rows) => rows.length === 2);
    expect(open.frames).toContainEqual(
      expect.objectContaining({
        type: "change",
        del: [],
        rows: [expect.objectContaining({ path: "/tasks/two" })],
      }),
    );
    // the newest activity first
    expect(open.rows().map((row) => row.path)).toEqual(["/tasks/two", "/tasks/one"]);

    // 3. a context leaves it: a frame with its path, and no row
    await described(itx, "/tasks/one", { status: "closed", title: "One" });
    await open.until((rows) => rows.length === 1);
    expect(open.frames).toContainEqual(
      expect.objectContaining({ type: "change", del: ["/tasks/one"], rows: [] }),
    );

    // 4. a context that the query does not select reaches this watcher in no frame
    await described(itx, "/tasks/three", { status: "closed" });
    await listed(itx, { "/tasks/three": "closed" });
    await quiet(itx);
    expect(open.frames.flatMap((frame) => frame.rows.map((row) => row.path))).not.toContain(
      "/tasks/three",
    );

    // 5. every frame followed the one before it
    expect(open).toMatchObject({ gaps: [] });
  },
);

test.for([
  { ends: "the mind's own Worker", path: "/page" },
  { ends: "the boundary", path: "/" },
])(
  "one write is one batch for a session that ends in $ends: a watcher of three queries gets their frames together, the last one marked",
  { timeout: 60_000 },
  async ({ path }) => {
    await using runtime = await mind();
    using itx = await session(runtime, path);
    await described(itx, "/tasks/one", { status: "open" });
    await listed(itx, { "/tasks/one": "open" });
    await quiet(itx);
    const batches: string[][] = [];
    let batch: string[] = [];
    const take = (name: string) => (frame: CatalogFrame) => {
      if (frame.type !== "change") return;
      batch.push(name);
      if (frame.more) return;
      batches.push(batch);
      batch = [];
    };
    using _open = await itx.contexts.watch({ where: { status: "open" } }, take("open"));
    using _byPath = await itx.contexts.watch({ under: "/tasks", order: "path" }, take("byPath"));
    using _key = await itx.contexts.watch({ keys: ["/tasks/one"] }, take("key"));
    // five writes, each of which changes all three answers
    for (let round = 1; round <= 5; round++) {
      await described(itx, "/tasks/one", { status: "open", title: `Renamed ${round}` });
      await listed(itx, { "/tasks/one": "open" });
      await quiet(itx);
    }
    await until(() => batches.length >= 5 && batch.length === 0);
    // every batch is whole: no frame of one write came after the frame that ends its batch
    expect(batches.map((frames) => frames.toSorted())).toEqual(
      batches.map(() => ["byPath", "key", "open"]),
    );
  },
);

test(
  "a watch's group counts `more` within it: a join's last frame ends its batch, whatever watch of the session comes after",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    using itx = await session(runtime, "/");
    await described(itx, "/tasks/one", { status: "open" });
    await listed(itx, { "/tasks/one": "open" });
    await quiet(itx);
    const writes: [name: string, more: boolean][][] = [];
    let write: [string, boolean][] = [];
    const take = (name: string) => (frame: CatalogFrame) => {
      if (frame.type !== "change") return;
      write.push([name, frame.more === true]);
      if (write.length < 3) return;
      writes.push(write);
      write = [];
    };
    const join = { group: "join" };
    using _open = await itx.contexts.watch({ where: { status: "open" } }, take("open"), join);
    using _byPath = await itx.contexts.watch(
      { under: "/tasks", order: "path" },
      take("byPath"),
      join,
    );
    using _key = await itx.contexts.watch({ keys: ["/tasks/one"] }, take("key"));
    for (let round = 1; round <= 3; round++) {
      await described(itx, "/tasks/one", { status: "open", title: `Renamed ${round}` });
      await listed(itx, { "/tasks/one": "open" });
      await quiet(itx);
    }
    await until(() => writes.length >= 3);
    for (const frames of writes) {
      const joined = frames.filter(([name]) => name !== "key");
      expect(joined.map(([, more]) => more)).toEqual([true, false]);
      expect(frames.find(([name]) => name === "key")).toEqual(["key", false]);
    }
    for (const group of ["", "x".repeat(65), 7])
      await expect(
        itx.contexts.watch({ keys: ["/tasks/one"] }, () => {}, { group } as never),
      ).rejects.toThrow(/group/);
  },
);

test.for([
  { ends: "the mind's own Worker", path: "/page" },
  { ends: "the boundary", path: "/" },
])(
  "a session that ends in $ends: the dispose of a watch's handle takes its query off the catalog, and the others stay",
  { timeout: 60_000 },
  async ({ path }) => {
    await using runtime = await mind();
    using itx = await session(runtime, path);
    const queries = async () =>
      (await itx.contexts.watches()).windows.map((window) => window.query).toSorted();
    using _kept = await itx.contexts.watch({ limit: 5 }, () => {});
    const gone = await itx.contexts.watch({ order: "path", limit: 7 }, () => {});
    expect(await queries()).toEqual(['{"p":[],"o":"active","l":5}', '{"p":[],"o":"path","l":7}']);
    gone[Symbol.dispose]();
    await until(async () => (await queries()).length === 1);
    expect(await itx.contexts.watches()).toMatchObject({
      sockets: 1,
      windows: [{ query: '{"p":[],"o":"active","l":5}', watchers: 1 }],
    });
  },
);

test(
  "a watcher that comes back with its cursor gets every path and only the rows it lacks",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const query: CatalogQuery = { childrenOf: "/tasks", order: "path", limit: 10 };
    let cursor: CatalogCursor;
    {
      using itx = await session(runtime, "/");
      for (const name of ["a", "b", "c"])
        await described(itx, `/tasks/${name}`, { status: "open" });
      await listed(itx, { "/tasks/a": "open", "/tasks/b": "open", "/tasks/c": "open" });
      // each context has said its last word: no row changes behind the cursor
      await quiet(itx);
      const first = watcher();
      using _watch = await itx.contexts.watch(query, first.take);
      const last = first.frames.at(-1)!;
      if (last.type !== "reset") throw new Error("the first answer is every row");
      // by path, A to Z
      expect(last.rows.map((row) => row.path)).toEqual(["/tasks/a", "/tasks/b", "/tasks/c"]);
      // what the watcher holds: the order `path` has no time, so the bound's first part is 0
      cursor = { gen: last.gen, rev: last.rev, q: last.q, bound: [0, "/tasks/c"] };
    }
    // the session is over; one row changes while the watcher is away
    using itx = await session(runtime, "/");
    await described(itx, "/tasks/b", { status: "closed" });
    await listed(itx, { "/tasks/b": "closed" });
    await quiet(itx);
    const again = watcher();
    using _watch = await itx.contexts.watch(query, again.take, { cursor });
    expect(again.frames[0]).toMatchObject({
      type: "resume",
      ids: ["/tasks/a", "/tasks/b", "/tasks/c"],
      rows: [{ path: "/tasks/b", metadata: { status: "closed" } }],
    });
  },
);

test(
  "a watch that names its fields gets those alone, and no frame when the context's counts change",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    using itx = await session(runtime, "/");
    await described(itx, "/tasks/one", { status: "open", title: "One" });
    await listed(itx, { "/tasks/one": "open" });
    await quiet(itx);
    const query: CatalogQuery = { childrenOf: "/tasks", order: "path" };
    const whole = watcher();
    const named = watcher();
    using _whole = await itx.contexts.watch(query, whole.take);
    using _named = await itx.contexts.watch(query, named.take, { fields: ["metadata.status"] });
    expect(named.frames).toMatchObject([{ type: "reset" }]);
    expect(named.frames[0]!.rows).toEqual([{ path: "/tasks/one", metadata: { status: "open" } }]);
    // one query, one window, two watchers: the fields are the session's end's alone
    expect(await itx.contexts.watches()).toMatchObject({ windows: [{ watchers: 2 }] });

    // the context works: its counts change, and what it says of its status does not
    const before = whole.rows()[0]!.eventCount;
    await itx.cd("/tasks/one").append({ type: "test/noted", payload: {} });
    await whole.until(([one]) => one!.eventCount > before);
    await quiet(itx);
    expect(whole.frames.length).toBeGreaterThan(1);
    expect(named.frames).toHaveLength(1);

    // a named field changes: one frame, which follows the answer, with the named field alone
    await described(itx, "/tasks/one", { status: "closed", title: "One" });
    await until(() => named.frames.length > 1);
    await quiet(itx);
    expect(named.frames.slice(1)).toEqual([
      {
        type: "change",
        gen: named.frames[0]!.gen,
        from: named.frames[0]!.rev,
        rev: expect.any(Number),
        del: [],
        rows: [{ path: "/tasks/one", metadata: { status: "closed" } }],
      },
    ]);
    expect(named.gaps).toEqual([]);
    // a list of fields that the session's end cannot read is refused, with the reason
    await expect(itx.contexts.watch(query, () => {}, { fields: [] })).rejects.toThrow(/fields/);
  },
);

test(
  "the awake list is a watch too, and the catalog says who watches what",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    using itx = await session(runtime, "/page");
    const awake: CatalogFrame<CatalogAwakeRow>[] = [];
    using _watch = await itx.contexts.watch<CatalogAwakeRow>(
      { awake: true },
      (frame) => void awake.push(frame),
    );
    expect(awake[0]).toMatchObject({ type: "reset" });
    // the awake list needs no row: the catalog keeps none until a query asks for rows
    expect(await itx.contexts.watches()).toMatchObject({ active: false, rows: 0, sockets: 1 });

    await described(itx, "/tasks/one", { status: "open" });
    // the context wakes, and a second after its work it goes quiet
    await until(() =>
      awake.some(
        (frame) => frame.type === "change" && frame.rows.some((row) => row.path === "/tasks/one"),
      ),
    );
    await until(() =>
      awake.some((frame) => frame.type === "change" && frame.del.includes("/tasks/one")),
    );

    using _open = await itx.contexts.watch({ where: { status: "open" } }, () => {});
    const watches = await itx.contexts.watches({ verify: true, plans: true });
    expect(watches).toMatchObject({ active: true, sockets: 1, faults: [] });
    expect(watches.windows.map((window) => window.query).toSorted()).toEqual([
      '{"awake":true}',
      '{"p":[["status","open"]],"o":"active","l":50}',
    ]);
    // WORKERD'S OWN SQLITE reads each statement by one index, in its order: no sort in a
    // temporary b-tree, and no scan of an index of facts. With no fact the rows themselves are
    // read in the order's own index, which SQLite calls a scan: it stops at the limit.
    for (const [statement, plan] of Object.entries(watches.plans!)) {
      expect(plan.join(" | "), statement).not.toMatch(/TEMP B-TREE|SCAN f/);
      if (!statement.includes("no fact") && statement !== "rows by key")
        expect(plan.join(" | "), statement).not.toMatch(/SCAN/);
    }
    expect(watches.plans!["active, one fact: the follower (the backfill)"]).toEqual([
      "SEARCH f0 USING PRIMARY KEY (k=? AND v=? AND (active_at,path)<(?,?))",
      "SEARCH r USING PRIMARY KEY (path=?)",
    ]);
  },
);

test(
  "a query that the catalog cannot answer exactly rejects the call, and the end of a session ends its watches",
  { timeout: 60_000 },
  async () => {
    await using runtime = await mind();
    const itx = await session(runtime, "/");
    await expect(itx.contexts.watch({ orderBy: "title" } as never, () => {})).rejects.toThrow(
      /orderBy/,
    );
    await expect(itx.contexts.watch({ limit: 5_000 }, () => {})).rejects.toThrow(/limit/);
    // a watch is the catalog's alone: another context has no `contexts`
    await expect(itx.cd("/tasks/one").contexts.watch({}, () => {})).rejects.toThrow();
    await itx.contexts.watch({ limit: 5 }, () => {});
    expect(await itx.contexts.watches()).toMatchObject({ sockets: 1 });
    itx[Symbol.dispose]();
    using other = await session(runtime, "/");
    await until(async () => (await other.contexts.watches()).sockets === 0);
    expect(await other.contexts.watches()).toMatchObject({ windows: [] });
  },
);

type Session = Disposable & {
  cd(path: string): Session;
  append(event: { type: string; payload: unknown }): Promise<unknown>;
  contexts: {
    list(options?: { under?: string }): Promise<ContextListing[]>;
    watch<Row = CatalogRow>(
      query: CatalogQuery,
      onFrame: (frame: CatalogFrame<Row>) => void,
      options?: { cursor?: CatalogCursor; fields?: string[]; group?: string },
    ): Promise<Disposable>;
    watches(options?: { verify?: boolean; plans?: boolean }): Promise<CatalogWatches>;
  };
};

async function session(runtime: Miniflare, path: string): Promise<Session> {
  const origin = (await runtime.ready).href.replace(/^http/, "ws").replace(/\/$/, "");
  return newWebSocketRpcSession<Session>(`${origin}${path}`) as unknown as Session;
}

/** A context says what it is, on its own log: the one way a row of the catalog comes to be. */
async function described(itx: Session, path: string, metadata: Record<string, unknown>) {
  await itx.cd(path).append({
    type: "events.iterate.com/itx/described",
    payload: { description: `What ${path} is for`, metadata },
  });
}

/** Until the catalog has each context's own word of its status: a summary travels the context's
 *  awake socket first. A context is listed as awake before that, with no row. */
async function listed(itx: Session, statusByPath: Record<string, string>) {
  await until(async () => {
    const rows = new Map((await itx.contexts.list()).map((row) => [row.path, row.metadata]));
    return Object.entries(statusByPath).every(
      ([path, status]) => rows.get(path)?.status === status,
    );
  });
}

/** Until no context under /tasks is awake: each has sent its last summary and closed its socket. */
async function quiet(itx: Session) {
  await until(async () =>
    (await itx.contexts.list({ under: "/tasks" })).every((row) => !row.awake),
  );
}

async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("it did not come within 10 s");
}

/** A watcher as a page is one: it keeps the rows of one query, frame by frame. */
function watcher() {
  const rows = new Map<string, CatalogRow>();
  const state = {
    frames: [] as CatalogFrame[],
    /** A change frame whose `from` is not the revision of the frame before. */
    gaps: [] as CatalogFrame[],
    rev: -1,
    take: (frame: CatalogFrame) => {
      state.frames.push(frame);
      if (frame.type === "change") {
        if (frame.from !== state.rev) state.gaps.push(frame);
        for (const path of frame.del) rows.delete(path);
      } else {
        const keep = new Set(frame.type === "reset" ? [] : frame.ids);
        for (const path of [...rows.keys()]) if (!keep.has(path)) rows.delete(path);
      }
      for (const row of frame.rows) rows.set(row.path, row);
      state.rev = frame.rev;
    },
    /** The rows, the newest activity first. */
    rows: () => [...rows.values()].toSorted((a, b) => b.activeMs - a.activeMs),
    until: (done: (rows: CatalogRow[]) => boolean) => until(() => done(state.rows())),
  };
  return state;
}

async function mind() {
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/catalog-watch.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  const script = {
    compatibilityDate: COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
    manifest: {
      mainModule: "worker.js",
      modules: { "worker.js": { type: "esm" as const, contents: fixture.outputFiles[0]!.text } },
    },
  };
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          ...script,
          name: "boundary",
          env: { MIND: { type: "worker", worker: "mind", exportName: "Mind" } },
        },
      },
      {
        config: {
          ...script,
          name: "mind",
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
