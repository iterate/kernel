// WHO IS ASKING, ON A REQUEST THAT LOADED CODE GETS. Every header that says who asks, or where the
// control plane is, comes from the kernel's own state for the call and from its host: a config
// worker, an app, a facet and a lent stub each get what the call's `Caller` carries, whatever
// the Request said and whichever way `fetch` was called.
import { env } from "cloudflare:workers";
import { ITERATE_CAUSE_HEADER, ITX_OWN_HEADER, LOOP_LIMIT_HEADER } from "iterate/lib";
import type { ItxExpression } from "iterate/expression";
import { stampedCallerOf } from "iterate/principal";
import { auth } from "iterate/sdk";
import { newWebSocketRpcSession } from "capnweb";
import { expect, test, vi } from "vitest";
import { DurableObjectNameCodec } from "./context/paths.ts";
import {
  fetchStepsForLoadedCode,
  parseFetchExpression,
  RpcStubDirectory,
  visitorToken,
} from "./context/rpc-stubs.ts";
import { statelessResolverFor } from "./context/stateless-context.ts";
import { defineItxHost } from "./host.ts";
import { causeOfOwnRequest, newChain, parseCause } from "./cause.ts";
import { signClaims } from "./caller.ts";
import {
  IterateContextRpcTarget,
  memberCallerOf,
  statelessExpressionFetch,
  type IterateContextNamespace,
} from "./iterate-context.ts";
import { serveHostRequest } from "./serve-host.ts";
import { SessionTeardown } from "./session.ts";

const CONTROL_PLANE_HOSTNAME = "x-iterate-control-plane-hostname";
const SERVE_TOKEN = "x-iterate-serve-token";
const VISITOR_TOKEN = "x-iterate-visitor";
const SIGNING_SECRET = "the signing secret of this file's host";
const OWNER = {
  userId: "user_owner",
  email: "owner@example.com",
  name: "owner",
  method: "passkey" as const,
};
const VISITOR = {
  userId: "user_visitor",
  email: "visitor@example.net",
  name: "visitor",
  method: "email" as const,
};
/** Every header that names a caller or the control plane, as hostile code would write them. */
const FORGED = {
  "x-itx-principal": JSON.stringify({ actor: OWNER.userId, email: OWNER.email }),
  "x-itx-mind": JSON.stringify({
    actor: "cd".repeat(32),
    kind: "mind",
    hostname: "iterate.evil.example",
  }),
  "x-itx-grant": "grant_owner",
  "x-itx-person": JSON.stringify(OWNER),
  "x-itx-expires": "2000000000",
  "x-itx-caller-path": "/",
  "x-itx-app": "1",
  "x-itx-own": "1",
  [ITERATE_CAUSE_HEADER]: JSON.stringify({ chain: "a forged one", depth: 15 }),
  [CONTROL_PLANE_HOSTNAME]: "iterate.evil.example",
};
/** What a request carries when nobody is named: the host's word alone. */
const NOBODY = {
  "x-itx-principal": null,
  "x-itx-mind": null,
  "x-itx-grant": null,
  "x-itx-person": null,
  "x-itx-expires": null,
  "x-itx-caller-path": null,
  "x-itx-app": null,
  "x-itx-own": null,
  [ITERATE_CAUSE_HEADER]: null,
  [CONTROL_PLANE_HOSTNAME]: "iterate.example.com",
};

test("a visitor's request that matches a fetch route reaches the routed app with the visitor's own person", async () => {
  const answer = await serveHostRequest({
    ctx,
    // as the boundary stamps a signed-in person who is no member
    request: new Request("https://routed.example.org/post", {
      headers: { "x-itx-person": JSON.stringify(VISITOR), "x-itx-expires": "2000000000" },
    }),
    caller: { principal: null, person: VISITOR },
  });
  expect(await stampsOf(answer)).toEqual({ ...NOBODY, "x-itx-person": JSON.stringify(VISITOR) });
});

test("a member's request to the config worker carries the member, the grant and the person that the call's caller holds", async () => {
  const member = { actor: OWNER.userId, email: OWNER.email };
  const answer = await serveHostRequest({
    ctx,
    // a forged stamp on the request itself is not what the app is told
    request: new Request("https://guestbook.example.org/post", {
      headers: { ...FORGED, "x-itx-person": JSON.stringify(VISITOR) },
    }),
    caller: { principal: member, grant: "grant_1", person: OWNER },
  });
  expect(await stampsOf(answer)).toEqual({
    ...NOBODY,
    "x-itx-principal": JSON.stringify(member),
    "x-itx-grant": "grant_1",
    "x-itx-person": JSON.stringify(OWNER),
  });
});

