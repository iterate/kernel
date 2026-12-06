import { expect, test, vi } from "vitest";
import { type ItxExpression, parseItxExpressionPrefix } from "iterate/expression";
import { codedError } from "iterate/lib";
import type { StreamEventInput } from "iterate/stream/processor";
import type { Caller } from "../caller.ts";
import type { ItxExpressionRewriteRule } from "./itx-expression-rewriting.ts";
import {
  appendAtAttach,
  eventsOfARedial,
  RPC_STUB_PAGER_DROP_GRACE_MS,
  RpcStubDirectory,
  SUBSCRIPTION_ENDED_CLOSE_REASON,
  callerOfStampedRequest,
  stampCallerHeaders,
  unsetByClose,
  type UnsetByClose,
} from "./rpc-stubs.ts";

const LEND: ItxExpression = ["itx", "builtins", "rpcStubs", ["get", "itx.bridge"]];
const ELSEWHERE: ItxExpression = ["itx", "config", "bridge"];
const RULE: StreamEventInput = {
  type: "events.iterate.com/itx/rewrite-rule-configured",
  payload: { match: "itx.bridge", target: LEND, description: "a bridge" },
};
const ROUTE: StreamEventInput = {
  type: "events.iterate.com/itx/fetch-route-configured",
  payload: { fetchRouteName: "bridge", target: LEND },
};
const HEARS: StreamEventInput = {
  type: "events.iterate.com/itx/subscription-configured",
  payload: { name: "bridge-hears", target: LEND },
};
const ALL = [RULE, ROUTE, HEARS];
/** The close un-set all three rows of the lend. */
const UNSET = { rules: ["itx.bridge"], subscriptions: ["bridge-hears"], fetchRoutes: ["bridge"] };
const NOTHING = unsetByClose(undefined);

test("a redial is not refused where another lender's row holds the name", () => {
  const attach = attachOnlyFromKeyOne({
    redial: true,
    rows: rows({ rule: LEND, lentBy: "grant:member", route: LEND, hears: LEND }),
  });
  attach.run();
  // the subscription stands as written; the rule's row names another lender, so it is set
  expect(attach.state()).toEqual({ record: undefined, appended: [[RULE, ROUTE]] });
});

test("a lend that takes the name from anyone (a member's) takes it from another lender", () => {
  let record: UnsetByClose | undefined = UNSET;
  const appended: StreamEventInput[][] = [];
  appendAtAttach({
    events: ALL,
    redial: false,
    rows: rows({ rule: LEND, lentBy: "key:k1" }),
    record: { read: () => record, end: () => void (record = undefined) },
    append: (events) => void appended.push(events),
  });
  expect({ record, appended }).toEqual({ record: undefined, appended: [ALL] });
});

test("a hop names its own caller on a request, over every caller that the request named itself", () => {
  const carried = {
    "x-itx-principal": JSON.stringify({ actor: "user_2" }),
    "x-itx-mind": JSON.stringify({ actor: "cd".repeat(32), kind: "mind", hostname: "a.example" }),
    "x-itx-grant": "grant_2",
    "x-itx-person": JSON.stringify({ userId: "user_2", email: "b@example.net" }),
    "x-itx-expires": "2000000000",
    "x-itx-caller-path": "/elsewhere",
    "x-itx-app": "1",
    // the boundary's word that a request is the mind's own is for the mind Worker alone
    "x-itx-own": "1",
    // a mind's signed statement that code wrote goes on from no hop
    "iterate-auth-statement": "a statement code wrote",
    accept: "*/*",
  };
  const nobody = new Headers(carried);
  stampCallerHeaders(nobody, null);
  const person = { userId: "user_1", email: "a@example.com", name: "a", method: "email" as const };
  const visitor = new Headers(carried);
  stampCallerHeaders(visitor, { principal: null, app: true, person });
  expect({ nobody: Object.fromEntries(nobody), visitor: Object.fromEntries(visitor) }).toEqual({
    nobody: { accept: "*/*" },
    visitor: { accept: "*/*", "x-itx-app": "1", "x-itx-person": JSON.stringify(person) },
  });
});

