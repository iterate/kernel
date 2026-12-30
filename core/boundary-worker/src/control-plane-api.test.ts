// The control plane's API as the boundary ends it (./control-plane-api.ts, ./session-mind.ts): the
// real answer to a request at `/api`, dialled over capnweb's own WebSocket pair, with an auth
// Worker and a mind that say what they were asked.
import {
  newWebSocketRpcSession,
  type RpcStub,
  RpcTarget,
  upgradeWebSocketResponse,
  WebSocketPair,
} from "capnweb";
import type { ControlPlaneApi } from "iterate/api";
import type { ApiCaller, AuthService, MetricPoint, MindTarget } from "iterate/workers";
import { expect, test, vi } from "vitest";
import { binaryWritesProtocol, byteCallsProtocol } from "../../lib/vendor/capnweb/byte-transport.mjs";
import { controlPlaneApiResponse } from "./control-plane-api.ts";

const CONTROL_PLANE = "https://iterate.example.com";
const PETSHOP_ORIGIN = "https://petshop.example.com";
const MEMBER = "a-member's-token";
const HOST_CUSTOMER = "a-petshop-customer's-token";
const HOST_MEMBER = "a-petshop-member's-token";
const HOST_GUEST = "a-petshop-guest's-token";
const KEY = "a-key's-token";
const MIND_ID = "a".repeat(64);
const COOKIE = "__Host-iterate-session=a-live-session";
const ANONYMOUS = "itan_a-petshop-visitor";
const BROWSER_ID = "ab".repeat(8);

test.each(["capnweb.json.v1", "capnweb.scalar.client.v3", byteCallsProtocol + ".other"])(
  "rejects an unsupported offer %s before starting RPC", (offer) => {
    const stack = stackOf();
    expect(stack.upgrade({ "Sec-WebSocket-Protocol": offer }).status).toBe(400);
    expect(stack.apis).toEqual([]);
  },
);

test.each([
  [binaryWritesProtocol, binaryWritesProtocol],
  [byteCallsProtocol, byteCallsProtocol],
  ["capnweb.scalar.client.v3, " + byteCallsProtocol, byteCallsProtocol],
])("the frame encoding offered by %s grants no access", async (offer, expected) => {
  const stack = stackOf();
  const { api, selected, socket } = stack.dial({ "Sec-WebSocket-Protocol": offer });
  try {
    expect(selected).toBe(expected);
    await expect(Promise.resolve(api.authenticate("a-dead-token"))).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(stack.apis).toEqual([]);
    expect(await api.authenticate(MEMBER).mind.whoami()).toEqual({ path: "/" });
    expect(stack.apis).toHaveLength(1);
  } finally {
    socket.close();
  }
});

test.each<[string, number]>([
  [byteCallsProtocol, 2],
  [binaryWritesProtocol, 2],
  [binaryWritesProtocol, 3],
])("raw write on %s (tag %i) leaves controls free during delivery", async (protocol, tag) => {
  const ready = Promise.withResolvers<Uint8Array>();
  const drain = Promise.withResolvers<void>();
  const stack = stackOf({ write(bytes) { ready.resolve(bytes); return drain.promise; } });
  const { socket } = stack.connect({ "Sec-WebSocket-Protocol": protocol });
  const replies: number[] = [];
  socket.addEventListener("message", ({ data }) => {
    if (typeof data !== "string") return;
    const [op, id] = JSON.parse(data);
    if (op === "resolve") replies.push(id);
  });
  try {
    socket.send(JSON.stringify(["push", ["pipeline", 0, ["authenticate"], [MEMBER]]]));
    socket.send(JSON.stringify(["push", ["pipeline", 1, ["mind", "cd"], ["/"]]]));
    socket.send(Uint8Array.of(tag, 2, 0, 0, 0, 7, 0, 255).buffer);
    expect(await ready.promise).toEqual(Uint8Array.of(7, 0, 255));
    socket.send(JSON.stringify(["push", ["pipeline", 2, ["whoami"], []]]));
    socket.send(JSON.stringify(["pull", 4]));
    await vi.waitFor(() => expect(replies).toEqual([4]));
    drain.resolve();
    // An ordinary write needs an explicit pull. A stream gets an implicit receipt.
    if (tag === 3) socket.send(JSON.stringify(["pull", 3]));
    await vi.waitFor(() => expect(replies).toEqual([4, 3]));
  } finally {
    drain.resolve();
    socket.close();
  }
});