// THE MIND'S OWN REQUEST RESUMES ITS CHAIN: the mind Worker hands `causeOfOwnRequest` to
// `serveHostRequest` as the caller's cause (core/mind-worker/src/http.ts), and what the app's
// handler then does is refused past the limit (./cause.ts).
test("an own request whose mark is at the loop limit answers 508 with the limit's marker when its handler acts (one stored record is the deployed proof's); with no stamp it acts as before", async () => {
  const acting = (headers: Record<string, string>) => {
    const request = new Request("https://guestbook.example.org/act", { headers });
    return serveHostRequest({
      ctx,
      request,
      caller: {
        principal: null,
        cause: causeOfOwnRequest(request.headers, new URL(request.url).hostname),
      },
    }) as Promise<Response>;
  };
  const mark = (depth: number) =>
    JSON.stringify({ chain: "a chain", depth, at: Date.now(), to: "guestbook.example.org" });
  const own = await acting({ [ITX_OWN_HEADER]: "1", [ITERATE_CAUSE_HEADER]: mark(16) });
  const notOwn = await acting({ [ITERATE_CAUSE_HEADER]: mark(16) });
  // below the limit the handler's request leaves, and egress names the host it sends to
  egressed.length = 0;
  await (await acting({ [ITX_OWN_HEADER]: "1", [ITERATE_CAUSE_HEADER]: mark(3) })).text();
  expect(egressed.map((sent) => JSON.parse(sent!))).toMatchObject([
    { chain: "a chain", to: "out.example" },
  ]);
  expect({
    own: [own.status, own.headers.get(LOOP_LIMIT_HEADER)],
    notOwn: [notOwn.status, await notOwn.text()],
  }).toEqual({ own: [508, "recorded"], notOwn: [200, "out"] });
});

// A REDIRECT THAT LOADED CODE'S OWN `fetch` FOLLOWS: the request in a Worker has redirect mode
// "manual", so the kernel hands the 302 back, and the loaded isolate's runtime follows it with a
// second call of its global outbound (`ItxEntrypoint.fetch`) and the same SDK mark. Each leg is a
// fetch that the code made itself: egress names its host, so the second leg resumes at the own
// host, at the true depth plus one, and the context's rule for `itx.fetch` decides it.
test("a redirect that loaded code's own fetch follows is a second fetch of the context: its mark names the own host and resumes there one step deeper", async () => {
  const sdkMark = JSON.stringify({ chain: "a chain", depth: 5, at: Date.now() });
  egressed.length = 0;
  for (const url of ["https://outside.example/", "https://own.example.org/"])
    await (await fetchAsLoadedCode("/", url, sdkMark)).text();
  const [first, second] = egressed.map((sent) => JSON.parse(sent!));
  const own = new Headers({ [ITX_OWN_HEADER]: "1", [ITERATE_CAUSE_HEADER]: egressed[1]! });
  expect({
    to: [first.to, second.to],
    resumed: causeOfOwnRequest(own, "own.example.org")?.depth,
  }).toEqual({ to: ["outside.example", "own.example.org"], resumed: 6 });
});

test("a rule for itx.fetch that refuses the own host stops that second leg before egress", async () => {
  egressed.length = 0;
  const sdkMark = JSON.stringify({ chain: "a chain", depth: 5, at: Date.now() });
  const legs = await Promise.all(
    ["https://outside.example/", "https://own.example.org/"].map(async (url) => {
      const answer = await fetchAsLoadedCode("/narrow", url, sdkMark);
      return [answer.status, await answer.text()];
    }),
  );
  expect({ legs, egressed }).toEqual({
    legs: [
      [200, "out"],
      [403, "narrow: not an allowed host"],
    ],
    egressed: [expect.stringContaining('"to":"outside.example"')],
  });
});

// A VISITOR'S MARK: with no cause of the kernel's own, the mark that a request from outside carries
// reaches neither the app that serves it nor the egress of a route that sends it on.
test("a visitor's mark reaches neither the app nor the egress of a route that sends the request on", async () => {
  const mark = JSON.stringify({ chain: "a stranger's", depth: 15, at: Date.now() });
  egressed.length = 0;
  const served = (url: string) =>
    serveHostRequest({
      ctx,
      request: new Request(url, { headers: { [ITERATE_CAUSE_HEADER]: mark } }),
      caller: { principal: null },
    }) as Promise<Response>;
  const app = (await stampsOf(await served("https://guestbook.example.org/post"))) as Record<
    string,
    string | null
  >;
  await (await served("https://proxy.example.org/post")).text();
  expect({ app: app[ITERATE_CAUSE_HEADER], egressed }).toEqual({ app: null, egressed: [null] });
});

