// WHO IS ASKING, ON A REQUEST THAT LOADED CODE GETS. Every header that says who asks, or where the
// control plane is, comes from the kernel's own state for the call and from its host: a config
// worker, an app, a facet and a lent stub each get what the call's `Caller` carries, whatever
// the Request said and whichever way `fetch` was called.
import { env } from "cloudflare:workers";
import { ITERATE_CAUSE_HEADER, ITX_OWN_HEADER, LOOP_LIMIT_HEADER } from "iterate/lib";
import { stampedCallerOf } from "iterate/principal";
import { auth } from "iterate/http";
import { expect, test } from "vitest";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { parseFetchExpression } from "./context/rpc-stubs.ts";
import { statelessResolverFor } from "./context/stateless-context.ts";
import { defineItxHost } from "./host.ts";
import { causeOfOwnRequest, newChain, parseCause } from "./cause.ts";
import {
  IterateContextRpcTarget,
  statelessExpressionFetch,
  type IterateContextNamespace,
} from "./iterate-context.ts";
import { serveHostRequest } from "./serve-host.ts";
import { SessionTeardown } from "./session.ts";

const CONTROL_PLANE_HOSTNAME = "x-iterate-control-plane-hostname";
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

// Past the limit only git's read of the mind's own repos leaves (./context/egress.ts).
test("past the loop limit a handler's git read of the mind's repo leaves; a push, another account's repo and a GET elsewhere are refused", async () => {
  const mark = JSON.stringify({
    chain: "a chain",
    depth: 16,
    at: Date.now(),
    to: "guestbook.example.org",
  });
  const at16 = (pathname: string) => {
    const request = new Request(`https://guestbook.example.org${pathname}`, {
      headers: { [ITX_OWN_HEADER]: "1", [ITERATE_CAUSE_HEADER]: mark },
    });
    const cause = causeOfOwnRequest(request.headers, "guestbook.example.org");
    return serveHostRequest({
      ctx,
      request,
      caller: { principal: null, cause },
    }) as Promise<Response>;
  };
  egressed.length = 0;
  const answers = [];
  const other = "https://another.artifacts.cloudflare.net/git/mind-repos/repos--config.git";
  for (const [method, to] of [
    ["GET", `${REPO}/info/refs?service=git-upload-pack`],
    ["POST", `${REPO}/git-upload-pack`],
    ["GET", `${REPO}/info/refs?service=git-receive-pack`],
    ["POST", `${REPO}/git-receive-pack`],
    ["GET", `${other}/info/refs?service=git-upload-pack`],
    ["POST", `${other}/git-upload-pack`],
    ["GET", "https://out.example/"],
  ])
    answers.push((await at16(`/out?${new URLSearchParams({ method, to })}`)).status);
  expect({ answers, egressed: egressed.length }).toEqual({
    answers: [200, 200, 508, 508, 508, 508, 508],
    egressed: 2,
  });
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

test("a member's reach goes neither to a fetch of a fetch route's target, of loaded code nor of a member's own call", async () => {
  membersGiven.length = 0;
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

/** Where the host says the mind's repos are, and one of them, which a handler reads past the loop
 *  limit. */
const REPOS_REMOTE = "https://account.artifacts.cloudflare.net/git/mind-repos/";
const REPO = `${REPOS_REMOTE}repos--config.git`;

// The one host of this file: it loads a worker that answers the stamps on its Request, and says
// where the control plane is.
defineItxHost({
  firstPartyFacets: {},
  loadedCodeRequestHeaders: () => ({ [CONTROL_PLANE_HOSTNAME]: "iterate.example.com" }),
  signingSecret: async () => SIGNING_SECRET,
  reposRemote: REPOS_REMOTE,
  egress: async (request: Request) => {
    egressed.push(request.headers.get(ITERATE_CAUSE_HEADER));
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
            { props }: { props: { member?: { minted: object } } },
          ) => ({
            fetch: async (request: Request) => {
              membersGiven.push(props.member?.minted ?? null);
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
function actOutbound(request: Request, outbound: Request) {
  const caller = {
    principal: null,
    app: true as const,
    cause: parseCause(request.headers.get(ITERATE_CAUSE_HEADER)) || newChain("loaded code"),
  };
  return statelessExpressionFetch(
    statelessResolverFor({ namespace, address: DurableObjectNameCodec.address("/"), caller, ctx }),
    () => parseFetchExpression("itx.fetch"),
    outbound,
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

const MEMBER = { actor: OWNER.userId, email: OWNER.email };

/** The last Request that a loaded worker's `fetch` got here. */
let lastRequest: Request | undefined;

/** What a loaded worker's `fetch` answers here: the stamps on the Request it got. */
function answerOf(request: Request) {
  lastRequest = request;
  const { hostname, pathname } = new URL(request.url);
  // the narrow fetch of `/narrow`: an outside host goes on to the built-in fetch, an own one not
  if (hostname === "outside.example") return narrowOut(request);
  if (hostname === "own.example.org")
    return new Response("narrow: not an allowed host", { status: 403 });
  if (pathname === "/act")
    return actOutbound(request, new Request("https://out.example/", { method: "POST" }));
  if (pathname === "/out") {
    const { searchParams } = new URL(request.url);
    const method = searchParams.get("method")!;
    return actOutbound(request, new Request(searchParams.get("to")!, { method }));
  }
  if (pathname === "/visitor") return new Response(request.headers.get(VISITOR_TOKEN) || "");
  if (pathname === "/hands-on") return handsOn(request);
  if (pathname === "/seen")
    return Response.json({
      stamps: stampsIn(request),
      visitor: request.headers.get(VISITOR_TOKEN),
    });
  if (pathname === "/sends-on") return sendsOn(request);
  return Response.json(stampsIn(request));
}

const stampsIn = (request: Request) =>
  Object.fromEntries(Object.keys(FORGED).map((name) => [name, request.headers.get(name)]));

function MEMBER_OF_FILE() {
  return { actor: OWNER.userId, email: OWNER.email };
}
function GUEST_OF_FILE() {
  return { userId: "guest_1", email: "" as const, name: "a guest", method: "guest" as const };
}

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

async function handsOn(request: Request) {
  const resolver = statelessResolverFor({
    namespace,
    address: DurableObjectNameCodec.address("/"),
    caller: { principal: null, app: true, config: true as const },
    ctx,
  });
  const handed = new Request("https://app.example.org/seen", { headers: new Headers(request.headers) });
  return (await resolver.invoke(["itx", "workers", ["get", SPEC], ["fetchAsVisitor", handed]])) as Response;
}

/** What each loaded worker's `fetch` here got as its member's reach (`ItxEntrypoint`'s props), or
 *  null. */
const membersGiven: (object | null)[] = [];

/** The signed visitor on each Request that the host's egress got here. */
const egressedVisitors: (string | null)[] = [];

/** An app that sends its own Request on, headers and all: out of the stack, and to another
 *  loaded worker, whose answer is the signed visitor it got. */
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
  const nextVisitor = await resolver.invoke([
    "itx",
    "workers",
    ["get", SPEC],
    ["fetch", new Request("https://guestbook.example.org/visitor", { headers: request.headers })],
  ]);
  return Response.json({
    gotVisitor: request.headers.get(VISITOR_TOKEN),
    nextGotVisitor: (await (nextVisitor as Response).text()) || null,
  });
}

async function stampsOf(answer: unknown) {
  if (!(answer instanceof Response)) throw new Error(`no Response: ${JSON.stringify(answer)}`);
  return await answer.json();
}
