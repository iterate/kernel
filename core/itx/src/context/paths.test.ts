import { env } from "cloudflare:workers";
import { iterateContextAddressOf } from "../iterate-context-durable-object.ts";
import { expect, test } from "vitest";
import { nodeSqliteDurableObjectStorage } from "iterate/stream/test-support";
import type { IterateContextNamespace } from "../iterate-context.ts";
import { statelessResolverFor } from "./stateless-context.ts";
import { defineItxHost } from "../host.ts";
import { Stream } from "../stream/stream.ts";
import { normalizeControlEvent } from "../stream/core-processor.ts";
import { appendAtAttach } from "./rpc-stubs.ts";
import { awakeContextOf } from "./awake.ts";
import { ContextCatalog } from "./context-catalog.ts";
import { DurableObjectNameCodec as codec, storedContextPath } from "./paths.ts";

const old = "/devices/clients.note";
const live = "/gadgets/live/clients.note";

const mindId = "a".repeat(64);
defineItxHost({
  firstPartyFacets: {},
  mindId,
  gadgetStorage: { mindId, paths: ["/devices", old, old + "/child", old + "/log", "/devices/another", "/devices/test.a/photos"] },
});

test("one public path per physical name, including the parent and children", () => {
  for (const [path, name] of [
    ["/", "/"],
    ["/gadgets", "/gadgets"],
    ["/gadgets/live", "/devices"],
    [live, old],
    [live + "/fresh", live + "/fresh"],
    ["/gadgets/live/new", "/gadgets/live/new"],
    [live + "/child", old + "/child"],
    ["/gadgets/clients.note", "/gadgets/clients.note"],
    ["/gadgets/lively", "/gadgets/lively"],
    ["/devices-old", "/devices-old"],
  ] as const) {
    expect(codec.stringify(path)).toBe(name);
    expect(codec.address(path)).toEqual({ path, name });
    expect(codec.parse(name)).toEqual({ path, name });
    expect(codec.address(storedContextPath(name))).toEqual({ path, name });
  }
  for (const path of ["/devices", old, old + "/child", "/agents/../devices/clients.note"])
    expect(() => codec.address(path)).toThrow();
  for (const name of [live, "/gadgets/live", old + "/", old + "/../other", old + "/fresh", "/devices/new"])
    expect(() => codec.parse(name)).toThrow();
  expect(codec.address("/gadgets//live/./clients.note")).toEqual({ path: live, name: old });
});