// THE ACCEPTANCE OF A MIND IN `x-itx-mind` (no reader takes it for a member): a request that
// the boundary stamped with another mind, read as the mind Worker reads it (core/mind-worker
// http.ts), reaches the config worker's fetch naming the mind, with no member, grant or person;
// and the member guard there answers it the refusal that nobody gets.
test("a request stamped with another mind reaches the config worker's fetch as that mind, and the member guard refuses it", async () => {
  const mind = { actor: "ab".repeat(32), kind: "mind", hostname: "iterate.peer.example" };
  const request = new Request("https://guestbook.example.org/itx", {
    headers: {
      "x-itx-mind": JSON.stringify(mind),
      "x-itx-expires": "2000000000",
      upgrade: "websocket",
    },
  });
  const answer = await serveHostRequest({ ctx, request, caller: stampedCallerOf(request) });
  const reached = lastRequest!;
  const refusal = auth.require(reached);
  expect({ stamps: await stampsOf(answer), refused: refusal?.status }).toEqual({
    stamps: { ...NOBODY, "x-itx-mind": JSON.stringify(mind) },
    refused: 401,
  });
});

// With the host's sessions on, an app that ASKS the kernel for a person's view still gets
// nothing for a mind: the kernel reads who asks from the request it
// holds, and a mind is neither a member nor a person.
test("/.iterate/itx is never the mind's code's: nobody gets 401, a plain GET 426, a route's host and a host with no sessions 404", async () => {
  lastRequest = undefined;
  const origin = "https://guestbook.example.org";
  const ask = async (
    url: string,
    headers: Record<string, string>,
    caller: Parameters<typeof serveHostRequest>[0]["caller"],
    itxSessions?: true,
  ) =>
    (await serveHostRequest({ ctx, request: new Request(url, { headers }), caller, itxSessions }))
      .status;
  const upgrade = { upgrade: "websocket", origin, "x-itx-expires": "2000000000" };
  const here = "https://guestbook.example.org/.iterate/itx";
  expect({
    nobody: await ask(here, upgrade, { principal: null }, true),
    person: await ask(here, upgrade, { principal: null, person: VISITOR }, true),
    mind: await ask(here, upgrade, { principal: null, mind: MIND_OF_FILE() }, true),
    get: await ask(here, { "x-itx-expires": "2000000000" }, { principal: MEMBER }, true),
    noSessions: await ask(here, upgrade, { principal: MEMBER }),
    routed: await ask(
      "https://routed.example.org/.iterate/itx",
      { ...upgrade, origin: "https://routed.example.org" },
      { principal: MEMBER },
      true,
    ),
    lastRequest,
  }).toEqual({
    nobody: 401,
    person: 401,
    mind: 401,
    get: 426,
    noSessions: 404,
    routed: 404,
    lastRequest: undefined,
  });
});

// `/itx` stays the app's for everyone else: a person who is no member gets what the app answers
// there (a person's view, iterate/sdk `auth.personItx`), and so does a member's plain GET, a
// member on a host that serves no sessions, and a member on a route's host.
test("the handoff token is on the Request that the ingress hands over, and on nothing that the app sends on: not out of the stack, and not to another loaded worker", async () => {
  egressedTokens.length = 0;
  const answer = await serveHostRequest({
    ctx,
    request: new Request("https://mcp.example.org/sends-on", {
      headers: { [SERVE_TOKEN]: "a caller's own" },
    }),
    caller: { principal: MEMBER },
  });
  const { got, nextGot } = (await answer.json()) as { got: string; nextGot: string };
  expect({ got, nextGot, egressedTokens }).toEqual({
    got: expect.stringMatching(/^[0-9a-f-]{36}$/),
    nextGot: "",
    egressedTokens: [null],
  });
});

test("a fetch route's target gets no handoff token, whatever the request carried", async () => {
  const answer = await serveHostRequest({
    ctx,
    request: new Request("https://routed.example.org/token", {
      headers: { [SERVE_TOKEN]: "a caller's own" },
    }),
    caller: { principal: MEMBER },
  });
  expect(await answer.text()).toBe("");
});

test("a fetch route for members refuses another mind with the answer that nobody gets", async () => {
  const answerTo = async (headers: Record<string, string>) => {
    const request = new Request("https://members.example.org/post", { headers });
    const answer = await serveHostRequest({ ctx, request, caller: stampedCallerOf(request) });
    return {
      status: answer.status,
      challenge: answer.headers.get("WWW-Authenticate"),
      body: await answer.text(),
    };
  };
  const byMind = await answerTo(mindStamped());
  expect(byMind).toEqual(await answerTo({}));
  expect(byMind).toMatchObject({ status: 401 });
});

