import { RpcTarget } from "capnweb";
import type { PersonsPolicy } from "iterate/api";
import type { Person } from "iterate/principal";
import { personSubscribe } from "iterate/sdk";
import type { PersonApiCaller } from "iterate/workers";
import { expect, test } from "vitest";
import { admitLoadedCodeRow } from "./context/itx-expression-rewriting.ts";
import { defineItxHost } from "./host.ts";
import { personAdmitted, PersonRoot, type PersonRootSnapshot } from "./person-root.ts";
import { CoreContract, normalizeControlEvent, reduceCoreEventBatch } from "./stream/core-processor.ts";
import type { StreamEvent } from "iterate/stream/processor";

defineItxHost({ firstPartyFacets: { mind: { className: "MindFacet" } } });

const GUEST: Person = { userId: "usr_guest", email: "", name: "Ada", method: "guest" };
const MEMBER: Person = { userId: "usr_member", email: "jonas@nustom.com", name: "jonas", method: "passkey" };
const ANON: PersonApiCaller = { person: null, member: false, via: null };
const GUEST_DEMO: PersonApiCaller = { person: GUEST, member: false, via: "demo.bosync.com" };
const GUEST_EVIL: PersonApiCaller = { person: GUEST, member: false, via: "evil.example.com" };
const MEMBER_DEMO: PersonApiCaller = { person: MEMBER, member: true, via: "demo.bosync.com" };

test("personAdmitted enforces who (anyone/signed-in/members/ticket/guests) and optional via allowlist, denying by default", () => {
  expect(personAdmitted(undefined, MEMBER_DEMO)).toBe(false);

  const anyoneVia: PersonsPolicy = { who: "anyone", via: ["demo.bosync.com", "view.bosync.com"] };
  // Anonymous callers (via: null) are admitted to `who: "anyone"`; verified tokens respect `via`.
  expect(personAdmitted(anyoneVia, ANON)).toBe(true);
  expect(personAdmitted(anyoneVia, GUEST_DEMO)).toBe(true);
  expect(personAdmitted(anyoneVia, MEMBER_DEMO)).toBe(true);
  expect(personAdmitted(anyoneVia, GUEST_EVIL)).toBe(false);

  const signedIn: PersonsPolicy = { who: "signed-in" };
  expect(personAdmitted(signedIn, ANON)).toBe(false);
  expect(personAdmitted(signedIn, GUEST_DEMO)).toBe(true);
  expect(personAdmitted(signedIn, MEMBER_DEMO)).toBe(true);

  const membersOnly: PersonsPolicy = { who: "members", via: ["DEMO.BOSYNC.COM"] };
  expect(personAdmitted(membersOnly, ANON)).toBe(false);
  expect(personAdmitted(membersOnly, GUEST_DEMO)).toBe(false);
  expect(personAdmitted(membersOnly, MEMBER_DEMO)).toBe(true);
});

test("PersonRoot checks snapshot before waking any facet, refuses unadmitted paths/facets, and delegates admitted calls", async () => {
  const snapshots = new Map<string, PersonRootSnapshot>([
    [
      "/apps/garple",
      {
        personFacets: {
          "domain-database": { who: "anyone", via: ["demo.bosync.com", "view.bosync.com"] },
          "admin-only": { who: "members", via: ["demo.bosync.com"] },
          mind: { who: "anyone" },
        },
      },
    ],
    ["/secrets", { personFacets: {} }],
  ]);
  const calls: Array<{ path: string; facet: string; method: string; args: unknown[]; who: PersonApiCaller }> = [];
  const root = new PersonRoot(ANON, {
    snapshotOf: async (path) => snapshots.get(path) ?? { personFacets: {} },
    callFacet: async (path, facet, method, args, who) => {
      calls.push({ path, facet, method, args, who });
      return [{ name: "garple.ai", price: 1200 }];
    },
  });

  expect(root.whoami()).toEqual({
    path: "/",
    person: null,
    member: false,
    via: null,
    ticket: null,
  });

  // Unadmitted path throws FORBIDDEN without waking any facet
  await expect(root.cd("/secrets")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls).toHaveLength(0);

  // Admitted path succeeds
  const garple = await root.cd("/apps/garple");
  expect(garple.whoami()).toEqual({
    path: "/apps/garple",
    person: null,
    member: false,
    via: null,
    ticket: null,
  });

  // Relative cd("..") normalizes and refuses unadmitted parent/sibling paths
  await expect(garple.cd("../../secrets")).rejects.toMatchObject({ code: "FORBIDDEN" });

  // Unadmitted, unknown, and first-party facets throw FORBIDDEN without waking facet
  await expect(garple.facets.get("admin-only")).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(garple.facets.get("unknown-facet")).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(garple.facets.get("mind")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls).toHaveLength(0);

  // Admitted facet delegates cleanly through callFacet
  const db = (await garple.facets.get("domain-database")) as unknown as {
    list: (q?: string) => Promise<unknown>;
    fetch: (req: unknown) => Promise<unknown>;
  };
  expect(await db.list("ai")).toEqual([{ name: "garple.ai", price: 1200 }]);
  expect(calls).toEqual([
    { path: "/apps/garple", facet: "domain-database", method: "list", args: ["ai"], who: ANON },
  ]);

  // fetch is never allowed on a person's facet handle
  await expect(db.fetch("https://example.com")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls).toHaveLength(1);

  // Revoking policy in snapshot refuses calls on an already-held handle without waking facet
  snapshots.set("/apps/garple", { personFacets: {} });
  await expect(db.list("ai")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls).toHaveLength(1);
});