test("a token in the call: the mind is asked once, with who the token is and never the token, and the first call is pipelined", async () => {
  const stack = stackOf();
  const { api } = stack.dial();
  // nothing awaited before the call: the root, the session and the mind go with it
  expect(await api.authenticate(MEMBER).mind.whoami()).toEqual({ path: "/" });
  expect(stack).toMatchObject({
    asked: [[MEMBER, `${CONTROL_PLANE}/api`]],
    apis: [{ principal: { actor: "user_ada", email: "ada@example.com" }, grant: "grant_1" }],
  });
});

test("with nothing in the call, the bearer of the socket's own request is the credential", async () => {
  const stack = stackOf();
  const { api } = stack.dial({ authorization: `Bearer ${MEMBER}` });
  expect(await api.authenticate().mind.whoami()).toEqual({ path: "/" });
  expect(stack).toMatchObject({ asked: [[MEMBER, `${CONTROL_PLANE}/api`]] });
});

test("with nothing in the call and no bearer, the session cookie counts from the control plane's own origin", async () => {
  const stack = stackOf();
  const { api } = stack.dial({ cookie: COOKIE, origin: CONTROL_PLANE });
  expect(await api.authenticate().mind.whoami()).toEqual({ path: "/" });
  expect(stack).toMatchObject({
    cookies: [COOKIE],
    // a cookie's session has no grant
    apis: [{ principal: { actor: "user_ada", email: "ada@example.com" } }],
  });
  expect(stack.apis[0]).not.toHaveProperty("grant");
});

test("the cookie of a person who is no member opens no session", async () => {
  const stack = stackOf({ member: false });
  const { api } = stack.dial({ cookie: COOKIE, origin: CONTROL_PLANE });
  await expect(Promise.resolve(api.authenticate())).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
  expect(stack).toMatchObject({ apis: [] });
});

test("cross-origin authenticate() with no token ignores the control-plane cookie and opens an anonymous person session", async () => {
  const stack = stackOf();
  // Even if the browser sends the same-site control-plane cookie on a cross-origin WS from demo,
  // the cookie is ignored and auth.browserSession is never called: zero D1 writes, zero member power.
  const { api } = stack.dial({ cookie: COOKIE, origin: "https://demo.example.com" });
  const mind = api.authenticate().mind;
  expect(await mind.whoami()).toEqual({ path: "/" });
  expect(stack.cookies).toEqual([]);
  // Never copy an unverified Origin header into `via` for anonymous callers.
  expect(stack.apis).toEqual([{ person: null, member: false, via: null }]);
  // Boundary forwards calls directly to the attenuated stub returned by mind.api(who).
  expect(await mind.cd("/apps/garple").whoami()).toEqual({ path: "/" });
});

test("host-scoped identity tokens pass proven person/member/via to mind.api and bind to Origin", async () => {
  const stack = stackOf();

  // 1. Registered non-member customer on petshop.example.com
  const customerMind = stack
    .dial({ origin: PETSHOP_ORIGIN })
    .api.authenticate(HOST_CUSTOMER).mind;
  expect(await customerMind.whoami()).toEqual({ path: "/" });
  expect(stack.apis.at(-1)).toEqual({
    person: {
      userId: "user_bob",
      email: "bob@customers.example",
      name: "bob",
      method: "email",
    },
    member: false,
    via: "petshop.example.com",
  });
  expect(await customerMind.cd("/apps/petshop").whoami()).toEqual({ path: "/" });

  // 2. Mind member with a petshop-scoped identity token passes member: true + via to narrowMind
  const shopAdminMind = stack
    .dial({ origin: PETSHOP_ORIGIN })
    .api.authenticate(HOST_MEMBER).mind;
  expect(await shopAdminMind.whoami()).toEqual({ path: "/" });
  expect(stack.apis.at(-1)).toEqual({
    person: {
      userId: "user_ada",
      email: "ada@example.com",
      name: "ada",
      method: "passkey",
    },
    member: true,
    via: "petshop.example.com",
  });

  // 3. Guest token has empty email and member: false
  const guestMind = stack
    .dial({ origin: PETSHOP_ORIGIN })
    .api.authenticate(HOST_GUEST).mind;
  expect(await guestMind.whoami()).toEqual({ path: "/" });
  expect(stack.apis.at(-1)).toEqual({
    person: { userId: "user_guest", email: "", name: "Guest Alice", method: "guest" },
    member: false,
    via: "petshop.example.com",
  });

  // 4. Same host-scoped token presented from a DIFFERENT origin is refused (origin-bound audience!)
  const wrongOrigin = stack.dial({ origin: "https://evil.example.com" }).api;
  await expect(Promise.resolve(wrongOrigin.authenticate(HOST_MEMBER))).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
  // And with no Origin header at all, host-scoped token is refused too
  const noOrigin = stack.dial().api;
  await expect(Promise.resolve(noOrigin.authenticate(HOST_MEMBER))).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
});

