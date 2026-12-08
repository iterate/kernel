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
import type {
  ApiCaller,
  AuthService,
  ControlPlaneSession,
  EgressGatewayProviders,
  MindTarget,
} from "iterate/workers";
import { expect, test, vi } from "vitest";
import { controlPlaneApiResponse } from "./control-plane-api.ts";

const CONTROL_PLANE = "https://iterate.example.com";
const PETSHOP_ORIGIN = "https://petshop.example.com";
const MEMBER = "a-member's-token";
const HOST_CUSTOMER = "a-petshop-customer's-token";
const HOST_MEMBER = "a-petshop-member's-token";
const HOST_GUEST = "a-petshop-guest's-token";
const MELD_TOKEN = "u_peer:g_meld:secret_abc";
const PEER_MIND_ID = "b".repeat(64);
const KEY = "a-key's-token";
const HOME_LAB = "the-home-lab's-token";
const PROVIDER_KEY = "a-provider-key's-token";
const MIND_ID = "a".repeat(64);
const COOKIE = "__Host-iterate-session=a-live-session";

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

  // 2. Mind member with a petshop-scoped identity token passes member: true + via to forPerson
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

test("meld OAuth tokens verify through auth.mindOfToken and open a mind person session", async () => {
  const stack = stackOf();
  const peerMind = stack.dial({ authorization: `Bearer ${MELD_TOKEN}` }).api.authenticate().mind;
  expect(await peerMind.whoami()).toEqual({ path: "/" });
  expect(stack.apis.at(-1)).toEqual({
    person: {
      userId: PEER_MIND_ID,
      email: "",
      name: "iterate.peer.example",
      method: "mind",
      mind: { id: PEER_MIND_ID, hostname: "iterate.peer.example", userId: PEER_MIND_ID },
    },
    member: false,
    via: null,
  });

  const bad = stack.dial({ authorization: "Bearer u_peer:g_meld:wrong" }).api;
  await expect(Promise.resolve(bad.authenticate())).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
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

test("the names that capnweb and frameworks probe, and the boundary's own question, are never asked of the mind", async () => {
  const stack = stackOf();
  const mind = stack.dial().api.authenticate(MEMBER).mind;
  // the cast: names that a client's type of the mind does not hold
  const probing = mind as unknown as Record<string, () => Promise<unknown>>;
  for (const name of ["sessionLives", "toJSON"])
    await expect(Promise.resolve(probing[name]!()), name).rejects.toThrow("is not a function");
  // a member's other names reach the mind as before
  expect(await mind.whoami()).toEqual({ path: "/" });
});

test("a key's token gets its lender as the mind's caller, and no member's principal", async () => {
  const stack = stackOf();
  const { api } = stack.dial();
  await api.authenticate(KEY).mind.whoami();
  expect(stack).toMatchObject({
    apis: [{ lender: { actor: "service_printer", key: "key:1", provide: "printer" } }],
  });
});

test("the token of the right to hand in a mind gets no mind, and a member's credential hands in none", async () => {
  const stack = stackOf();
  const homeLab = stack.dial().api.authenticate(HOME_LAB);
  await expect(Promise.resolve(homeLab.mind.whoami())).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  // where the session ends in the boundary's own invocation, no link can be held
  await expect(Promise.resolve(whole(homeLab).provideExternalMind(NO_MIND)))
    .rejects //
    .toMatchObject({ code: "INVALID_INPUT" });
  expect(stack).toMatchObject({ apis: [] });

  const member = stack.dial().api.authenticate(MEMBER);
  await expect(Promise.resolve(whole(member).provideExternalMind(NO_MIND)))
    .rejects //
    .toMatchObject({ code: "FORBIDDEN" });
});

// ── A COMPUTER PROVIDES THE EGRESS GATEWAY ITS WAY OUT (`provideEgressGateway`) ──

test("a key that a member allowed for egressGateway gets provideEgressGateway and no mind: the mind is never asked, a read of mind is refused, and it hands in no mind", async () => {
  const stack = stackOf({ gateway: true });
  const session = stack.dial().api.authenticate(PROVIDER_KEY);
  await expect(Promise.resolve(session.mind.whoami())).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(Promise.resolve(whole(session).provideExternalMind(NO_MIND)))
    .rejects //
    .toMatchObject({ code: "FORBIDDEN" });
  expect(await whole(session).provideEgressGateway()).toMatchObject({ link: "link-1" });
  expect(stack).toMatchObject({ apis: [], legs: [], lends: [] });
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

test("every other name of the mind goes to it as the client sent it: a path, its arguments and a stream", async () => {
  const stack = stackOf();
  const mind = stack.dial().api.authenticate(MEMBER).mind;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("abc"));
      controller.close();
    },
  });
  // the cast: the fake mind's own names, which a client's type of the mind does not hold
  const fake = mind as unknown as RpcStub<ReturnType<typeof mindOf>>;
  expect(await fake.files.write("/a.txt", stream)).toBe("wrote /a.txt: abc");
});