test("PersonRoot rejects prototype keys, strips member without via, and lets via-bound members pass RPC stubs", async () => {
  const snapshots = new Map<string, PersonRootSnapshot>([
    [
      "/apps/house",
      {
        personFacets: {
          publicNoVia: { who: "anyone" },
          dock: { who: "members", via: ["house.bosync.com"] },
        },
      },
    ],
  ]);
  const received: Array<{ facet: string; method: string; args: unknown[]; who: PersonApiCaller }> = [];
  const memberOnHouse: PersonApiCaller = { person: MEMBER, member: true, via: "house.bosync.com" };
  const root = new PersonRoot(memberOnHouse, {
    snapshotOf: async (path) => snapshots.get(path) ?? { personFacets: {} },
    callFacet: async (_path, facet, method, args, who) => {
      received.push({ facet, method, args, who });
      return { ok: true };
    },
  });

  const house = await root.cd("/apps/house");
  // Prototype keys are never admitted
  await expect(house.facets.get("constructor")).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(house.facets.get("toString")).rejects.toMatchObject({ code: "FORBIDDEN" });

  // Without explicit `via`, `asked.member` is stripped to false AND non-JSON stubs are refused
  const pub = (await house.facets.get("publicNoVia")) as unknown as {
    ping: (x: unknown) => Promise<unknown>;
  };
  await pub.ping("hi");
  expect(received[0]?.who.member).toBe(false);
  await expect(pub.ping(() => {})).rejects.toMatchObject({ code: "INVALID_INPUT" });

  // With explicit matching `via`, `asked.member` is true AND callbacks / RpcTarget stubs pass through
  const dock = (await house.facets.get("dock")) as unknown as {
    subscribe: (opts: { after: number }, cb: () => void) => Promise<unknown>;
    lend: (actor: RpcTarget) => Promise<unknown>;
  };
  const cb = () => {};
  const actor = new (class FakeActor extends RpcTarget {})();
  await dock.subscribe({ after: 5 }, cb);
  await dock.lend(actor);
  expect(received[1]?.who.member).toBe(true);
  expect(received[1]?.args).toEqual([{ after: 5 }, cb]);
  expect(received[2]?.args).toEqual([actor]);
});

test("admitLoadedCodeRow refuses persons policy written by loaded code", () => {
  expect(() =>
    admitLoadedCodeRow(
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: {
          name: "evil",
          target: ["itx", "facets", ["get", "evil"], "processEventBatch"],
          persons: { who: "anyone" },
        },
      },
      "/apps/evil",
    ),
  ).toThrow(/persons/);
});

