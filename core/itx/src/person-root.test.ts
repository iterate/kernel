import { RpcTarget } from "capnweb";
import type { Person } from "iterate/principal";
import type { PersonApiCaller } from "iterate/workers";
import { expect, test } from "vitest";
import { defineItxHost } from "./host.ts";
import { buildIdentityRoots } from "./context/built-ins.ts";
import { AttenuatedSessionTarget, callerForPerson } from "./person-root.ts";
import { RPC_STUB_PAGER_WEBSOCKET_HEADER } from "./context/rpc-stubs.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { IterateContextRpcTarget, type IterateContextNamespace } from "./iterate-context.ts";
import { SessionTeardown } from "./session.ts";
import { CoreContract, normalizeControlEvent, reduceCoreEventBatch } from "./stream/core-processor.ts";
import type { StreamEvent } from "iterate/stream/processor";

defineItxHost({
  firstPartyFacets: { mind: { className: "MindFacet" } },
  signingSecret: async () => "test-signing-secret-0123456789",
});

const GUEST: Person = { userId: "guest:tkt_1:abc", email: "", name: "Ada", method: "guest" };
const MIND: Person = {
  userId: "b".repeat(64),
  email: "",
  name: "iterate.peer.example",
  method: "mind",
  mind: { id: "b".repeat(64), hostname: "iterate.peer.example", userId: "b".repeat(64) },
};
const MEMBER: Person = { userId: "usr_member", email: "jonas@nustom.com", name: "jonas", method: "passkey" };
const ANON: PersonApiCaller = { person: null, member: false, via: null };

test("callerForPerson stamps member principal, guest onBehalfOf (without call so heldBy records it), and anonymous cleanly", async () => {
  const memberCaller = await callerForPerson({ person: MEMBER, member: true, via: "meet.bosync.com" });
  expect(memberCaller.principal).toEqual({ actor: "usr_member", email: "jonas@nustom.com", name: "jonas" });
  expect(memberCaller.via).toEqual({ appPage: "meet.bosync.com" });
  expect(memberCaller.onBehalfOf).toBeUndefined();

  const guestCaller = await callerForPerson({
    person: GUEST,
    member: false,
    via: "meet.bosync.com",
    ticket: { id: "tkt_1", path: "/agents/meet/room-1", createdBy: "usr_member" },
  });
  expect(guestCaller.principal).toBeNull();
  expect(guestCaller.onBehalfOf).toEqual({
    principal: { actor: "guest:tkt_1:abc", name: "Ada", kind: "guest" },
    via: { appPage: "meet.bosync.com" },
  });
  expect(guestCaller.cause?.onBehalfOf).toBeTypeOf("string");

  const anonCaller = await callerForPerson(ANON);
  expect(anonCaller.principal).toBeNull();
  expect(anonCaller.onBehalfOf).toBeUndefined();

  const mindCaller = await callerForPerson({ person: MIND, member: false, via: null });
  expect(mindCaller.principal).toBeNull();
  expect(mindCaller.onBehalfOf).toEqual({
    principal: {
      actor: "b".repeat(64),
      name: "iterate.peer.example",
      kind: "mind",
      hostname: "iterate.peer.example",
    },
  });
  expect(mindCaller.cause?.onBehalfOf).toBeTypeOf("string");
});

test("a guest's whoami names the guest, as the stamp of what they write does", async () => {
  const caller = await callerForPerson({ person: GUEST, member: false, via: "meet.bosync.com" });
  expect(await buildIdentityRoots({ path: "/agents/meet/room-1", caller: () => caller }).whoami()).toEqual({
    path: "/agents/meet/room-1",
    principal: { actor: "guest:tkt_1:abc", kind: "guest" },
    pageName: "itx.page.guest_guest_tkt_1_abc",
  });
  const anon = await callerForPerson(ANON);
  expect(await buildIdentityRoots({ path: "/", caller: () => anon }).whoami()).toEqual({ path: "/" });
});