test("external Clerk-mode origins never inherit member: true on person sessions", async () => {
  const stack = stackOf();
  const extMind = stack
    .dial({ origin: "https://cool-app.outside.test" })
    .api.authenticate("external-member-token").mind;
  expect(await extMind.whoami()).toEqual({ path: "/" });
  expect(stack.apis.at(-1)).toMatchObject({
    person: { userId: "user_ada", email: "ada@example.com", method: "passkey" },
    member: false,
    via: "cool-app.outside.test",
  });
});

test("golden ticket session tokens (itgs_) verify through mind.verifyTicketSession and open ticketed person session", async () => {
  const stack = stackOf();
  const guestMind = stack
    .dial({ origin: "https://meet.example.com" })
    .api.authenticate("itgs_valid").mind;
  expect(await guestMind.whoami()).toEqual({ path: "/" });
  expect(stack.apis.at(-1)).toEqual({
    person: { userId: "guest:tkt_1:abc", email: "", name: "Ada", method: "guest" },
    member: false,
    via: "meet.example.com",
    ticket: { id: "tkt_1", path: "/apps/meet" },
  });
  // Invalid or revoked ticket session is refused without falling back to auth.whoIs
  const bad = stack.dial({ origin: "https://meet.example.com" }).api;
  await expect(Promise.resolve(bad.authenticate("itgs_revoked"))).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
});

