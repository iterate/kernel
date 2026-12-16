import { expect, test } from "vitest";
import { nodeSqliteDurableObjectStorage } from "iterate/stream/test-support";
import { refuseNonPlatformWrites } from "../caller.ts";
import { assertFacetPlacement } from "../first-party-facets.ts";
import { defineItxHost } from "../host.ts";
import { normalizeControlEvent } from "../stream/core-processor.ts";
import { Stream } from "../stream/stream.ts";
import { LEND_CONNECTED, LEND_ENDED } from "./rpc-stubs.ts";
import { FacetHost } from "./facet-host.ts";
import { migrateSummary } from "./gadget-schema.ts";

const mindId = "a".repeat(64);
defineItxHost({
  firstPartyFacets: {},
  mindId,
  gadgetStorage: { mindId, paths: ["/devices/clients.note", "/devices/note"] },
});

const prior = "events.iterate.com/devices/lend-connected";
const live = "/gadgets/live/clients.note";
const managed = "/gadgets/note";

test("both platform vocabularies are protected, including scheduled and signed writes", () => {
  expect(LEND_CONNECTED).toBe("events.iterate.com/gadgets/lend-connected");
  expect(LEND_ENDED).toBe("events.iterate.com/gadgets/lend-ended");
  for (const type of [prior, "events.iterate.com/devices/lend-ended", LEND_CONNECTED, LEND_ENDED]) {
    const caller = { principal: null };
    const signer = { principal: { actor: "someone" }, key: "test" };
    expect(() =>
      refuseNonPlatformWrites([{ type }], { ...caller, platform: true, signer }, live),
    ).toThrow(/platform/);
    expect(() => refuseNonPlatformWrites([{ type }], caller, live)).toThrow(/platform/);
    expect(() =>
      refuseNonPlatformWrites(
        [
          {
            type: "events.iterate.com/itx/schedule-set",
            payload: { events: [{ type }] },
          },
        ],
        caller,
        live,
      ),
    ).toThrow(/platform/);
    expect(() =>
      refuseNonPlatformWrites([{ type }], { ...caller, platform: true }, live),
    ).not.toThrow();
  }
});

test.each([managed, live])("history under %s migrates once, metadata stays opaque", (path) => {
  const storage = nodeSqliteDurableObjectStorage();
  const open = (at: string) => new Stream({ storage: storage as never, path: at, onCommit() {} });
  const seed = open("/devices/clients.note");
  seed.appendBirthRecord();
  const payload = {
    original: "device/configured",
    file: "device/screens/image",
    note: "x".repeat(1_100_000),
  };
  const [configured, custom, forged] = seed.append(
    { type: "device/configured", payload },
    { type: "device/custom", payload: { label: prior } },
    { type: LEND_CONNECTED, payload: { actor: "pretend" } },
  );
  const after = open(path);
  expect(after.read(0, 1, { types: ["gadget/configured"] }).events).toEqual([
    { ...configured, type: "gadget/configured", path },
  ]);
  expect(after.read(0, 1, { types: ["device/configured"] }).events).toEqual([]);
  expect(after.read(0, 1, { types: ["device/custom"] }).events).toEqual([{ ...custom, path }]);
  expect(after.read(0, 1, { types: [LEND_CONNECTED] }).events).toEqual([{ ...forged, path }]);
  expect(forged?.source.platform).toBeUndefined();
  expect(() => after.append({ type: "device/configured" })).toThrow(/Retired/);
  const [next] = after.append({ type: "gadget/configured", payload: { value: 1 } });
  const reopened = open(path);
  expect(reopened.read(0, 2, { types: ["gadget/configured"], before: true }).events).toEqual([
    { ...configured, type: "gadget/configured", path },
    next,
  ]);
  expect(
    storage.sql.exec("SELECT value FROM stream_meta WHERE key = 'gadget_cutover'").toArray(),
  ).toEqual([{ value: String(forged!.offset) }]);
  const summary = {
    eventTypes: { "device/configured": 3, "gadget/configured": 2, "device/custom": 1 },
    recentTypes: [prior, "device/configured"],
  };
  migrateSummary(path, summary);
  migrateSummary(path, summary);
  expect(summary).toEqual({
    eventTypes: { "gadget/configured": 5, "device/custom": 1 },
    recentTypes: [LEND_CONNECTED, "gadget/configured"],
  });
});

test.each([managed, live])(
  "the old installed processor at %s cannot be revived as the new one",
  (path) => {
    const storage = nodeSqliteDurableObjectStorage();
    const seed = new Stream({ storage: storage as never, path: "/devices/note", onCommit() {} });
    seed.appendBirthRecord();
    seed.append(
      normalizeControlEvent(
        {
          type: "events.iterate.com/itx/subscription-configured",
          payload: {
            name: "device",
            consumes: ["device/configured"],
            target: [
              "itx",
              "builtins",
              "facets",
              [
                "get",
                "device",
                {
                  source: { "device.ts": "export class DeviceFacet {}" },
                  className: "DeviceFacet",
                  mainModule: "device.ts",
                },
              ],
              "processEventBatch",
            ],
          },
        },
        seed.path,
      ),
    );
    const after = new Stream({ storage: storage as never, path, onCommit() {} });
    expect(after.coreReducedState.subscriptions.device).toMatchObject({
      halted: { attempts: 0 },
      hostedFacet: { name: "device", className: "DeviceFacet" },
    });
    expect(after.coreReducedState.subscriptions.gadget).toBeUndefined();
    expect(() => assertFacetPlacement("device", path)).toThrow(/retired/);
    expect(() => assertFacetPlacement("gadget", path)).not.toThrow();
  },
);

test.each(["/other", "/gadgets/live", "/gadgets/print/jobs"])(
  "unrelated log %s is untouched",
  (path) => {
    const storage = nodeSqliteDurableObjectStorage();
    const log = new Stream({ storage: storage as never, path, onCommit() {} });
    const [event] = log.append({ type: "device/configured" });
    expect(log.read(0, 1, { types: ["device/configured"] }).events).toEqual([event]);
    expect(() => assertFacetPlacement("device", path)).not.toThrow();
  },
);

test("a retired installation stays inert across restart, stale alarm and direct call", async () => {
  const kv = new Map<string, unknown>([
    ["facet:device", { source: { "old.ts": "" }, cacheKey: "old", className: "DeviceFacet" }],
    ["facet-claim:device", { at: 1 }],
    ["facet-ran:device", true],
  ]);
  let started = 0;
  const host = new FacetHost({
    path: live,
    ctx: {
      storage: {
        kv: {
          get: (key: string) => kv.get(key),
          list: ({ prefix }: { prefix: string }) =>
            [...kv].filter(([key]) => key.startsWith(prefix)),
        },
      },
      facets: {
        abort() {},
        get() {
          started++;
          throw new Error("unexpected revival");
        },
      },
      blockConcurrencyWhile: (work: () => Promise<unknown>) => work(),
    },
    stream: { coreReducedState: { subscriptions: {} } },
    cause: () => undefined,
    caller: () => ({ path: live }),
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);
  expect(host.deadlines()).toEqual([]);
  await host.startFacetsTheLastIncarnationRan();
  await host.reviveDueClaims();
  expect(() => host.claim("device", 1)).toThrow(/retired/);
  expect(() => host.pin("device", true)).toThrow(/retired/);
  await expect(host.callFacetAsPlatform("device", [["revive"]])).rejects.toThrow(/retired/);
  expect(started).toBe(0);
  expect(kv.get("facet:device")).toMatchObject({ className: "DeviceFacet" });
});