test.each([false, true])("reopen preserves log, grants and cursors (rebuild %s)", (rebuild) => {
  const storage = nodeSqliteDurableObjectStorage();
  const before = new Stream({ storage: storage as never, path: old, onCommit: () => {} });
  before.appendBirthRecord();
  before.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name: "platform", target: "itx.builtins.platformHook.deliverEvents" },
      },
      old,
    ),
  );
  before.append(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match: "itx.greet", target: "itx.builtins.whoami", lentBy: "grant" },
      },
      old,
    ),
  );
  const lend = {
    type: "events.iterate.com/devices/lend-connected",
    payload: { rpcStubKey: "itx.clients.note", actor: "member", lentBy: "grant" },
    idempotencyKey: "open",
    source: { platform: true as const, origin: "/" },
  };
  const [stamp] = before.append(lend);
  const history = before.read(0, 100).events;
  const cursor = { confirmedOffset: stamp!.offset, attempt: 0 };
  before.storage.writeSubscriptionCursor("platform", cursor);
  if (rebuild) storage.sql.exec("UPDATE reduce_checkpoints SET reducer_version = 'previous'");
  let commits = 0;
  const after = new Stream({
    storage: storage as never,
    path: codec.parse(old).path,
    onCommit: (fresh) => {
      commits += fresh.length;
    },
  });
  expect(after.coreReducedState.path).toBe(live);
  expect(after.coreReducedState.subscriptions).toEqual(before.coreReducedState.subscriptions);
  expect(after.storage.listSubscriptionCursors()).toEqual([["platform", cursor]]);
  expect(after.coreReducedState.itxExpressionRewriteRules).toEqual(
    before.coreReducedState.itxExpressionRewriteRules,
  );
  expect(Object.values(after.coreReducedState.itxExpressionRewriteRules)).toContainEqual(
    expect.objectContaining({ lentBy: "grant" }),
  );
  const rules = Object.values(after.coreReducedState.itxExpressionRewriteRules);
  expect(() =>
    appendAtAttach({
      events: [
        {
          type: "events.iterate.com/itx/rewrite-rule-configured",
          payload: { match: "itx.greet", target: "itx.builtins.whoami", lentBy: "stranger" },
        },
      ],
      redial: false,
      onlyFrom: "stranger",
      rows: { rules, subscriptionTargets: {}, fetchRouteTargets: {} },
      record: { read: () => undefined, end() {} },
      append: () => {
        throw Error("unexpected append");
      },
    }),
  ).toThrow(/another lender/);
  const publicLend = { ...lend, type: "events.iterate.com/gadgets/lend-connected" };
  expect(after.read(0, 100).events).toEqual(
    history.map((event) => ({
      ...event,
      path: live,
      type: event.type === lend.type ? publicLend.type : event.type,
    })),
  );
  expect(after.read(0, 1, { before: true, types: [lend.type] }).events).toEqual([]);
  expect(after.read(0, 1, { before: true, types: [publicLend.type] }).events).toEqual([
    { ...stamp, type: publicLend.type, path: live },
  ]);
  expect(after.eventByIdempotencyKey("open")).toEqual({
    ...stamp,
    type: publicLend.type,
    path: live,
  });
  expect(after.append(publicLend)).toEqual([{ ...stamp, type: publicLend.type, path: live }]);
  expect(commits).toBe(0);
  expect(after.append({ type: "example" })[0]?.offset).toBe(stamp!.offset + 1);
});

function catalogWith(paths: string[]) {
  const sql = nodeSqliteDurableObjectStorage().sql as SqlStorage;
  const initial = new ContextCatalog(sql);
  for (const path of paths) {
    initial.store(
      path,
      JSON.stringify({
        throughOffset: 5,
        eventCount: 5,
        eventTypes: {},
        recentTypes: [],
        processors: [],
        storageBytes: 0,
        metadata: { title: path },
      }),
    );
  }
  return sql;
}

test("cold index and hibernated contacts agree, preserving summaries and managed rows", () => {
  const managed = "/gadgets/clients.note";
  const sql = catalogWith([managed, old, old + "/log", "/devices", "/devices-old"]);
  const ws = { deserializeAttachment: () => ({ path: old, since: 1 }) } as unknown as WebSocket;
  expect(awakeContextOf(ws)).toEqual({ path: live, since: 1 });
  for (let cold = 0; cold < 2; cold++) {
    const catalog = new ContextCatalog(sql);
    const rows = catalog.list({ under: "/gadgets", after: "" }, new Map());
    expect(rows.map((row) => row.path)).toEqual([managed, "/gadgets/live", live, live + "/log"]);
    expect(rows[2]).toMatchObject({ eventCount: 5, metadata: { title: old } });
    expect(catalog.list({ under: "/devices" }, new Map())).toEqual([]);
    expect(catalog.list({ under: "/devices-old" }, new Map())).toHaveLength(1);
  }
});