test("an anonymous session token (itan_) is verified by the mind alone and is bound to the origin it was made for", async () => {
  const stack = stackOf();
  const mind = stack.dial({ origin: PETSHOP_ORIGIN }).api.authenticate(ANONYMOUS).mind;
  expect(await mind.whoami()).toEqual({ path: "/" });
  expect(stack.apis).toEqual([
    {
      person: { userId: `anon:${BROWSER_ID}`, email: "", name: "Visitor", method: "anonymous" },
      member: false,
      via: "petshop.example.com",
      browserId: BROWSER_ID,
    },
  ]);
  for (const [origin, token] of [
    ["https://other.example.com", ANONYMOUS],
    [PETSHOP_ORIGIN, "itan_forged"],
  ])
    await expect(
      Promise.resolve(stack.dial({ origin: origin! }).api.authenticate(token)),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  // zero D1: the auth Worker is never asked about an itan_ token, live or dead
  expect(stack).toMatchObject({ asked: [], apis: [expect.anything()] });
});

test("authenticate([itan_, bearer]) opens one session: the signed-in person, the visitor's browser, and a proof of each with its own end", async () => {
  const stack = stackOf();
  const mind = stack
    .dial({ origin: PETSHOP_ORIGIN })
    .api.authenticate([ANONYMOUS, HOST_CUSTOMER]).mind;
  expect(await mind.whoami()).toEqual({ path: "/" });
  expect(stack.apis).toEqual([
    {
      person: { userId: "user_bob", email: "bob@customers.example", name: "bob", method: "email" },
      member: false,
      via: "petshop.example.com",
      browserId: BROWSER_ID,
      proofs: [
        {
          kind: "browser",
          id: BROWSER_ID,
          audience: PETSHOP_ORIGIN,
          endsAt: stack.anonymousEndsAt,
        },
        {
          kind: "user",
          id: "user_bob",
          method: "email",
          email: "bob@customers.example",
          name: "bob",
          audience: PETSHOP_ORIGIN,
          endsAt: stack.tokenEndsAt,
        },
      ],
    },
  ]);
  // the mind never gets a token
  expect(JSON.stringify(stack.apis)).not.toContain(HOST_CUSTOMER);
});

test("a list of credentials opens nothing unless each is a person's and live, and what is no token is refused before anyone is asked", async () => {
  const stack = stackOf();
  for (const list of [
    [ANONYMOUS, "a-dead-token"],
    ["itan_forged", HOST_CUSTOMER],
    // a member's whole-mind token or a key never rides beside another credential
    [ANONYMOUS, MEMBER],
    [ANONYMOUS, KEY],
  ])
    await expect(
      Promise.resolve(stack.dial({ origin: PETSHOP_ORIGIN }).api.authenticate(list)),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  expect(stack.apis).toEqual([]);
  const before = stack.asked.length;
  for (const given of [[], [ANONYMOUS, ""], [ANONYMOUS, 7], Array.from({ length: 9 }, () => ANONYMOUS), ""])
    await expect(
      Promise.resolve(stack.dial({ origin: PETSHOP_ORIGIN }).api.authenticate(given as never)),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(stack.asked).toHaveLength(before);
});

test("a token in the call is the one credential asked about: a live cookie beside a dead token opens nothing", async () => {
  const stack = stackOf();
  const { api } = stack.dial({ cookie: COOKIE, origin: CONTROL_PLANE });
  await expect(Promise.resolve(api.authenticate("a-dead-token"))).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
  expect(stack).toMatchObject({ cookies: [] });
  // a refused credential may be followed by one that is not, on the same socket
  expect(await api.authenticate(MEMBER).mind.whoami()).toEqual({ path: "/" });
});

test("a key's session has whoami and provide, and nothing else: no cd, and no other name is asked of the mind", async () => {
  const stack = stackOf();
  const mind = stack.dial().api.authenticate(KEY).mind;
  expect(await mind.whoami()).toEqual({ path: "/" });
  await mind.provide("itx.printer", new (class extends RpcTarget {})() as never);
  expect(stack.lends).toHaveLength(1);
  // the cast: the fake mind's own names, which a client's type of the mind does not hold
  const fake = mind as unknown as RpcStub<ReturnType<typeof mindOf>>;
  for (const refused of [() => mind.cd("/agents").whoami(), () => mind.readEvents(0, 1)])
    await expect(Promise.resolve(refused())).rejects.toMatchObject({ code: "FORBIDDEN" });
  // a path under a name that the key has not got ends at that name
  await expect(Promise.resolve(fake.files.write("/a.txt", new ReadableStream()))).rejects.toThrow(
    "is not a function",
  );
});

test("one socket has one session: a second authenticate is refused, and the mind is asked once", async () => {
  const stack = stackOf();
  const { api } = stack.dial();
  await api.authenticate(MEMBER).mind.whoami();
  await expect(Promise.resolve(api.authenticate(KEY))).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  expect(stack.apis).toHaveLength(1);
});

type Lend = {
  match: unknown;
  target?: unknown;
  options: unknown;
  at?: string;
  holder: { fetch(id: string, steps: [], request: Request, context: string): Promise<unknown> };
};

function mindOf(lends: Lend[] = [], at?: string, write?: (bytes: Uint8Array) => Promise<void>) {
  class Files extends RpcTarget {
    async write(path: string, stream: ReadableStream) {
      return `wrote ${path}: ${await new Response(stream).text()}`;
    }
  }
  class Mind extends RpcTarget {
    write(bytes: Uint8Array) {
      return write?.(bytes);
    }
    whoami() {
      return { path: "/" };
    }
    get files() {
      return new Files();
    }
    provide(match: unknown, target: unknown, options: unknown, holder: Lend["holder"]) {
      const row = typeof target === "string" ? { target } : {};
      lends.push({ match, ...row, options, at, holder });
    }
    cd(path: string) {
      return mindOf(lends, path, write);
    }
  }
  return new Mind();
}

test("a page's liveness probe is answered at the socket's own end: no auth Worker, no mind", async () => {
  const stack = stackOf();
  const { api } = stack.dial();
  const session = api.authenticate(MEMBER);
  await session.mind.whoami();
  expect(await api.itxLivenessProbe()).toBe(true);
  expect(stack).toMatchObject({ asked: [[MEMBER, `${CONTROL_PLANE}/api`]], fetched: [] });
  expect(stack.apis).toHaveLength(1);
});

test("a busy gadget and a quiet peer without an actor share the API's link sampling", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const stack = stackOf({ metrics: true });
    let replies = 0;
    class Actor extends RpcTarget {
      itxLivenessProbe() {
        replies++;
        return true;
      }
    }
    const gadget = stack.dial({}, new Actor());
    const key = "itx.clients.note";
    const itx = gadget.api.authenticate(MEMBER).mind.cd("/");
    await itx.provide(["itx", "clients", "note"], new Actor() as never, { gadget: "esp" });
    const legacy = stack.dial();
    await legacy.api.authenticate(MEMBER).mind.whoami();
    await vi.advanceTimersByTimeAsync(15_000);
    await itx.whoami();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stack.points).toHaveLength(0);
    await itx.whoami();
    await legacy.api.itxLivenessProbe();
    expect(stack.points).toHaveLength(2);
    const [first, second] = stack.points;
    expect(first!.blobs).toEqual(["api.link", "/gadgets/live/clients.note", key, expect.any(String), "ok", "open"]);
    expect(second!.blobs).toEqual(["api.link", "/", "", expect.any(String), "rpc-error", "open"]);
    expect(second!.blobs![3]).not.toBe(first!.blobs![3]);
    expect(stack.observed[0]).toMatchObject(["/gadgets/live/clients.note", [{
      type: "events.iterate.com/itx/link-measured", ephemeral: true,
      payload: { connectionId: first!.blobs![3], rpcStubKey: key, measuredAt: Date.now(), elapsedMs: 20_000 },
    }]]);
    for (const point of stack.points) {
      const d = point.doubles!;
      expect(d[4]).toBeGreaterThan(0);
      expect(d[5]).toBeGreaterThan(0);
      expect(d[1]).toBe(d[8]! * 8 / 20_000);
      expect(d[2]).toBe(d[9]! * 8 / 20_000);
    }
    await vi.advanceTimersByTimeAsync(60_000);
    await itx.whoami();
    await legacy.api.itxLivenessProbe();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(stack.points).toHaveLength(4);
    // The gadget stayed active. Heartbeats alone never wake the mind.
    expect(stack.observed.map(([path]) => path)).toEqual(["/gadgets/live/clients.note", "/", "/gadgets/live/clients.note"]);
    expect(replies).toBe(1);
    expect(JSON.stringify([stack.observed, stack.points])).not.toContain(MEMBER);
    expect(stack.apis).toHaveLength(2);
    gadget.socket.close(1000);
    legacy.socket.close(1000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stack.points).toHaveLength(6);
  } finally {
    vi.useRealTimers();
  }
});