// The request that a mind's code gets names another mind that asks in `x-itx-principal`, so the
// code can decide by its id; never beside a member, and never with a grant.
test("a hop names another mind that asks in x-itx-mind, with no grant, and a member over it", () => {
  const mind = { actor: "ab".repeat(32), kind: "mind" as const, hostname: "iterate.peer.example" };
  const member = { actor: "user_1", email: "a@example.com" };
  const byMind = new Headers({ "x-itx-grant": "grant_forged" });
  stampCallerHeaders(byMind, { principal: null, mind, grant: "grant_1" });
  const both = new Headers();
  stampCallerHeaders(both, { principal: member, mind, grant: "grant_1" });
  expect({ byMind: Object.fromEntries(byMind), both: Object.fromEntries(both) }).toEqual({
    byMind: { "x-itx-mind": JSON.stringify(mind) },
    both: { "x-itx-principal": JSON.stringify(member), "x-itx-grant": "grant_1" },
  });
});

// A grant rides a caller with no principal (a key's session, whose lend names no member) as it
// rides a member; beside a mind it is never written.
test("a hop writes a grant with no principal, and no grant beside a mind", () => {
  const mind = { actor: "ab".repeat(32), kind: "mind" as const, hostname: "iterate.peer.example" };
  const byKey = new Headers();
  stampCallerHeaders(byKey, { principal: null, grant: "key:x" });
  const byMind = new Headers();
  stampCallerHeaders(byMind, { principal: null, mind, grant: "key:x" });
  expect({ byKey: Object.fromEntries(byKey), byMind: Object.fromEntries(byMind) }).toEqual({
    byKey: { "x-itx-grant": "key:x" },
    byMind: { "x-itx-mind": JSON.stringify(mind) },
  });
});

// The context's expression fetch reads back what a hop stamped: another mind comes back as `mind`,
// never as the principal, and with no grant; a member comes back as the principal.
test("a context's expression fetch reads another mind that a hop stamped as mind, never as the principal", () => {
  const mind = { actor: "ab".repeat(32), kind: "mind" as const, hostname: "iterate.peer.example" };
  const readBack = (caller: Caller) => {
    const headers = new Headers();
    stampCallerHeaders(headers, caller);
    const request = new Request("https://context.example/", { headers });
    const { principal, mind, grant } = callerOfStampedRequest(request, headers, false);
    return { principal, mind, grant };
  };
  expect([
    readBack({ principal: null, mind, grant: "grant_1" }),
    readBack({ principal: { actor: "user_1" }, grant: "grant_1" }),
  ]).toEqual([
    { principal: null, mind, grant: undefined },
    { principal: { actor: "user_1" }, mind: undefined, grant: "grant_1" },
  ]);
});

// The expression fetch reads as ingress does: a grant or a person beside a mind is a defect there
// too, though no hop of the kernel writes one (`stampCallerHeaders` drops the grant).
function directoryWithPagers(open: WebSocket[]) {
  const unset: string[] = [];
  const presence: string[] = [];
  const directory = new RpcStubDirectory({
    ctx: { acceptWebSocket: () => {}, getWebSockets: () => open },
    onPresence: (kind, rpcStubKey) => void presence.push(`${kind} ${rpcStubKey}`),
    unsetWhatNamesRpcStub: (rpcStubKey) => void unset.push(rpcStubKey),
    // only its type is read here: no stub is fetched through
    rpcStubFetch: {} as ConstructorParameters<typeof RpcStubDirectory>[0]["rpcStubFetch"],
    appendEvents: () => {},
  });
  return { directory, unset, presence };
}

test("an attach with no stamp stamps nobody", () => {
  // `toEqual`: a key that holds undefined is no stamp
  expect(lendOfAttach({ rpcStubKey: "k", appendEvents: [] })).toEqual({
    rpcStubKey: "k",
    redial: false,
  });
});