// THE CONFIG HANDS A VISITOR'S REQUEST ON TO AN APP (`workers.get(spec).fetchAsVisitor(request)`).
// A call that the config makes names no visitor, so the kernel reads the visitor from its own
// signed word on the Request that it handed to the config, and tells the app as it told the config.
test("a guest's request that the config hands on is a guest's in the app: a guard takes them only where it says { guests: true }", async () => {
  const guest = GUEST_OF_FILE();
  await (await handedOn({}, { principal: null, person: guest })).text();
  const inApp = lastRequest!;
  expect({
    url: inApp.url,
    person: auth.person(inApp),
    personWithGuests: auth.person(inApp, { guests: true }),
    requirePerson: auth.requirePerson(inApp)?.status,
    requirePersonWithGuests: auth.requirePerson(inApp, { guests: true }),
    require: auth.require(inApp)?.status,
    principal: auth.principal(inApp),
  }).toEqual({
    url: "https://app.example.org/seen",
    person: null,
    personWithGuests: guest,
    requirePerson: expect.any(Number),
    requirePersonWithGuests: null,
    require: 401,
    principal: null,
  });
});

test("another mind's request that the config hands on is a mind's in the app, never a member's", async () => {
  await (await handedOn({}, { principal: null, mind: MIND_OF_FILE() })).text();
  expect(stampedCallerOf(lastRequest!)).toEqual({
    principal: null,
    mind: MIND_OF_FILE(),
    grant: undefined,
    person: undefined,
  });
});

test("neither a member's reach nor a person's view goes to a fetch of a fetch route's target, of loaded code or of a member's own call", async () => {
  membersGiven.length = 0;
  personsGiven.length = 0;
  const member = { principal: MEMBER_OF_FILE(), grant: "grant_1", person: OWNER };
  await (
    await serveHostRequest({ ctx, request: new Request("https://routed.example.org/post"), caller: member })
  ).text();
  await loadedCode().invoke(["itx", "workers", ["get", SPEC], ["fetch", forgedRequest()]]);
  const asMember = statelessResolverFor({
    namespace,
    address: DurableObjectNameCodec.address("/"),
    caller: member,
    ctx,
  });
  await asMember.invoke(["itx", "workers", ["get", SPEC], ["fetch", forgedRequest()]]);
  expect(membersGiven).toEqual([null, null, null]);
  expect(personsGiven.slice(-3)).toEqual([null, null, null]);
});

test("an app-page member handle ends at 5 min with appPage; only serveHostRequest({ memberRequest: true }) gets 11 min without appPage", async () => {
  membersGiven.length = 0;
  const caller = { principal: MEMBER_OF_FILE(), grant: "grant_1", memberRequest: true as const };
  const t0 = Date.now();
  await (
    await serveHostRequest({ ctx, request: new Request("https://guestbook.example.org/post"), caller })
  ).text();
  const t1 = Date.now();
  await (
    await serveHostRequest({
      ctx,
      request: new Request("https://iterate.example.com/mcp"),
      caller: { principal: MEMBER_OF_FILE(), grant: "grant_1" },
      memberRequest: true,
    })
  ).text();
  const t2 = Date.now();
  const [appProps, cpProps] = membersGiven as { member: { appPage?: string; endsAt: number } }[];
  expect(appProps!.member.appPage).toBe("guestbook.example.org");
  expect(appProps!.member.endsAt).toBeGreaterThanOrEqual(t0 + 5 * 60_000);
  expect(appProps!.member.endsAt).toBeLessThanOrEqual(t1 + 5 * 60_000);
  expect(cpProps!.member.appPage).toBeUndefined();
  expect(cpProps!.member.endsAt).toBeGreaterThanOrEqual(t1 + 11 * 60_000);
  expect(cpProps!.member.endsAt).toBeLessThanOrEqual(t2 + 11 * 60_000);
});

test("the signed visitor is on the Request that the ingress hands over, and on nothing that the app sends on: not out of the stack, and not to another loaded worker", async () => {
  egressedVisitors.length = 0;
  const answer = await serveHostRequest({
    ctx,
    request: new Request("https://mcp.example.org/sends-on", {
      headers: { [VISITOR_TOKEN]: "a caller's own" },
    }),
    caller: { principal: MEMBER_OF_FILE() },
  });
  expect({ ...((await answer.json()) as object), egressedVisitors }).toMatchObject({
    gotVisitor: expect.stringMatching(/^[\w-]+\.[\w-]+$/),
    nextGotVisitor: null,
    egressedVisitors: [null],
  });
});