class Handle extends RpcTarget {
  readonly #disposed: () => void;
  constructor(disposed: () => void) {
    super();
    this.#disposed = disposed;
  }
  [Symbol.dispose]() {
    this.#disposed();
  }
}

// A handle let go before the mind has run the drop would end its lend as a goodbye.
// The page's close is answered at once: only the release of the root and the handles waits for the drop.
test("a page that gives its line up as dead ends its session in the mind as a drop, before its handles go; a clean close does not", async () => {
  for (const [code, ends] of [
    [4003, ["close answered", "dropped", "disposed", "handle disposed"]],
    [1000, ["disposed", "handle disposed", "close answered"]],
  ] as const) {
    const stack = stackOf();
    const { api, socket } = stack.dial();
    await (api.authenticate(MEMBER).mind as unknown as { subscribe(): Promise<unknown> }).subscribe();
    socket.addEventListener("close", () => void stack.ends.push("close answered"));
    socket.close(code, "the page's close");
    await vi.waitFor(() => expect(stack.ends).toEqual(ends));
  }
});

function renewalOf(stack: ReturnType<typeof stackOf>) {
  return {
    principal: { actor: "user_ada", email: "ada@example.com" },
    grant: "grant_1",
    member: true,
    method: "passkey" as const,
    expiresAt: stack.tokenEndsAt / 1000 + 1,
  };
}

test("renew keeps the same mind and handles only until the newly proved deadline", async () => {
  vi.useFakeTimers();
  try {
    const stack = stackOf({ tokenEndsInMs: 1000 });
    const { api, socket } = stack.dial({ "Sec-WebSocket-Protocol": byteCallsProtocol });
    const mind = api.authenticate(MEMBER).mind;
    await mind.whoami();
    const whoIs = vi.spyOn(stack.auth, "whoIs").mockResolvedValue(renewalOf(stack));
    expect(await api.renew("renewed")).toBe(true);
    expect(whoIs.mock.calls).toEqual([["renewed", CONTROL_PLANE + "/api"]]);
    await vi.advanceTimersByTimeAsync(1999);
    expect(await mind.whoami()).toEqual({ path: "/" });
    expect(stack.apis).toHaveLength(1);
    expect(stack.ends).toEqual([]);
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (e) => resolve(e.code)));
    await vi.advanceTimersByTimeAsync(1);
    expect(await closed).toBe(1008);
    await vi.advanceTimersByTimeAsync(5);
    expect(stack.ends).toEqual(["dropped", "disposed"]);
  } finally {
    vi.useRealTimers();
  }
});