test("a lent stub goes to the mind with a holder beside it, and its upgrade is made here: the leg into the mind is a fetch", async () => {
  const stack = stackOf();
  const mind = stack.dial().api.authenticate(MEMBER).mind;
  class Tunnel extends RpcTarget {
    fetch(request: Request) {
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].addEventListener("message", ({ data }) =>
        pair[1].send(`${new URL(request.url).pathname} echoes ${data}`),
      );
      return upgradeWebSocketResponse(pair[0]);
    }
  }
  await mind.provide("itx.tunnels.t", new Tunnel() as never, { description: "a tunnel" });
  expect(stack.lends).toMatchObject([
    { match: "itx.tunnels.t", options: { description: "a tunnel" } },
  ]);

  // as the mind's kernel asks for the lend's fetch (core-itx `LentFetchHolder`)
  const answer = await stack.lends[0]!.holder.fetch(
    "upgrade-1",
    [],
    new Request("https://t.example.com/socket", { headers: { upgrade: "websocket" } }),
    "the-context's-object",
  );
  // no socket crossed back: the answer is the kernel's marker of an upgrade
  expect(answer).toEqual({ webSocketUpgrade: true, headers: [] });
  expect(stack).toMatchObject({
    legs: [
      {
        upgrade: "websocket",
        "x-itx-fetch-upgrade": "upgrade-1",
        "x-itx-fetch-upgrade-context": "the-context's-object",
      },
    ],
  });
  // the two sockets are joined: what the mind's end of the leg sends reaches the lent stub
  const heard = new Promise((resolve) =>
    stack.legEnds[0]!.addEventListener("message", ({ data }) => resolve(data)),
  );
  stack.legEnds[0]!.send("hello");
  expect(await heard).toBe("/socket echoes hello");
});

test("a context reached by cd lends as the root does: with a holder", async () => {
  const stack = stackOf();
  const mind = stack.dial().api.authenticate(MEMBER).mind;
  using there = mind.cd("/agents");
  await there.provide("itx.tunnels.t", new (class extends RpcTarget {})() as never);
  expect(stack.lends).toMatchObject([{ match: "itx.tunnels.t", at: "/agents" }]);
  expect(stack.lends[0]!.holder).toBeDefined();
});

/** A connect function that is never called: each session here refuses the hand-in first. */
const NO_MIND = () => mindOf() as unknown as MindTarget;

/** How a session ends when its mind is gone, or is back. */
const RESTARTED = { code: 1012, reason: "the mind behind this session restarted: connect again" };

/** The whole session, which a client's type of it does not name (iterate/api). */
const whole = (session: unknown) => session as RpcStub<ControlPlaneSession>;

type Lend = {
  match: unknown;
  target?: unknown;
  options: unknown;
  at?: string;
  holder: { fetch(id: string, steps: [], request: Request, context: string): Promise<unknown> };
};