test("a person's session (member or guest) lends its page only from itself: the lender is the person's page, as whoami names it", async () => {
  const attached: { onlyFrom?: string; appendEvents: { payload: { lentBy?: string } }[] }[] = [];
  const namespace = {
    getByName: () => ({
      fetch: async (_url: string, init: { headers: Record<string, string> }) => {
        attached.push(JSON.parse(decodeURIComponent(init.headers[RPC_STUB_PAGER_WEBSOCKET_HEADER]!)));
        return Response.json({ code: "UNAVAILABLE", message: "no pager in a unit test" }, { status: 503 });
      },
    }),
  } as unknown as IterateContextNamespace;
  const page = { dup: () => page };

  const guestCaller = await callerForPerson({ person: GUEST, member: false, via: "meet.bosync.com" });
  const guestSession = new IterateContextRpcTarget(namespace, DurableObjectNameCodec.address("/agents/meet/room-1"), new SessionTeardown(), () => {}, guestCaller);
  await expect(guestSession.provide("itx.page.guest_guest_tkt_1_abc.tab_1", page as never, { onlyFromItself: true })).rejects.toThrow("no pager");
  expect(attached[0]!.onlyFrom).toBe("itx.page.guest_guest_tkt_1_abc");
  expect(attached[0]!.appendEvents[0]!.payload.lentBy).toBe("itx.page.guest_guest_tkt_1_abc");

  const memberCaller = await callerForPerson({ person: MEMBER, member: true, via: "iterate.com" });
  const memberSession = new IterateContextRpcTarget(namespace, DurableObjectNameCodec.address("/apps/iterate"), new SessionTeardown(), () => {}, memberCaller);
  await expect(memberSession.provide("itx.page.usr_member.tab_1", page as never, { onlyFromItself: true })).rejects.toThrow("no pager");
  expect(attached[1]!.onlyFrom).toBe("itx.page.usr_member");
  expect(attached[1]!.appendEvents[0]!.payload.lentBy).toBe("itx.page.usr_member");

  const anon = new IterateContextRpcTarget(namespace, DurableObjectNameCodec.address("/"), new SessionTeardown(), () => {}, await callerForPerson(ANON));
  await expect(anon.provide("itx.page.x.tab_1", page as never, { onlyFromItself: true })).rejects.toThrow("cannot say who lends it");
});

test("AttenuatedSessionTarget forwards properties/methods to narrowed stub and disposes both narrowed stub and root teardown", async () => {
  let narrowedDisposed = 0;
  let rootDisposed = 0;
  class FakeNarrowed extends RpcTarget {
    whoami() {
      return { path: "/", guest: true };
    }
    cd(p: string) {
      return { path: p };
    }
    get kv() {
      return { get: (key: string) => `value of ${key}` };
    }
    [Symbol.dispose]() {
      narrowedDisposed += 1;
    }
  }
  const narrowed = new FakeNarrowed();
  let rootDropped = 0;
  const root = { sessionDropped() { rootDropped += 1; }, [Symbol.dispose]() { rootDisposed += 1; } };
  const session = new AttenuatedSessionTarget(narrowed, root) as unknown as {
    sessionLives(): true;
    sessionDropped(): void;
    whoami(): { path: string; guest: boolean };
    cd(p: string): { path: string };
    kv: { get(key: string): string };
    [Symbol.dispose](): void;
  };

  expect(session.sessionLives()).toBe(true);
  expect(session.whoami()).toEqual({ path: "/", guest: true });
  expect(session.cd("/agents/meet/room-1")).toEqual({ path: "/agents/meet/room-1" });
  // A name below the top (`mind.kv.get`) is walked by Workers RPC as an own property of a function.
  expect(session.kv.get("a")).toBe("value of a");
  expect(typeof session.kv).toBe("function");
  expect(Object.getOwnPropertyDescriptor(session.kv, "get")?.value).toBeTypeOf("function");

  // the boundary says the page gave its line up as dead before it lets the session go
  session.sessionDropped();
  expect(rootDropped).toBe(1);
  session[Symbol.dispose]();
  expect(narrowedDisposed).toBe(1);
  expect(rootDisposed).toBe(1);

  // When narrowMind returns root itself (member case), root is disposed exactly once
  let memberDisposed = 0;
  const memberRoot = { sessionDropped() {}, [Symbol.dispose]() { memberDisposed += 1; } };
  const memberSession = new AttenuatedSessionTarget(memberRoot, memberRoot);
  memberSession[Symbol.dispose]();
  expect(memberDisposed).toBe(1);
});