// Only the kernel writes the header: a stamp that does not parse is a defect, and is never taken
// for an absent one.
test("an attach appends its lend's own rows: the rule, the route to its name, the subscription", () => {
  const provide = [
    RULE,
    {
      type: "events.iterate.com/itx/fetch-route-configured",
      payload: { fetchRouteName: "bridge", target: ["itx", "bridge"] },
    },
  ];
  const subscribe = [
    {
      type: "events.iterate.com/itx/subscription-configured",
      payload: {
        name: "sub-1",
        target: ["itx", "builtins", "rpcStubs", ["get", "subscription:sub-1"]],
      },
    },
  ];
  expect(attach({ rpcStubKey: "itx.bridge", appendEvents: provide })).toMatchObject({
    appended: [provide],
  });
  expect(attach({ rpcStubKey: "subscription:sub-1", appendEvents: subscribe })).toMatchObject({
    appended: [subscribe],
  });
});

function attachOnlyFromKeyOne(input: { rows: ReturnType<typeof rows>; redial?: boolean }) {
  let record: UnsetByClose | undefined = UNSET;
  const appended: StreamEventInput[][] = [];
  const run = () =>
    appendAtAttach({
      events: ALL,
      redial: input.redial === true,
      onlyFrom: "key:k1",
      rows: input.rows,
      record: { read: () => record, end: () => void (record = undefined) },
      append: (events) => void appended.push(events),
    });
  return { run, state: () => ({ record, appended }) };
}

/** A context's rows: the rule at `itx.bridge` (null: a mask) with its lender, the fetch route
 *  `bridge` and the subscription `bridge-hears`, each only when given. */
function rows(now: {
  rule?: ItxExpressionRewriteRule["target"];
  description?: string;
  lentBy?: string;
  route?: ItxExpression;
  hears?: ItxExpression;
}) {
  const fetchRouteTargets: Record<string, ItxExpression> = now.route ? { bridge: now.route } : {};
  const subscriptionTargets: Record<string, ItxExpression> = now.hears
    ? { "bridge-hears": now.hears }
    : {};
  return {
    rules:
      "rule" in now
        ? [
            {
              match: parseItxExpressionPrefix("itx.bridge"),
              target: now.rule!,
              description: now.description,
              lentBy: now.lentBy,
            },
          ]
        : [],
    fetchRouteTargets,
    subscriptionTargets,
  };
}

/** What the context's directory hands its append for one pager dial with `request` in the header.
 *  The append refuses after it looked, so the attach answers 409: Node's Response has no 101. */
function lendOfAttach(request: Record<string, unknown>) {
  const { answer, lends } = attach(request);
  expect(answer).toMatchObject({ status: 409 });
  return lends[0];
}

/** One pager dial with `request` in the header: the directory's answer, each lend it handed its
 *  append, and the events of each. */
function attach(request: Record<string, unknown>) {
  vi.stubGlobal(
    "WebSocketPair",
    class {
      0 = {};
      1 = { serializeAttachment: () => {}, close: () => {} };
    },
  );
  const lends: unknown[] = [];
  const appended: StreamEventInput[][] = [];
  const directory = new RpcStubDirectory({
    ctx: { acceptWebSocket: () => {}, getWebSockets: () => [] },
    onPresence: () => {},
    unsetWhatNamesRpcStub: () => {},
    // only its type is read here: no stub is fetched through
    rpcStubFetch: {} as ConstructorParameters<typeof RpcStubDirectory>[0]["rpcStubFetch"],
    appendEvents: (events, lend) => {
      lends.push(lend);
      appended.push(events);
      throw codedError("STREAM_PAUSED", "the test reads the lend alone");
    },
  });
  const answer = directory.acceptRpcStubPagerWebSocket(
    new Request("https://rpc-stub-pager.internal/", {
      headers: { "x-itx-rpc-stub-pager": encodeURIComponent(JSON.stringify(request)) },
    }),
  );
  return { answer, lends, appended };
}