test("renew never authenticates, switches sign-in or falls back to another proof", async () => {
  const stack = stackOf();
  for (const credential of [undefined, KEY, HOST_MEMBER, [ANONYMOUS, HOST_MEMBER]]) {
    const { api, socket } = stack.dial(credential ? { origin: PETSHOP_ORIGIN } : { origin: CONTROL_PLANE, cookie: COOKIE });
    expect(await api.renew(MEMBER)).toBe(false);
    await api.authenticate(credential).mind.whoami();
    const before = stack.asked.length;
    expect(await api.renew(MEMBER)).toBe(false);
    expect(stack.asked).toHaveLength(before);
    socket.close();
  }
  const { api, socket } = stack.dial();
  await api.authenticate(MEMBER).mind.whoami();
  const next = renewalOf(stack);
  const whoIs = vi.spyOn(stack.auth, "whoIs");
  for (const change of [
    { member: false }, { method: undefined }, { method: "email" as const },
    { grant: "" }, { grant: "other" }, { provide: "printer" },
    { principal: { ...next.principal, actor: "someone_else" } },
    { principal: { ...next.principal, email: "other@example.com" } },
    { principal: { ...next.principal, impersonatedBy: next.principal } },
    { expiresAt: Infinity }, { expiresAt: next.expiresAt - 1 },
  ]) {
    whoIs.mockResolvedValueOnce({ ...next, ...change });
    expect(await api.renew("other")).toBe(false);
  }
  whoIs.mockRejectedValueOnce(new Error("private"));
  expect(await api.renew("private")).toBe(false);
  expect(await api.renew(HOST_MEMBER)).toBe(false);
  expect(whoIs).toHaveBeenLastCalledWith(HOST_MEMBER, CONTROL_PLANE + "/api");
  expect(await api.itxLivenessProbe()).toBe(true);
  socket.close();
});

test("installer, legacy and grantless identities cannot acquire renewal by presenting a member token", async () => {
  const stack = stackOf();
  const next = renewalOf(stack);
  const whoIs = vi.spyOn(stack.auth, "whoIs");
  for (const change of [
    { principal: { actor: "installer" }, grant: "installer:test", method: undefined },
    { method: undefined },
    { grant: "" },
  ]) {
    const { api, socket } = stack.dial();
    whoIs.mockResolvedValueOnce({ ...next, ...change, expiresAt: stack.tokenEndsAt / 1000 });
    await api.authenticate("original").mind.whoami();
    whoIs.mockClear();
    expect(await api.renew(MEMBER)).toBe(false);
    expect(whoIs).not.toHaveBeenCalled();
    socket.close();
  }
});

test.each(["expired", "closed"])("renew cannot overlap or revive a socket that %s during proof", async (end) => {
  vi.useFakeTimers();
  try {
    const stack = stackOf({ tokenEndsInMs: 1000 });
    const { api, socket } = stack.dial();
    await api.authenticate(MEMBER).mind.whoami();
    const proof = Promise.withResolvers<ReturnType<typeof renewalOf>>();
    const whoIs = vi.spyOn(stack.auth, "whoIs").mockReturnValue(proof.promise);
    const pending = Promise.resolve(api.renew("later")).catch(() => "disconnected");
    await vi.advanceTimersByTimeAsync(0);
    expect(await api.renew("overlap")).toBe(false);
    if (end === "closed") socket.close();
    else vi.setSystemTime(stack.tokenEndsAt);
    await vi.advanceTimersByTimeAsync(0);
    const timers = vi.getTimerCount();
    proof.resolve(renewalOf(stack));
    expect(await pending).toBe(end === "closed" ? "disconnected" : false);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(timers);
    if (end === "expired") expect(await api.renew("late")).toBe(false);
    expect(whoIs).toHaveBeenCalledTimes(1);
    socket.close();
  } finally {
    vi.useRealTimers();
  }
});

// A sign-in's end is a drop: what the page lent keeps its name for the grace, and its next socket takes it back.
test("a session whose sign-in ends is closed 1008 and ends in the mind as a drop, before its handles go", async () => {
  const stack = stackOf({ tokenEndsInMs: 300 });
  const { api, socket } = stack.dial();
  await (api.authenticate(MEMBER).mind as unknown as { subscribe(): Promise<unknown> }).subscribe();
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  expect(await closed).toBe(1008);
  await vi.waitFor(() => expect(stack.ends).toEqual(["dropped", "disposed", "handle disposed"]));
});