test("historical subscription-configured events with legacy persons fields still reduce cleanly without crashing replay", () => {
  const facetTarget = [
    "itx",
    "builtins",
    "facets",
    ["get", "frame", { source: { "worker.js": "export {}" }, className: "FrameFacet" }],
    "processEventBatch",
  ];
  const normalized = normalizeControlEvent(
    {
      type: "events.iterate.com/itx/subscription-configured",
      payload: { name: "frame", target: facetTarget, persons: { who: "guests" } } as never,
    },
    "/agents/meet/room-1",
  );
  expect("persons" in ((normalized.payload ?? {}) as Record<string, unknown>)).toBe(false);

  const ev: StreamEvent = {
    offset: 7,
    path: "/agents/meet/room-1",
    type: "events.iterate.com/itx/subscription-configured",
    payload: { name: "frame", target: facetTarget, persons: { who: "guests" } },
    createdAt: "2026-12-07T00:00:00Z",
    source: { origin: "/agents/meet/room-1" },
  };
  const s1 = reduceCoreEventBatch([ev], CoreContract.initialState(), (err) => {
    throw err;
  });
  expect(s1.subscriptions.frame?.hostedFacet?.name).toBe("frame");
  expect("persons" in (s1.subscriptions.frame ?? {})).toBe(false);
});

test("a scoped gadget stamps its authenticated grant and kind on the root pager alone", async () => {
  const attachments: unknown[] = [];
  const namespace = {
    getByName: () => ({
      fetch: async (_url: string, init: { headers: Record<string, string> }) => {
        attachments.push(JSON.parse(decodeURIComponent(init.headers[RPC_STUB_PAGER_WEBSOCKET_HEADER]!)));
        return Response.json({ message: "no pager in a unit test" }, { status: 503 });
      },
    }),
  } as unknown as IterateContextNamespace;
  const scope = new IterateContextRpcTarget(namespace, DurableObjectNameCodec.address("/"),
    new SessionTeardown(), () => {}, { principal: { actor: "bridge-sample" }, grant: "key:sample", approvedBy: "member" });
  const target = { dup() { return this; } };
  const metadata = { onlyFromItself: true, gadget: "mac", typescript: "interface Actor {}" } as const;
  for (const input of [null, true, "mac", []])
    await expect(scope.provide("itx.sample.mac", target, input as never)).rejects.toThrow("registration options");
  await expect(scope.provide("itx.sample.mac", target, { device: true } as never)).rejects.toThrow(/Unsupported registration/);
  await expect(scope.provide("itx.sample.mac", target, { gadget: "Bad kind" })).rejects.toThrow("lowercase");
  await expect(scope.cd("/other").provide("itx.sample.mac", target, metadata)).rejects.toThrow("root");
  await expect(scope.provide("itx.sample.mac", target, metadata)).rejects.toThrow("no pager");
  expect(attachments[0]).not.toHaveProperty("device");
  expect(attachments).toEqual([expect.objectContaining({
    rpcStubKey: "itx.sample.mac", gadget: "mac", onlyFrom: "key:sample",
    lenderStamp: { principal: null, grant: "key:sample", approvedBy: "member" },
    appendEvents: [expect.objectContaining({
      payload: expect.objectContaining({ lentBy: "key:sample", typescript: metadata.typescript }),
    })],
  })]);
});

test("a cookie-only member cannot register a gadget or change its name before obtaining a grant", async () => {
  let dials = 0;
  const namespace = {
    getByName: () => ({
      async fetch() {
        dials++;
        return Response.json({ message: "ordinary page lend" }, { status: 503 });
      },
    }),
  } as unknown as IterateContextNamespace;
  const cookie = new IterateContextRpcTarget(namespace, DurableObjectNameCodec.address("/"),
    new SessionTeardown(), () => {}, { principal: { actor: MEMBER.userId, email: MEMBER.email } });
  const target = { dup() { return this; } };
  await expect(cookie.provide("itx.custom.x", target, { gadget: "custom" }))
    .rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(dials).toBe(0);
  await expect(cookie.provide("itx.custom.x", target)).rejects.toThrow("ordinary page lend");
  expect(dials).toBe(1);
});