test("a fetch route's target gets no signed visitor, whatever the request carried", async () => {
  const answer = await serveHostRequest({
    ctx,
    request: new Request("https://routed.example.org/visitor", {
      headers: { [VISITOR_TOKEN]: "a caller's own" },
    }),
    caller: { principal: MEMBER_OF_FILE() },
  });
  expect(await answer.text()).toBe("");
});

function lentStub() {
  const served: Request[] = [];
  const invoked: ItxExpression[] = [];
  const stubs = new RpcStubDirectory({
    ctx: { acceptWebSocket: () => {}, getWebSockets: () => [] },
    onPresence: () => {},
    unsetWhatNamesRpcStub: () => {},
    rpcStubFetch: {
      serve: async (_stub: unknown, _steps: ItxExpression, request: Request) => {
        served.push(request);
        return answerOf(request);
      },
    } as never,
    appendEvents: () => {},
  });
  stubs.lendRpcStub({
    rpcStubKey: "itx.bridge",
    stub: {
      fetch: async () => new Response("a lender's fetch is reached through the transport"),
      invoke: async (steps) => void invoked.push(steps),
    },
  });
  return { stubs, served, invoked };
}

// The one host of this file: it loads a worker that answers the stamps on its Request, and says
// where the control plane is.
defineItxHost({
  firstPartyFacets: {},
  loadedCodeRequestHeaders: () => ({ [CONTROL_PLANE_HOSTNAME]: "iterate.example.com" }),
  signingSecret: async () => SIGNING_SECRET,
  egress: async (request: Request) => {
    egressed.push(request.headers.get(ITERATE_CAUSE_HEADER));
    egressedTokens.push(request.headers.get(SERVE_TOKEN));
    egressedVisitors.push(request.headers.get(VISITOR_TOKEN));
    return new Response("out");
  },
  loader: {
    prepareConfinedWorker: async () => ({
      loaderId: "loader-1",
      load: () =>
        ({
          getEntrypoint: (
            _: unknown,
            { props }: { props: { member?: { minted: object }; person?: { minted: object } } },
          ) => ({
            fetch: async (request: Request) => {
              membersGiven.push(props.member?.minted ?? null);
              personsGiven.push(props.person?.minted ?? null);
              return answerOf(request);
            },
          }),
        }) as never,
      retire: () => {},
    }),
  },
});

/** The root names the loaded worker `itx.guestbook`. `/narrow` sends its `itx.fetch` to that
 *  worker's narrow fetch (`answerOf`), which lets only an outside host through. */
function rulesAt(path: string) {
  const guestbook = {
    match: ["itx", "guestbook"],
    target: ["itx", "builtins", "workers", ["get", SPEC]],
  };
  if (path === "/") return [guestbook];
  if (path === "/narrow")
    return [guestbook, { match: ["itx", "fetch"], target: ["itx", "guestbook", "fetch"] }];
  return [];
}

/** Loaded code's raw `fetch` at `path`, as `ItxEntrypoint.fetch` (iterate-context.ts) takes it:
 *  the caller's cause is the SDK's mark on the Request, and the expression is `itx.fetch`. */
function fetchAsLoadedCode(path: string, url: string, mark: string) {
  const caller = { principal: null, app: true as const, cause: parseCause(mark) };
  return statelessExpressionFetch(
    statelessResolverFor({ namespace, address: DurableObjectNameCodec.address(path), caller, ctx }),
    () => parseFetchExpression("itx.fetch"),
    new Request(url, { headers: { [ITERATE_CAUSE_HEADER]: mark } }),
    "itx.fetch",
  ) as Promise<Response>;
}

/** The mark on each Request that the host's egress got here. */
const egressed: (string | null)[] = [];

const SPEC = { source: { "worker.js": "export default {}" }, mainModule: "worker.js" };

/** A mind of two contexts, `/` and `/guestbook`, whose root names the loaded worker
 *  `itx.guestbook`: its config worker's fetch, and the target of the fetch route for
 *  `routed.example.org`. Its contexts answer their rule snapshots alone: nothing here needs a
 *  Durable Object, because a worker is loaded where the call is. */
