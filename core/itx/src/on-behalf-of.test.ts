import { expect, test } from "vitest";
import { stampCaller } from "./caller.ts";
import {
  askerOf,
  askerOfWorkerCall,
  mintOnBehalfOf,
  turnProblem,
  verifyOnBehalfOf,
} from "./on-behalf-of.ts";

const SECRET = "test-signing-secret";

// The token is how a person's page names them on a call (person-context.ts): what it holds is what
// `source.onBehalfOf` then says. A name in any script crosses it; a field nobody defined does not.
test("the token carries the person's name, and no field it does not know", async () => {
  const principal = { actor: "user_1", email: "a@example.com", name: "\u0141ukasz \u674E" };
  const onBehalfOf = { principal, via: { appPage: "chat.example.com" }, call: "/a#agent.message" };
  const token = await mintOnBehalfOf(
    { ...onBehalfOf, principal: { ...principal, member: true } as typeof principal },
    SECRET,
    1000,
  );
  expect(await verifyOnBehalfOf(token, SECRET, 1000)).toEqual(onBehalfOf);
  expect(await verifyOnBehalfOf(token, "another-secret", 1000)).toBeUndefined();
});

// The mark of a guest crosses; any other kind is a signer's alone and is dropped, token and all
// the rest kept.
test.for([
  { kind: "guest", kept: { kind: "guest" } },
  { kind: "mind", kept: {} },
])("the token keeps the mark of a guest alone: $kind", async ({ kind, kept }) => {
  const principal = { actor: "user_9", name: "Bob" };
  const token = await mintOnBehalfOf(
    { principal: { ...principal, kind } as typeof principal, call: "/a#agent.message" },
    SECRET,
    1000,
  );
  expect(await verifyOnBehalfOf(token, SECRET, 1000)).toEqual({
    principal: { ...principal, ...kept },
    call: "/a#agent.message",
  });
});

// WHO ASKED is the kernel's own record of the call (`askerOf`): the Caller, never the cause.
test("who asked is a member's session or a person's view, a member is marked by the Caller alone, and a call that only carries a token names nobody", async () => {
  const via = { appPage: "dash.example.com" };
  const ada = { actor: "user_1", email: "ada@example.com" };
  const bob = { actor: "user_9", name: "Bob", kind: "guest" as const };
  const call = "/agents/a#call.join";
  expect(askerOf({ principal: ada, grant: "grant:ada", via }, call)).toStrictEqual({
    principal: ada,
    grant: "grant:ada",
    via,
    call,
    member: true,
  });
  // `toEqual` with every key named: the kernel names the call itself, hands on no other field
  // of the view's, and marks nobody a member whom the view did not
  expect(
    askerOf({ principal: null, onBehalfOf: { principal: bob, via, run: "/@7" } }, call),
  ).toEqual({ principal: bob, via, call, member: undefined, grant: undefined });
  expect(
    askerOf({ principal: null, onBehalfOf: { principal: ada, via, member: true } }, call),
  ).toStrictEqual({ principal: ada, via, call, member: true });
  // a key's session names the service that the key speaks for: no member
  expect(askerOf({ principal: { actor: "bridge" }, grant: "key:k1" }, call)).toStrictEqual({
    principal: { actor: "bridge" },
    grant: "key:k1",
    via: undefined,
    call,
  });
  // the mark is the Caller's alone: a token does not carry it
  const marked = await mintOnBehalfOf({ principal: bob, call, member: true }, SECRET, 1000);
  expect(await verifyOnBehalfOf(marked, SECRET, 1000)).toStrictEqual({ principal: bob, call });
  const token = await mintOnBehalfOf({ principal: ada, call }, SECRET, 1000);
  const cause = { chain: "c", depth: 0, onBehalfOf: token };
  expect(askerOf({ principal: null, app: true, cause }, call)).toBeUndefined();
  expect(askerOf({ principal: null, path: "/agents/a", cause }, call)).toBeUndefined();
  expect(askerOf({ principal: null }, call)).toBeUndefined();
});

// What a facet appends while it runs a person method: its code calls as loaded code, with the
// token of its call on the cause, which the append verifies and stamps (context/built-ins.ts
// `append`). The token of such a call names the person as a facet is told of them.
test("what a facet appends in a guest's call is stamped with the guest, and with no principal", async () => {
  const guest = { actor: "user_9", name: "Bob", kind: "guest" as const };
  const asked = {
    principal: guest,
    via: { appPage: "meet.example.com" },
    call: "/agents/a#call.join",
  };
  const onBehalfOf = await verifyOnBehalfOf(
    await mintOnBehalfOf(asked, SECRET, 1000),
    SECRET,
    1000,
  );
  const cause = { chain: "c", depth: 1 };
  // a writer's own `source` is dropped: the facet cannot name a principal itself
  const event = {
    type: "events.iterate.com/agent/context-added",
    source: { principal: { actor: "user_1" } },
  };
  // `toEqual`: no `principal`, no `grant`, and nothing beyond these
  expect(
    stampCaller(event, { principal: null, app: true, cause, onBehalfOf }, "/agents/a"),
  ).toEqual({ ...event, source: { origin: "/agents/a", cause, onBehalfOf: asked } });
});

