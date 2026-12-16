import { expect, test } from "vitest";
import { nodeSqliteDurableObjectStorage } from "iterate/stream/test-support";
import { refuseNonPlatformWrites } from "../caller.ts";
import { assertFacetPlacement } from "../first-party-facets.ts";
import { defineItxHost } from "../host.ts";
import { Stream } from "../stream/stream.ts";
import { LEND_CONNECTED, LEND_ENDED } from "./rpc-stubs.ts";
import { FacetHost } from "./facet-host.ts";

defineItxHost({ firstPartyFacets: {} });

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

test.each([managed, live])("the retired processor is fenced at %s", (path) => {
  expect(() => assertFacetPlacement("device", path)).toThrow(/retired/);
  expect(() => assertFacetPlacement("gadget", path)).not.toThrow();
});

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