/** A mind's own API, as the mind Worker answers it to `api(who)`: it says what it was lent. */
function mindOf(
  lends: Lend[] = [],
  released = () => {},
  at?: string,
  /** Whether the mind's part of the session lives, as the boundary asks every ten seconds. */
  lives: () => boolean = () => true,
) {
  class Files extends RpcTarget {
    async write(path: string, stream: ReadableStream) {
      return `wrote ${path}: ${await new Response(stream).text()}`;
    }
  }
  class Mind extends RpcTarget {
    whoami() {
      return { path: "/" };
    }
    get files() {
      return new Files();
    }
    provide(match: unknown, target: unknown, options: unknown, holder: Lend["holder"]) {
      // A row arrives as it is. The holder is the boundary's own object here: over Workers RPC
      // the mind gets a stub of it, and keeps a `dup()`.
      const row = typeof target === "string" ? { target } : {};
      lends.push({ match, ...row, options, at, holder });
    }
    cd(path: string) {
      return mindOf(lends, () => {}, path);
    }
    sessionLives() {
      if (!lives()) throw new Error("The execution context is no longer running.");
      return true;
    }
    // a name that capnweb and frameworks probe: no client's call of it reaches the mind
    onRpcBroken() {
      return "the mind's own";
    }
    [Symbol.dispose]() {
      released();
    }
  }
  return new Mind();
}

/** A stack whose auth Worker and mind say what they were asked. `asked`: each token with its
 *  audience. `cookies`: each cookie header. `apis`: who each `api(who)` was for. `legs`: the
 *  headers of each leg that was dialled into the mind, and `legEnds` the mind's end of each. */