// WHO ASKED FOR A LOADED WORKER'S METHOD (`askerOfWorkerCall`): the kernel's own record first, and
// for a call that code made, the person whom the platform's token on its cause names, unmarked.
test("a loaded worker's method call names a member with the mark, a guest and a script's person with none, and nobody for a forged token, a delivery or a row", async () => {
  const secret = async () => SECRET;
  const via = { appPage: "meet.example.com" };
  const ada = { actor: "user_1", email: "ada@example.com" };
  const bob = { actor: "user_9", name: "Bob", kind: "guest" as const };
  const call = "/#workers.runTool";
  const asked = (caller: Parameters<typeof askerOfWorkerCall>[0]) =>
    askerOfWorkerCall(caller, call, secret, 1000);
  // a member's own session, and their page
  expect(await asked({ principal: ada, grant: "grant:ada" })).toStrictEqual({
    principal: ada,
    grant: "grant:ada",
    via: undefined,
    call,
    member: true,
  });
  expect(await asked({ principal: ada, via })).toMatchObject({ principal: ada, via, member: true });
  // a key's session: the service that the key speaks for, and no member
  expect(await asked({ principal: { actor: "bridge" }, grant: "key:k1" })).not.toHaveProperty(
    "member",
    true,
  );
  // a person's view, by the kernel's own record: the guest, and no member
  const guest = await asked({ principal: null, onBehalfOf: { principal: bob, via } });
  expect(guest).toMatchObject({ principal: bob, via, call });
  expect(guest?.member).toBeUndefined();

  // CODE MADE THE CALL: the token on its cause names the person, as it is, and never a member
  const ofScript = { principal: ada, grant: "grant:ada", run: "/agents/a@12" };
  const script = await mintOnBehalfOf({ ...ofScript, member: true }, SECRET, 1000);
  const loaded = (token: string | undefined) => ({
    principal: null,
    app: true as const,
    path: "/agents/a",
    cause: { chain: "c", depth: 1, onBehalfOf: token },
  });
  expect(await asked(loaded(script))).toStrictEqual(ofScript);
  // a facet's code in a guest's call (person-context.ts): the guest, with the facet's call
  const ofFacet = { principal: bob, via, call: "/rooms/a#room.ask" };
  expect(await asked(loaded(await mintOnBehalfOf(ofFacet, SECRET, 1000)))).toStrictEqual(ofFacet);

  // NOBODY: code whose cause names nobody (an agent's turn that a delivery began), a token that
  // code wrote, one of another key, one that has ended, and a host that signs none
  expect(await asked(loaded(undefined))).toBeUndefined();
  expect(await asked(loaded(JSON.stringify({ principal: ada, member: true })))).toBeUndefined();
  expect(
    await asked(loaded(await mintOnBehalfOf(ofScript, "another-secret", 1000))),
  ).toBeUndefined();
  expect(
    await askerOfWorkerCall(loaded(script), call, secret, 1000 + 365 * 86_400_000),
  ).toBeUndefined();
  expect(await askerOfWorkerCall(loaded(script), call, undefined, 1000)).toBeUndefined();
  // the platform's own calls and a delivery
  expect(await asked({ principal: null, platform: true })).toBeUndefined();
  expect(await asked({ principal: null, runsRow: true, cause: { chain: "c", depth: 1 } })).toBe(
    undefined,
  );
  // A STORED ROW'S TARGET: the row chose the call, so not even the member whose request ran it
  expect(await asked({ principal: ada, runsRow: true })).toBeUndefined();
  expect(
    await asked({ principal: null, runsRow: true, cause: loaded(script).cause }),
  ).toBeUndefined();
});

// A TURN is the person's own event that a run acts on: one that their page wrote for them, or that
// their sign-in wrote with the mark that they typed it, and never one that a script wrote in
// their name.
test("a turn is an event that the person's page wrote, or that their sign-in marks as typed", async () => {
  const ada = { actor: "user_1", email: "ada@example.com" };
  const bob = { actor: "user_9" };
  const event = (source: object, type = "demo/prompt", payload: Record<string, unknown> = {}) => ({
    type,
    payload,
    source: { origin: "/", ...source },
  });
  const typed = { memberTurn: true };
  expect(turnProblem(event({ principal: ada }, "demo/prompt", typed), ada)).toBeUndefined();
  // a bridge writes an agent's notice with the same sign-in, and no mark
  expect(turnProblem(event({ principal: ada }), ada)).toMatch(/does not say that the person typed/);
  expect(turnProblem(event({ principal: ada }, "demo/prompt", { memberTurn: "true" }), ada)).toMatch(
    /does not say that the person typed/,
  );
  expect(
    turnProblem(event({ onBehalfOf: { principal: ada, call: "/a#agent.message" } }), ada),
  ).toBeUndefined();
  expect(turnProblem(event({ principal: bob }, "demo/prompt", typed), ada)).toBe(
    "another person wrote it",
  );
  expect(turnProblem(event({ onBehalfOf: { principal: bob } }), ada)).toBe(
    "another person wrote it",
  );
  // a script's mark is the script's word
  expect(
    turnProblem(event({ onBehalfOf: { principal: ada, run: "/@7" } }, "demo/prompt", typed), ada),
  ).toBe("a script wrote it");
  expect(turnProblem(event({}), ada)).toBe("no person wrote it");
  expect(turnProblem(undefined, ada)).toBe("there is no such event");
  // a run's request is the member's own event, and its words are a script's
  expect(
    turnProblem(event({ principal: ada }, "events.iterate.com/itx/run-requested", typed), ada),
  ).toMatch(/a run's request/);

  const stamp = { principal: ada, run: "/mcp/runs/user_1@7", turn: "/agents/claude/s@63047" };
  const token = await mintOnBehalfOf(stamp, SECRET, 1000);
  expect(await verifyOnBehalfOf(token, SECRET, 1000)).toEqual(stamp);
});