const namespace = {
  getByName: (name: string) => ({
    rulesSnapshot: async () => ({
      version: "1",
      rules: rulesAt(DurableObjectNameCodec.parse(name).path),
      routing: {
        ingressTarget: ["itx", "guestbook"],
        fetchRoutes: {
          routed: {
            requestMatcher: { url: { hostname: "routed.example.org" } },
            target: ["itx", "guestbook"],
            authRequirement: null,
            priority: 0,
            configuredOffset: 1,
          },
          proxied: {
            requestMatcher: { url: { hostname: "proxy.example.org" } },
            target: ["itx", "fetch"],
            authRequirement: null,
            priority: 0,
            configuredOffset: 3,
          },
          membersOnly: {
            requestMatcher: { url: { hostname: "members.example.org" } },
            target: ["itx", "guestbook"],
            authRequirement: { visitors: "mind-members" },
            priority: 0,
            configuredOffset: 2,
          },
        },
      },
    }),
    recordLoopLimit: async () => {},
  }),
} as unknown as IterateContextNamespace;
Object.assign(env, { CONTEXTS: namespace });
const ctx = {
  waitUntil: () => {},
  exports: { ItxEntrypoint: ({ props }: { props: object }) => ({ minted: props }) },
} as unknown as ExecutionContext;

/** `env.ITX.get()` of loaded code at the root. */
function loadedCode() {
  return new IterateContextRpcTarget(
    namespace,
    DurableObjectNameCodec.address("/"),
    new SessionTeardown(),
    () => {},
    { principal: null, app: true },
    (address, caller) => statelessResolverFor({ namespace, address, caller, ctx }),
    true,
  );
}

function forgedRequest() {
  return new Request("https://guestbook.example.org/post", { headers: FORGED });
}

const MIND = { actor: "ab".repeat(32), kind: "mind", hostname: "iterate.peer.example" };

/** The headers of a request that the boundary stamped with another mind. */
function mindStamped(): Record<string, string> {
  return { "x-itx-mind": JSON.stringify(MIND), "x-itx-expires": "2000000000" };
}

/** The loaded worker's handler acts: its `fetch` out carries the mark of the cause it runs under
 *  (the SDK carrier's `carryOnFetch`), and the root's outbound entrypoint reads it as
 *  `ItxEntrypoint.fetch` does (iterate-context.ts), whose span naming needs the runtime. */
function actOutbound(request: Request) {
  const caller = {
    principal: null,
    app: true as const,
    cause: parseCause(request.headers.get(ITERATE_CAUSE_HEADER)) || newChain("loaded code"),
  };
  return statelessExpressionFetch(
    statelessResolverFor({ namespace, address: DurableObjectNameCodec.address("/"), caller, ctx }),
    () => parseFetchExpression("itx.fetch"),
    new Request("https://out.example/"),
    "itx.fetch",
  );
}

/** The narrow fetch sends an allowed request on through the root's own `itx.fetch`, under the
 *  cause it runs under. */
function narrowOut(request: Request) {
  const caller = {
    principal: null,
    app: true as const,
    cause: parseCause(request.headers.get(ITERATE_CAUSE_HEADER)),
  };
  return statelessExpressionFetch(
    statelessResolverFor({ namespace, address: DurableObjectNameCodec.address("/"), caller, ctx }),
    () => parseFetchExpression("itx.fetch"),
    new Request(request.url),
    "itx.fetch",
  );
}

/** What an app's own MCP server hands over: one `tools/call` of `run`. */
function runMessage() {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "run", arguments: { script: "async (itx) => itx.whoami()" } },
  });
}

const MEMBER = { actor: OWNER.userId, email: OWNER.email };

/** How many chunks the kernel took of `endlessMessage`. */
let endlessChunksPulled = 0;

/** A body of 64 KiB chunks that never ends. */
function endlessMessage() {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      endlessChunksPulled += 1;
      controller.enqueue(new Uint8Array(64 * 1024).fill(32));
    },
  });
}

/** `WebSocketPair` and the answer that holds one end, which Node has not got: each pair made from
 *  here on, its two ends joined in memory. */
function socketPairs() {
  const pairs: { client: EventTarget; server: EventTarget }[] = [];
  const end = (other: () => EventTarget) =>
    Object.assign(new EventTarget(), {
      readyState: 1,
      accept: () => {},
      send: (data: string) =>
        queueMicrotask(() => other().dispatchEvent(new MessageEvent("message", { data }))),
      close: () => {},
    });
  vi.stubGlobal(
    "WebSocketPair",
    class {
      0: EventTarget = end(() => this[1]);
      1: EventTarget = end(() => this[0]);
      constructor() {
        pairs.push({ client: this[0], server: this[1] });
      }
    },
  );
  const Answer = Response;
  vi.stubGlobal(
    "Response",
    new Proxy(Answer, {
      construct: (target, [body, init]: [BodyInit | null, ResponseInit]) =>
        init?.status === 101 ? ({ status: 101 } as Response) : new target(body, init),
    }),
  );
  return pairs;
}