// A second close frame is a fault at the page: Chrome logs "Close received after close".
test("the boundary closes the socket once, however its session ends", async () => {
  for (const end of [
    (socket: WebSocket) => socket.close(1000, "the page's close"),
    (socket: WebSocket) => socket.close(4003, "the page gives its line up"),
    undefined,
  ]) {
    const stack = stackOf(end ? {} : { tokenEndsInMs: 300 });
    const { api, socket } = stack.dial();
    const close = vi.spyOn(Object.getPrototypeOf(socket) as WebSocket, "close");
    await (api.authenticate(MEMBER).mind as unknown as { subscribe(): Promise<unknown> }).subscribe();
    end?.(socket);
    await vi.waitFor(() => expect(stack.ends).toContain("handle disposed"));
    expect(close.mock.contexts.filter((half) => half !== socket)).toHaveLength(1);
    close.mockRestore();
  }
});

test("one lifetime registration closes the socket when the mind releases it", async () => {
  const watch = vi.fn<(lifetime: Disposable) => void>();
  const stack = stackOf({ watch });
  const { api, socket } = stack.dial();
  const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
  await api.authenticate(MEMBER).mind.whoami();
  expect(watch).toHaveBeenCalledTimes(1);
  watch.mock.calls[0]![0][Symbol.dispose]();
  expect(await closed).toBe(1012);
  expect(stack.ends).toEqual(["disposed"]);
});