test("photo logs remain separate from lenders, including through a cold catalog", () => {
  const name = "/devices/test.a/photos";
  const path = "/photos/test.a";
  expect(codec.address(path)).toEqual({ name, path });
  expect(codec.parse(name)).toEqual({ name, path });
  expect(() => codec.address(name)).toThrow();
  expect(codec.stringify("/gadgets/live/test.a/photos")).toBe("/gadgets/live/test.a/photos");
  expect(codec.stringify(path + "/child")).toBe(path + "/child");
  expect(codec.stringify("/photos/new")).toBe("/photos/new");
  const catalog = new ContextCatalog(catalogWith([name, old]));
  expect(catalog.list({ under: "/photos" }, new Map())).toMatchObject([{ path, metadata: { title: name } }]);
  expect(catalog.list({ under: "/gadgets" }, new Map())).toMatchObject([{ path: live }]);
  const conflict = catalogWith([old, name, path]);
  expect(() => new ContextCatalog(conflict).list({}, new Map())).toThrow();
  expect(conflict.exec("SELECT path FROM context_catalog ORDER BY path").toArray()).toEqual([
    { path: old }, { path: name }, { path },
  ]);
});

test("an existing destination fails the whole catalog update without a partial merge", () => {
  const sql = catalogWith(["/devices/another", old, live]);
  expect(() => new ContextCatalog(sql).list({}, new Map())).toThrow();
  expect(sql.exec("SELECT path FROM context_catalog ORDER BY path").toArray()).toEqual([
    { path: "/devices/another" },
    { path: old },
    { path: live },
  ]);
});

test("the stateless root router has no second public spelling", async () => {
  const seen: string[] = [];
  const namespace = {
    getByName(name: string) {
      seen.push(name);
      return {
        rulesSnapshot: async () => ({ version: "1", rules: [], routing: { fetchRoutes: {} } }),
        invokeSafe: async () => ({ ok: true, data: "read" }),
      };
    },
  } as unknown as IterateContextNamespace;
  const resolver = statelessResolverFor({
    namespace,
    address: codec.address("/"),
    caller: { principal: null },
    ctx: { waitUntil() {} } as unknown as ExecutionContext,
  });
  await expect(resolver.invoke(["itx", ["cd", live], ["readEvents", 0, 1]])).resolves.toBe("read");
  expect(seen).toContain(old);
  expect(seen).not.toContain(live);
  await resolver.invoke(["itx", ["cd", live + "/new"], ["readEvents", 0, 1]]);
  expect(seen).toContain(live + "/new");
  expect(seen).not.toContain(old + "/new");
  await expect(resolver.invoke(["itx", ["cd", old], ["readEvents", 0, 1]])).rejects.toThrow();
});

test("unlisted historical locations block migration before any catalog edits", () => {
  const sql = catalogWith([old, old + "/missing"]);
  expect(() => new ContextCatalog(sql).list({}, new Map())).toThrow(/Unlisted/);
  const ws = { deserializeAttachment: () => ({ path: old + "/missing" }) } as unknown as WebSocket;
  expect(() => awakeContextOf(ws)).toThrow(/Unlisted/);
  expect(sql.exec("SELECT path FROM context_catalog ORDER BY path").toArray()).toEqual([
    { path: old },
    { path: old + "/missing" },
  ]);
});

test("a physical pin must match a real birth, including alarm wakes by ID", () => {
  const storage = nodeSqliteDurableObjectStorage();
  const open = (name?: string) => iterateContextAddressOf({
    id: { name, physical: old },
    storage,
  } as unknown as DurableObjectState);
  expect(open(live + "/new")).toEqual({ path: live + "/new", name: live + "/new" });
  expect(() => open(old)).toThrow(/Missing inventoried/);
  new Stream({ storage: storage as never, path: old, onCommit() {} }).appendBirthRecord();
  expect(open(old)).toEqual({ path: live, name: old });
  expect(() => open(old + "/child")).toThrow(/mismatch/);
  let match = old;
  Object.assign(env, {
    CONTEXTS: { idFromName: (name: string) => ({ equals: () => name === match }) },
  });
  try {
    expect(open()).toEqual({ path: live, name: old });
    match = live;
    expect(() => open()).toThrow(/mismatch/);
  } finally {
    Reflect.deleteProperty(env, "CONTEXTS");
  }
});