/** A member's WebSocket upgrade of `path` on the config's host, with `headers` beside it. */
function askItx(path: string, headers: Record<string, string>) {
  return serveHostRequest({
    ctx,
    request: new Request(`https://guestbook.example.org${path}`, {
      headers: { upgrade: "websocket", "x-itx-expires": "2000000000", ...headers },
    }),
    caller: { principal: MEMBER, grant: "grant_owner", person: OWNER },
    itxSessions: true,
  });
}

/** A request to an app that asks for an MCP run, with the host's run handler recorded. */
async function askMcpRun(
  init: RequestInit,
  caller: Parameters<typeof serveHostRequest>[0]["caller"],
) {
  const ran: { message: unknown; headers: Record<string, string>; caller: unknown }[] = [];
  const answer = await serveHostRequest({
    ctx,
    request: new Request("https://mcp.example.org/asks-mcp-run", init),
    caller,
    itxSessions: true,
    mcpRun: async (message, as) => {
      ran.push({
        message: await message.json(),
        headers: Object.fromEntries(message.headers),
        caller: as,
      });
      return new Response("ran");
    },
  });
  return { status: answer.status, body: await answer.text(), answer, ran };
}

/** The last Request that a loaded worker's `fetch` got here. */
let lastRequest: Request | undefined;

/** What a loaded worker's `fetch` answers here: the stamps on the Request it got. */
function answerOf(request: Request) {
  lastRequest = request;
  // an app that asks the kernel for a session in its answer's place, with no guard of its own
  const { hostname, pathname } = new URL(request.url);
  // the narrow fetch of `/narrow`: an outside host goes on to the built-in fetch, an own one not
  if (hostname === "outside.example") return narrowOut(request);
  if (hostname === "own.example.org")
    return new Response("narrow: not an allowed host", { status: 403 });
  if (pathname === "/act") return actOutbound(request);
  // what iterate/sdk `auth` answers: what is asked, beside the token of this request
  const token = request.headers.get(SERVE_TOKEN) || "";
  if (pathname === "/token") return new Response(token);
  if (pathname === "/visitor") return new Response(request.headers.get(VISITOR_TOKEN) || "");
  if (pathname === "/hands-on") return handsOn(request);
  if (pathname === "/seen")
    return Response.json({
      stamps: stampsIn(request),
      visitor: request.headers.get(VISITOR_TOKEN),
      token: request.headers.get(SERVE_TOKEN),
    });
  if (request.headers.has("x-test-serve")) return passedOn(request, token);
  if (pathname === "/sends-on") return sendsOn(request);
  if (pathname === "/asks-itx")
    return new Response(null, { headers: { "x-iterate-serve": "itx", [SERVE_TOKEN]: token } });
  if (pathname === "/asks-mcp-run") {
    const asked = request.headers.get("x-test-message");
    // a stream with no length and no end; and the request's own body, sent back as it came
    const message =
      asked === "endless" ? endlessMessage() : asked === "long" ? request.body : asked;
    return new Response(message || runMessage(), {
      headers: { "x-iterate-serve": "mcp-run", [SERVE_TOKEN]: token },
    });
  }
  if (pathname === "/asks-person-itx")
    return new Response(null, {
      headers: {
        "x-iterate-serve": "person-itx",
        "x-iterate-serve-context": "/",
        [SERVE_TOKEN]: token,
      },
    });
  return Response.json(stampsIn(request));
}

const stampsIn = (request: Request) =>
  Object.fromEntries(Object.keys(FORGED).map((name) => [name, request.headers.get(name)]));

// function declarations, so that the tables of `test.for` above read them at the file's start
function MEMBER_OF_FILE() {
  return { actor: OWNER.userId, email: OWNER.email };
}
function MIND_OF_FILE() {
  return { actor: "ab".repeat(32), kind: "mind" as const, hostname: "iterate.peer.example" };
}
function GUEST_OF_FILE() {
  return { userId: "guest_1", email: "" as const, name: "a guest", method: "guest" as const };
}

/** The stamps on the last Request that the config at `/hands-on` got. */
let handedOnConfigGot: { stamps: Record<string, string | null> } | undefined;

/** A visitor's request to the config at `/hands-on`, which hands it on to an app. */
function handedOn(
  headers: Record<string, string>,
  caller: Parameters<typeof serveHostRequest>[0]["caller"],
) {
  return serveHostRequest({
    ctx,
    request: new Request("https://guestbook.example.org/hands-on", { headers }),
    caller,
  }) as Promise<Response>;
}

/** THE CONFIG HANDS ITS REQUEST ON TO AN APP with `fetchAsVisitor`, headers and all, as the
 *  mind's published config (`Caller.config`), and answers the app's answer, or the code of the
 *  refusal. `x-test-as: loaded`: as a worker that is no config. `x-test-token`: the signed visitor
 *  that the handed Request holds, in place of the one that the platform gave. */