function stackOf(
  options: {
    member?: boolean;
    tokenEndsIn?: number;
    cookieEndsIn?: number;
    mindIsAway?: boolean;
    /** The mind runs elsewhere and is not connected: its refusal names the hand-in number, and
     *  `linked` answers as this does (./provided-mind.ts). */
    notLinked?: { linkOrder?: number; linked?: (after: number) => Promise<void> };
    /** The stack's deploy names an egress gateway. */
    gateway?: boolean;
  } = {},
) {
  const asked: string[][] = [];
  const cookies: (string | null)[] = [];
  const apis: ApiCaller[] = [];
  const lends: Lend[] = [];
  const legs: Record<string, string>[] = [];
  const legEnds: WebSocket[] = [];
  const leases: Parameters<EgressGatewayProviders["lease"]>[0][] = [];
  const state = {
    /** Each call of the egress gateway's `lease`, as it arrived. */
    leases,
    /** The gateway's answer in place of its own, for a test's fault. */
    gateway: undefined as EgressGatewayProviders["lease"] | undefined,
    /** Tokens of keys that a member removed: the auth Worker no longer knows them. */
    removedKeys: new Set<string>(),
    asked,
    cookies,
    apis,
    lends,
    legs,
    legEnds,
    released: 0,
    mindIsAway: options.mindIsAway ?? false,
    /** The mind's own invocation for a session is gone: every call on its stub fails. */
    mindsInvocationIsGone: false,
  };
  // a token's end is fixed when the stack is made, as a token's is when it is signed
  const tokenEndsAt = (Date.now() + (options.tokenEndsIn ?? 3_600_000)) / 1000;
  const expiresAt = () => tokenEndsAt;
  /** The gateway's own answer: a new link and its ticket, or the caller's link extended. */
  const egressGatewayProviders: Pick<EgressGatewayProviders, "lease"> = {
    lease: async (provider) => {
      leases.push(provider);
      if (state.gateway) return state.gateway(provider);
      return provider.link ? { link: provider.link } : { link: "link-1", ticket: "ticket-1" };
    },
  };
  const auth: Pick<AuthService, "whoIs" | "browserSession" | "fetch" | "mindOfToken"> = {
    whoIs: async (token, resource) => {
      asked.push([token, resource]);
      if (token === HOST_CUSTOMER) {
        if (resource !== PETSHOP_ORIGIN) return null;
        return {
          principal: { actor: "user_bob", email: "bob@customers.example" },
          grant: "grant_customer",
          expiresAt: expiresAt(),
          member: false,
          method: "email",
        };
      }
      if (token === HOST_MEMBER) {
        if (resource !== PETSHOP_ORIGIN) return null;
        return {
          principal: { actor: "user_ada", email: "ada@example.com" },
          grant: "grant_shop_admin",
          expiresAt: expiresAt(),
          member: true,
          method: "passkey",
        };
      }
      if (token === "external-member-token") {
        if (resource !== "https://cool-app.outside.test") return null;
        return {
          principal: { actor: "user_ada", email: "ada@example.com" },
          grant: "grant_external",
          expiresAt: expiresAt(),
          member: true,
          method: "passkey",
        };
      }
      if (token === HOST_GUEST) {
        if (resource !== PETSHOP_ORIGIN) return null;
        return {
          principal: { actor: "user_guest" },
          grant: "grant_guest",
          expiresAt: expiresAt(),
          member: false,
          method: "guest",
          name: "Guest Alice",
        };
      }
      const audience = {
        [MEMBER]: "/api",
        [KEY]: "/api",
        [PROVIDER_KEY]: "/api",
        [HOME_LAB]: "/api/provide-connect",
      }[token];
      if (resource !== `${CONTROL_PLANE}${audience}`) return null;
      if (state.removedKeys.has(token) || Date.now() >= tokenEndsAt * 1000) return null;
      if (token === PROVIDER_KEY)
        return {
          principal: { actor: "service_provider" },
          grant: "key:provider",
          expiresAt: expiresAt(),
          member: false,
          provide: "egressGateway",
        };
      if (token === KEY)
        return {
          principal: { actor: "service_printer" },
          grant: "key:1",
          expiresAt: expiresAt(),
          member: false,
          provide: "printer",
        };
      return {
        principal: { actor: "user_ada", email: "ada@example.com" },
        grant: "grant_1",
        expiresAt: expiresAt(),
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
        expiresAt: (Date.now() + (options.cookieEndsIn ?? 30 * 24 * 3_600_000)) / 1000,
      };
    },
    fetch: async () => Response.json({ keys: ["the stack's published key"] }),
    mindOfToken: async (token: string) =>
      token === MELD_TOKEN
        ? {
            principal: { actor: PEER_MIND_ID, kind: "mind" as const, hostname: "iterate.peer.example" },
            expiresAt: expiresAt(),
          }
        : null,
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
    api: async (who: ApiCaller) => {
      apis.push(who);
      if (state.mindIsAway)
        throw Object.assign(new Error("not connected right now"), {
          code: "UNAVAILABLE",
          ...(options.notLinked && {
            data: { kind: "disconnected", linkOrder: options.notLinked.linkOrder },
          }),
        });
      return mindOf(
        lends,
        () => (state.released += 1),
        undefined,
        () => !state.mindsInvocationIsGone,
      );
    },
    fetch: async (request: Request) => {
      legs.push(Object.fromEntries(request.headers));
      const pair = new WebSocketPair();
      pair[1].accept();
      // capnweb's own half of its pair, which in workerd is the runtime's `WebSocket`
      legEnds.push(pair[1] as unknown as WebSocket);
      return upgradeWebSocketResponse(pair[0]);
    },
    ...(options.notLinked?.linked && { linked: options.notLinked.linked }),
  };
  return Object.assign(state, {
    /** `authOverrides`: the auth Worker's answers that this one socket gets in place of the stack's. */
    dial(
      headers: Record<string, string> = {},
      authOverrides: Partial<typeof auth> = {},
      /** `handInSocket`: the session ends where a mind hands itself in, which reaches no mind. */
      { handInSocket = false } = {},
    ) {
      const answer = controlPlaneApiResponse(
        new Request(`${CONTROL_PLANE}/api`, { headers: { upgrade: "websocket", ...headers } }),
        {
          auth: { ...auth, ...authOverrides },
          config: {
            mindId: MIND_ID,
            controlPlaneHostname: "iterate.example.com",
            topology: "full-cloudflare",
          },
          ...(handInSocket ? { handIn: () => async () => {} } : { mind }),
          ...(options.gateway && { egressGatewayProviders }),
        },
      );
      // capnweb's answer to an upgrade holds the client's half of its own pair
      const socket = (answer as unknown as { webSocket: WebSocket }).webSocket;
      socket.accept();
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.addEventListener("close", ({ code, reason }) => resolve({ code, reason })),
      );
      return { api: newWebSocketRpcSession<ControlPlaneApi>(socket), socket, closed };
    },
  });
}