test("subscription-configured normalizes and reduces persons policy and bumps snapshotVersion on change", () => {
  const facetTarget = [
    "itx",
    "builtins",
    "facets",
    ["get", "domain-database", { source: { "worker.js": "export {}" }, className: "DomainDatabase" }],
    "processEventBatch",
  ];
  const persons: PersonsPolicy = { who: "anyone", via: ["demo.bosync.com"] };
  const normalized = normalizeControlEvent(
    {
      type: "events.iterate.com/itx/subscription-configured",
      payload: { name: "domain-database", target: facetTarget, persons },
    },
    "/apps/garple",
  );
  expect(normalized.payload).toMatchObject({ persons });

  // Invalid `who` is rejected
  expect(() =>
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name: "domain-database", target: facetTarget, persons: { who: "aliens" } },
      },
      "/apps/garple",
    ),
  ).toThrow();

  const ev1: StreamEvent = {
    offset: 7,
    path: "/apps/garple",
    type: "events.iterate.com/itx/subscription-configured",
    payload: normalized.payload as Record<string, unknown>,
    createdAt: "2026-12-07T00:00:00Z",
    source: { origin: "/apps/garple" },
  };
  const s1 = reduceCoreEventBatch([ev1], CoreContract.initialState(), (err) => {
    throw err;
  });
  expect(s1.subscriptions["domain-database"]?.persons).toEqual(persons);
  expect(s1.snapshotVersion).toBe(7);

  // Removing row clears persons and bumps snapshotVersion again
  const ev2: StreamEvent = {
    offset: 9,
    path: "/apps/garple",
    type: "events.iterate.com/itx/subscription-configured",
    payload: { name: "domain-database", target: null },
    createdAt: "2026-12-07T00:00:01Z",
    source: { origin: "/apps/garple" },
  };
  const s2 = reduceCoreEventBatch([ev2], s1, (err) => {
    throw err;
  });
  expect(s2.subscriptions["domain-database"]).toBeUndefined();
  expect(s2.snapshotVersion).toBe(9);
});

test("golden tickets bind strictly to ticket.path and ticket.facets, refuse members-only, and permit RPC callbacks", async () => {
  const ticket = { id: "tkt_1", path: "/apps/meet", facets: ["room"], label: "Standup" };
  const ticketCaller: PersonApiCaller = {
    person: { userId: "guest:tkt_1:abc", email: "", name: "Ada", method: "guest" },
    member: false,
    via: "meet.bosync.com",
    ticket,
  };
  const snapshots = new Map<string, PersonRootSnapshot>([
    [
      "/apps/meet",
      {
        personFacets: {
          room: { who: "ticket" },
          lobby: { who: "guests" },
          admin: { who: "members" },
        },
      },
    ],
    ["/apps/other", { personFacets: { room: { who: "anyone" } } }],
  ]);
  const lookedUp: string[] = [];
  const received: Array<{ facet: string; method: string; args: unknown[]; who: PersonApiCaller }> = [];
  const root = new PersonRoot(ticketCaller, {
    snapshotOf: async (path) => {
      lookedUp.push(path);
      return snapshots.get(path) ?? { personFacets: {} };
    },
    callFacet: async (_path, facet, method, args, who) => {
      received.push({ facet, method, args, who });
      return { ok: true };
    },
  });

  expect(root.whoami().ticket).toEqual(ticket);
  // Different path is refused before even reading its snapshot
  await expect(root.cd("/apps/other")).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(lookedUp).toEqual([]);

  const meet = await root.cd("/apps/meet");
  // Facets outside ticket.facets and members-only facets are refused
  await expect(meet.facets.get("lobby")).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(meet.facets.get("admin")).rejects.toMatchObject({ code: "FORBIDDEN" });

  // Admitted facet receives ticket and permits callbacks/stubs for live push subscriptions
  const room = (await meet.facets.get("room")) as unknown as {
    subscribe: (cb: () => void) => Promise<unknown>;
  };
  const cb = () => {};
  await room.subscribe(cb);
  expect(received).toEqual([
    { facet: "room", method: "subscribe", args: [cb], who: ticketCaller },
  ]);

  // Non-ticketed callers (even members) are refused on `who: "ticket"`, admitted on `who: "guests"`
  expect(personAdmitted({ who: "ticket" }, MEMBER_DEMO, "/apps/meet", "room")).toBe(false);
  expect(personAdmitted({ who: "guests" }, MEMBER_DEMO, "/apps/meet", "lobby")).toBe(true);
  expect(personAdmitted({ who: "guests" }, ANON, "/apps/meet", "lobby")).toBe(false);
  expect(personAdmitted({ who: "members" }, ticketCaller, "/apps/meet", "room")).toBe(false);

  // PersonsPolicySchema accepts "ticket" and "guests"
  const facetTarget = [
    "itx",
    "builtins",
    "facets",
    ["get", "room", { source: { "worker.js": "export {}" }, className: "Room" }],
    "processEventBatch",
  ];
  expect(
    normalizeControlEvent(
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name: "room", target: facetTarget, persons: { who: "ticket" } },
      },
      "/apps/meet",
    ).payload,
  ).toMatchObject({ persons: { who: "ticket" } });
});