function stackOf(options: {
  member?: boolean;
  tokenEndsInMs?: number;
  metrics?: boolean;
  watch?: (lifetime: Disposable) => void;
  write?: (bytes: Uint8Array) => Promise<void>;
} = {}) {
  const points: MetricPoint[] = [];
  const observed: Parameters<MindTarget["append"]>[] = [];
  const telemetry = {
    async writeMetrics(batch: MetricPoint[]) {
      points.push(...batch);
    },
  };
  const asked: string[][] = [];
  const fetched: string[] = [];
  const cookies: (string | null)[] = [];
  const apis: ApiCaller[] = [];
  const lends: Lend[] = [];
  const ends: string[] = [];
  const tokenEndsAt = (Date.now() + (options.tokenEndsInMs ?? 3_600_000)) / 1000;
  const anonymousEndsAt = Date.now() + 86_400_000;
  const auth: Pick<AuthService, "whoIs" | "browserSession" | "fetch" | "mindOfToken"> = {
    whoIs: async (token, resource) => {
      asked.push([token, resource]);
      if (token === HOST_CUSTOMER) {
        if (resource !== PETSHOP_ORIGIN) return null;
        return {
          principal: { actor: "user_bob", email: "bob@customers.example" },
          grant: "grant_customer",
          expiresAt: tokenEndsAt,
          member: false,
          method: "email",
        };
      }
      if (token === HOST_MEMBER) {
        if (resource !== PETSHOP_ORIGIN) return null;
        return {
          principal: { actor: "user_ada", email: "ada@example.com" },
          grant: "grant_shop_admin",
          expiresAt: tokenEndsAt,
          member: true,
          method: "passkey",
        };
      }
      if (token === "external-member-token") {
        if (resource !== "https://cool-app.outside.test") return null;
        return {
          principal: { actor: "user_ada", email: "ada@example.com" },
          grant: "grant_external",
          expiresAt: tokenEndsAt,
          member: true,
          method: "passkey",
        };
      }
      if (token === HOST_GUEST) {
        if (resource !== PETSHOP_ORIGIN) return null;
        return {
          principal: { actor: "user_guest" },
          grant: "grant_guest",
          expiresAt: tokenEndsAt,
          member: false,
          method: "guest",
          name: "Guest Alice",
        };
      }
      if (resource !== `${CONTROL_PLANE}/api`) return null;
      if (token === KEY)
        return {
          principal: { actor: "service_printer" },
          grant: "key:1",
          expiresAt: tokenEndsAt,
          member: false,
          provide: "printer",
        };
      if (token !== MEMBER) return null;
      return {
        principal: { actor: "user_ada", email: "ada@example.com" },
        grant: "grant_1",
        method: "passkey",
        expiresAt: tokenEndsAt,
        member: true,
      };
    },
    browserSession: async (cookie) => {
      cookies.push(cookie);
      return {
        userId: "user_ada",
        email: "ada@example.com",
        member: options.member ?? true,
        method: "passkey",
        expiresAt: (Date.now() + 30 * 24 * 3_600_000) / 1000,
      };
    },
    fetch: async (request) => {
      fetched.push(new Request(request).url);
      return Response.json({ keys: ["the stack's published key"] });
    },
    mindOfToken: async () => null,
  };
  const mind = {
    verifyTicketSession: async (token: string) =>
      token === "itgs_valid"
        ? {
            person: {
              userId: "guest:tkt_1:abc",
              email: "" as const,
              name: "Ada",
              method: "guest" as const,
            },
            ticket: { id: "tkt_1", path: "/apps/meet" },
            endsAt: Date.now() + 3_600_000,
          }
        : null,
    verifyAnonymousSession: async (token: string) =>
      token === ANONYMOUS
        ? {
            person: {
              userId: `anon:${BROWSER_ID}`,
              email: "" as const,
              name: "Visitor",
              method: "anonymous" as const,
            },
            browserId: BROWSER_ID,
            via: "petshop.example.com",
            endsAt: anonymousEndsAt,
          }
        : null,
    async append(...args: Parameters<MindTarget["append"]>) {
      observed.push(args);
    },
    api: async (who: ApiCaller) => {
      apis.push(who);
      return Object.assign(mindOf(lends, undefined, options.write), {
        sessionLives: (lifetime: Disposable) => {
          if (!options.watch) return true;
          options.watch(lifetime);
          return "watching";
        },
        subscribe: () => new Handle(() => void ends.push("handle disposed")),
        // Workers RPC answers a call later, and lets a stub go at once: the mind runs the drop a turn later
        sessionDropped: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          ends.push("dropped");
        },
        [Symbol.dispose]: () => void ends.push("disposed"),
      });
    },
    fetch: async () => {
      const pair = new WebSocketPair();
      pair[1].accept();
      return upgradeWebSocketResponse(pair[0]);
    },
  };
  return {
    auth,
    asked,
    fetched,
    ends,
    cookies,
    apis,
    lends,
    anonymousEndsAt,
    tokenEndsAt: tokenEndsAt * 1000,
    points,
    observed,
    dial(headers: Record<string, string> = {}, local?: RpcTarget) {
      const { socket, selected } = this.connect(headers);
      return { api: newWebSocketRpcSession<ControlPlaneApi>(socket, local), socket, selected };
    },
    connect(headers: Record<string, string>) {
      const answer = this.upgrade(headers);
      const socket = (answer as unknown as { webSocket: WebSocket }).webSocket;
      socket.accept();
      return { socket, selected: answer.headers.get("Sec-WebSocket-Protocol") };
    },
    upgrade(headers: Record<string, string>) {
      return controlPlaneApiResponse(
        new Request(`${CONTROL_PLANE}/api`, { headers: { upgrade: "websocket", ...headers } }),
        {
          auth,
          telemetry: options.metrics ? telemetry : undefined,
          config: {
            mindId: MIND_ID,
            controlPlaneHostname: "iterate.example.com",
            topology: "full-cloudflare",
          },
          mind,
        },
      );
    },
  };
}

test.each([undefined, byteCallsProtocol])("a raw socket's root on %s answers the liveness probe before and after authenticate", async (protocol) => {
  const stack = stackOf();
  const { socket } = stack.connect(protocol ? { "Sec-WebSocket-Protocol": protocol } : {});
  const replies: unknown[] = [];
  socket.addEventListener("message", ({ data }) => {
    if (typeof data === "string") replies.push(JSON.parse(data));
  });
  try {
    const send = (...frames: unknown[]) => frames.forEach((frame) => socket.send(JSON.stringify(frame)));
    send(
      ["push", ["pipeline", 0, ["itxLivenessProbe"], []]],
      ["pull", 1],
      ["push", ["pipeline", 0, ["authenticate"], [MEMBER]]],
      ["push", ["pipeline", 2, ["mind", "whoami"], []]],
      ["pull", 3],
    );
    await vi.waitFor(() => expect(replies).toEqual([["resolve", 1, true], ["resolve", 3, { path: "/" }]]));
    send(["push", ["pipeline", 0, ["itxLivenessProbe"], []]], ["pull", 4]);
    await vi.waitFor(() => expect(replies).toHaveLength(3));
    expect(replies[2]).toEqual(["resolve", 4, true]);
  } finally {
    socket.close();
  }
});
