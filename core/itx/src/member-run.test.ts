import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { errorCode } from "iterate/lib";
import { RUN_DEADLINE_MS } from "iterate/stream/run";
import { visitorOfHandedFetch, VISITOR_OF_REQUEST_MS } from "./context/built-ins.ts";
import { visitorOfToken, visitorToken } from "./context/rpc-stubs.ts";
import { executeMemberRun } from "./iterate-context.ts";
import { turnProblem } from "./on-behalf-of.ts";
import { serveHostRequest } from "./serve-host.ts";
import type { Caller } from "./caller.ts";

const MEMBER = { actor: "user_owner", email: "owner@example.com" };
const OTHER = { actor: "user_other", email: "other@example.com" };
const PERSON = {
  userId: "user_other",
  email: "other@example.com",
  name: "other",
  method: "email" as const,
};
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

test("visitorOfHandedFetch keeps app-page member handles at 5 min and extends only memberRequest", async () => {
  const now = 1_700_000_000_000;
  const appReq = new Request("https://app.example.com/page");
  const appHanded = visitorOfHandedFetch(
    { principal: MEMBER, grant: "grant_1", person: PERSON },
    appReq,
    now,
  );
  expect(appHanded.member).toEqual({
    principal: MEMBER,
    grant: "grant_1",
    person: PERSON,
    appPage: "app.example.com",
    endsAt: now + 5 * 60_000,
  });
  expect(appHanded.member?.endsAt).toBe(now + VISITOR_OF_REQUEST_MS);
  expect(appHanded.person?.endsAt).toBe(now + VISITOR_OF_REQUEST_MS);

  const cpReq = new Request("https://iterate.example.com/mcp", { method: "POST" });
  const cpHanded = visitorOfHandedFetch(
    { principal: MEMBER, grant: "grant_1", person: PERSON, memberRequest: true },
    cpReq,
    now,
  );
  expect(cpHanded.member).toEqual({
    principal: MEMBER,
    grant: "grant_1",
    person: PERSON,
    endsAt: now + RUN_DEADLINE_MS + 60_000,
  });
  expect(cpHanded.member?.appPage).toBeUndefined();
  expect(cpHanded.person?.endsAt).toBe(now + VISITOR_OF_REQUEST_MS);

  // Signed visitor token handed to fetchAsVisitor never carries memberRequest.
  const token = await visitorToken(
    { principal: MEMBER, grant: "grant_1", memberRequest: true },
    "secret",
    now,
  );
  const unpacked = await visitorOfToken(token, "secret", now);
  expect(unpacked).toEqual({ principal: MEMBER, grant: "grant_1", person: undefined, mind: undefined });
  expect(visitorOfHandedFetch(unpacked, appReq, now).member).toMatchObject({
    appPage: "app.example.com",
    endsAt: now + VISITOR_OF_REQUEST_MS,
  });
});

test("serveHostRequest({ memberRequest: true }) refuses anonymous and non-member before touching config", async () => {
  let touched = 0;
  Object.assign(env, {
    CONTEXTS: {
      getByName: () => {
        touched += 1;
        throw new Error("should not reach context");
      },
    },
  });

  for (const caller of [{ principal: null }, { principal: null, person: PERSON }] as Caller[]) {
    const res = await serveHostRequest({
      ctx,
      request: new Request("https://iterate.example.com/mcp", { method: "POST", body: "{}" }),
      caller,
      memberRequest: true,
    });
    expect(res.status).toBe(401);
  }
  expect(touched).toBe(0);
});