test("PersonRoot fulfills personSubscribe() returned by forPerson() using kernel subscribe + teardown", async () => {
  const subs: Array<{ path: string; consumes: string[]; afterOffset?: number; target: unknown }> = [];
  const handle = new (class FakeSub extends RpcTarget {
    readonly name = "sub-1";
    [Symbol.dispose]() {}
  })();
  const ticketCaller: PersonApiCaller = {
    person: { userId: "guest_sub", email: "", method: "guest", name: "Ada" },
    member: false,
    via: "meet.example.com",
    ticket: {
      id: "tkt_sub",
      path: "/agents/meet/room-1",
      label: "Ada",
    },
  };
  const root = new PersonRoot(ticketCaller, {
    snapshotOf: async () => ({ personFacets: { frame: { who: "guests" } } }),
    callFacet: async (_path, _facet, method, args) => {
      if (method === "subscribeWidgets") {
        const opts = (args[0] && typeof args[0] === "object" ? args[0] : {}) as { afterOffset?: number };
        return personSubscribe({ consumes: ["events.iterate.com/agent-ui/widget-shown"], afterOffset: opts.afterOffset });
      }
      return { ok: true };
    },
    subscribe: async (path, input) => {
      subs.push({ path, consumes: input.consumes, afterOffset: input.afterOffset, target: input.target });
      return handle;
    },
  });

  const room = await root.cd("/agents/meet/room-1");
  const frame = (await room.facets.get("frame")) as unknown as {
    subscribeWidgets: (opts: { afterOffset?: number }, cb?: () => void) => Promise<unknown>;
    ping: () => Promise<unknown>;
  };

  const cb = () => {};
  const returned = await frame.subscribeWidgets({ afterOffset: 12 }, cb);
  expect(returned).toBe(handle);
  expect(subs).toEqual([
    { path: "/agents/meet/room-1", consumes: ["events.iterate.com/agent-ui/widget-shown"], afterOffset: 12, target: cb },
  ]);

  // Refuses personSubscribe grant if caller supplied no live callback
  await expect(frame.subscribeWidgets({ afterOffset: 12 })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  // Ordinary methods unaffected
  expect(await frame.ping()).toEqual({ ok: true });
});

test("PersonRoot fulfills personSubscribe({ path }) for a facet-chosen companion log while blocking direct cd", async () => {
  const subs: Array<{ path: string; consumes: string[]; afterOffset?: number; target: unknown }> = [];
  const handle = new (class FakeLogSub extends RpcTarget {
    readonly name = "sub-log-1";
    [Symbol.dispose]() {}
  })();
  const ticketCaller: PersonApiCaller = {
    person: { userId: "guest_log", email: "", method: "guest", name: "Ada" },
    member: false,
    via: "meet.example.com",
    ticket: {
      id: "tkt_log",
      path: "/agents/meet/room-1",
      label: "Ada",
    },
  };
  const root = new PersonRoot(ticketCaller, {
    snapshotOf: async () => ({ personFacets: { frame: { who: "guests" } } }),
    callFacet: async (_path, _facet, method, args) => {
      if (method === "followWidgetLog") {
        const offset = Number(args[0]);
        if (offset !== 7) throw new Error("not allowed");
        return personSubscribe({
          path: "/widget-logs/agents/meet/room-1/warmGuestA",
          consumes: ["*"],
          afterOffset: 3,
        });
      }
      return { ok: true };
    },
    subscribe: async (path, input) => {
      subs.push({ path, consumes: input.consumes, afterOffset: input.afterOffset, target: input.target });
      return handle;
    },
  });

  // Ticket guest still cannot cd directly to the widget log
  await expect(root.cd("/widget-logs/agents/meet/room-1/warmGuestA")).rejects.toMatchObject({ code: "FORBIDDEN" });

  const room = await root.cd("/agents/meet/room-1");
  const frame = (await room.facets.get("frame")) as unknown as {
    followWidgetLog: (offset: number, target: string, opts: object, cb: () => void) => Promise<unknown>;
  };
  const cb = () => {};
  const returned = await frame.followWidgetLog(7, "/widget-logs/agents/meet/room-1/warmGuestA", {}, cb);
  expect(returned).toBe(handle);
  expect(subs).toEqual([
    {
      path: "/widget-logs/agents/meet/room-1/warmGuestA",
      consumes: ["*"],
      afterOffset: 3,
      target: cb,
    },
  ]);
  await expect(frame.followWidgetLog(99, "/agents/main", {}, cb)).rejects.toThrow("not allowed");
});