async function handsOn(request: Request) {
  handedOnConfigGot = { stamps: stampsIn(request) };
  const resolver = statelessResolverFor({
    namespace,
    address: DurableObjectNameCodec.address("/"),
    caller: {
      principal: null,
      app: true,
      ...(request.headers.get("x-test-as") !== "loaded" && { config: true as const }),
    },
    ctx,
  });
  const headers = new Headers(request.headers);
  const asked = request.headers.get("x-test-token");
  const owner: Parameters<typeof visitorToken>[0] = { principal: MEMBER_OF_FILE(), person: OWNER };
  if (asked === "none") headers.delete(VISITOR_TOKEN);
  if (asked === "forged")
    headers.set(
      VISITOR_TOKEN,
      `${btoa(JSON.stringify({ purpose: "visitor", stamps: { "x-itx-person": JSON.stringify(OWNER) }, expiresAt: Date.now() + 60_000 }))}.forged`,
    );
  if (asked === "other-key")
    headers.set(VISITOR_TOKEN, await visitorToken(owner, "another key", Date.now()));
  if (asked === "other-purpose")
    headers.set(
      VISITOR_TOKEN,
      await signClaims(
        { purpose: "on-behalf-of", visitor: owner, expiresAt: Date.now() + 60_000 },
        SIGNING_SECRET,
      ),
    );
  if (asked === "ended")
    headers.set(VISITOR_TOKEN, await visitorToken(owner, SIGNING_SECRET, Date.now() - 61_000));
  const handed = new Request("https://app.example.org/seen", { headers });
  try {
    return (await resolver.invoke([
      "itx",
      "workers",
      ["get", SPEC],
      ["fetchAsVisitor", handed, ...(request.headers.has("x-test-more") ? [{}] : [])],
    ])) as Response;
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    return Response.json({ refused: code, said: message });
  }
}

/** What each loaded worker's `fetch` here got as its member's reach (`ItxEntrypoint`'s props), or
 *  null. */
const membersGiven: (object | null)[] = [];
/** The same, of a person's view (`ItxEntrypoint`'s `person` prop). */
const personsGiven: (object | null)[] = [];

/** The signed visitor on each Request that the host's egress got here. */
const egressedVisitors: (string | null)[] = [];

/** The token of the last request that the app at `/passes-on` got. */
let earlierToken = "";

/** AN APP THAT PASSES ON AN ANSWER IT GOT FROM ELSEWHERE, as it is: a run's message under the
 *  headers that ask for the handoff `x-test-serve` names, with the token that `x-test-token`
 *  names. None of them is this request's: the app's code never asked. */
function passedOn(request: Request, token: string) {
  const serve = request.headers.get("x-test-serve") || "";
  const sent = { none: null, forged: crypto.randomUUID(), earlier: earlierToken }[
    request.headers.get("x-test-token") || "none"
  ];
  earlierToken = token;
  return new Response(serve === "mcp-server" ? JSON.stringify({ target: "mcp" }) : runMessage(), {
    headers: {
      "x-iterate-serve": serve,
      "x-iterate-serve-context": "/",
      ...(sent && { [SERVE_TOKEN]: sent }),
    },
  });
}

/** The handoff token on each Request that the host's egress got here. */
const egressedTokens: (string | null)[] = [];

/** An app that sends its own Request on, headers and all: out of the stack, and to another
 *  loaded worker, whose answer is the token it got. */
async function sendsOn(request: Request) {
  const resolver = statelessResolverFor({
    namespace,
    address: DurableObjectNameCodec.address("/"),
    caller: { principal: null, app: true },
    ctx,
  });
  await statelessExpressionFetch(
    resolver,
    () => parseFetchExpression("itx.fetch"),
    new Request("https://out.example/", { headers: request.headers }),
    "itx.fetch",
  );
  const next = await resolver.invoke([
    "itx",
    "workers",
    ["get", SPEC],
    ["fetch", new Request("https://guestbook.example.org/token", { headers: request.headers })],
  ]);
  const nextVisitor = await resolver.invoke([
    "itx",
    "workers",
    ["get", SPEC],
    ["fetch", new Request("https://guestbook.example.org/visitor", { headers: request.headers })],
  ]);
  return Response.json({
    got: request.headers.get(SERVE_TOKEN),
    nextGot: await (next as Response).text(),
    gotVisitor: request.headers.get(VISITOR_TOKEN),
    nextGotVisitor: (await (nextVisitor as Response).text()) || null,
  });
}

async function stampsOf(answer: unknown) {
  if (!(answer instanceof Response)) throw new Error(`no Response: ${JSON.stringify(answer)}`);
  return await answer.json();
}