test("executeMemberRun enforces member gate, provisions root rule as platform, and forwards turn/session to kernel run", async () => {
  const calls: { name: string; expression: unknown[]; caller: Caller }[] = [];
  Object.assign(env, {
    CONTEXTS: {
      getByName: (name: string) => ({
        invokeSafe: async (expression: unknown[], _args: unknown[], caller: Caller) => {
          calls.push({ name, expression, caller });
          return { ok: true, data: { ok: true } };
        },
      }),
    },
  });

  await expect(
    executeMemberRun(undefined, { script: "async () => 1", pathPrefix: "/mcp/runs" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });

  await expect(
    executeMemberRun(
      { principal: MEMBER, endsAt: Date.now() - 1 },
      { script: "async () => 1", pathPrefix: "/mcp/runs" },
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls).toHaveLength(0);

  const member = {
    principal: MEMBER,
    grant: "grant_1",
    endsAt: Date.now() + RUN_DEADLINE_MS + 60_000,
  };

  for (const forbidden of [
    { script: "async () => 1", path: "/agents/x", inheritRoot: true },
    { script: "async () => 1", path: "/agents/x" },
    { script: "async () => 1", pathPrefix: "/agents", inheritRoot: true },
    { script: "async () => 1", pathPrefix: "/agents" },
    { script: "async () => 1", path: "/mcp/runs", inheritRoot: true },
    { script: "async () => 1", path: "/mcp/runs/", inheritRoot: true },
    { script: "async () => 1", path: "/mcp/runs/../agents/x", inheritRoot: true },
    { script: "async () => 1", path: "/mcp/runs-other/x", inheritRoot: true },
    { script: "async () => 1", path: "/", inheritRoot: true },
  ]) {
    await expect(executeMemberRun(member, forbidden)).rejects.toSatisfy(
      (err: unknown) => errorCode(err) === "FORBIDDEN",
    );
  }
  expect(calls).toHaveLength(0);

  const result = await executeMemberRun(member, {
    script: "async () => 42",
    pathPrefix: "/mcp/runs",
    turn: "/agents/claude/s1@7",
    session: "/agents/claude/s1",
    inheritRoot: true,
  });
  expect(result).toEqual({ ok: true });
  expect(calls).toHaveLength(2);
  expect(calls[0]!.caller).toEqual({ principal: null, platform: true });
  expect(calls[0]!.expression[2]).toMatchObject([
    "append",
    {
      type: "events.iterate.com/itx/rewrite-rule-configured",
      idempotencyKey: "run-parent-root",
      payload: { match: "itx", target: ["itx", ["cd", "/"]] },
    },
  ]);
  expect(calls[1]!.caller.principal).toEqual(MEMBER);
  expect(calls[1]!.caller.via).toBeUndefined();
  expect(calls[1]!.expression).toEqual([
    "itx",
    ["run", "async () => 42", { turn: "/agents/claude/s1@7", session: "/agents/claude/s1" }],
  ]);

  // Malformed turn is NEVER silently dropped (forwarded so kernel RunRequested refuses it);
  // malformed session is ignored so a bad header does not break runs.
  calls.length = 0;
  await executeMemberRun(member, {
    script: "async () => 1",
    path: "/mcp/runs/s-custom",
    turn: "not-a-turn",
    session: "bad@session",
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.expression).toEqual(["itx", ["run", "async () => 1", { turn: "not-a-turn" }]]);

  await expect(executeMemberRun(member, { script: "async () => 1" })).rejects.toSatisfy(
    (err: unknown) => errorCode(err) === "INVALID_INPUT",
  );
});

test("turnProblem accepts verified member turns and refuses forged, wrong-actor, unmarked, and script turns", () => {
  expect(
    turnProblem(
      { type: "msg", source: { origin: "/s", principal: MEMBER }, payload: { memberTurn: true } },
      MEMBER,
    ),
  ).toBeUndefined();
  expect(
    turnProblem(
      { type: "msg", source: { origin: "/s", onBehalfOf: { principal: MEMBER } }, payload: {} },
      MEMBER,
    ),
  ).toBeUndefined();
  expect(turnProblem(undefined, MEMBER)).toMatch(/no such event/);
  expect(
    turnProblem(
      {
        type: "events.iterate.com/itx/run-requested",
        source: { origin: "/s", principal: MEMBER },
        payload: { memberTurn: true },
      },
      MEMBER,
    ),
  ).toMatch(/run's request/);
  expect(
    turnProblem(
      { type: "msg", source: { origin: "/s", principal: MEMBER }, payload: {} },
      MEMBER,
    ),
  ).toMatch(/memberTurn/);
  expect(
    turnProblem(
      { type: "msg", source: { origin: "/s", principal: OTHER }, payload: { memberTurn: true } },
      MEMBER,
    ),
  ).toMatch(/another person/);
  expect(
    turnProblem(
      {
        type: "msg",
        source: { origin: "/s", onBehalfOf: { principal: MEMBER, run: "/r@1" } },
        payload: {},
      },
      MEMBER,
    ),
  ).toMatch(/script wrote it/);
  expect(turnProblem({ type: "msg", source: { origin: "/s" }, payload: {} }, MEMBER)).toMatch(
    /no person/,
  );
});
