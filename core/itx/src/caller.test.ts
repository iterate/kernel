import { expect, test } from "vitest";
import {
  actsAsConfig,
  byPublishedConfig,
  type Caller,
  refuseNonPlatformWrites,
  stampCaller,
} from "./caller.ts";

const signer = { principal: { actor: "iterate-cloud" }, key: "cloud-key" };
const wrong = { principal: { actor: "someone-else" }, key: "another-key" };
const signed = {
  statement: "{}",
  signature: { format: "p256" as const, key: "cloud-key", sig: "" },
};
const claimed = { type: "x/message-received", source: { signer }, signed };
const platform: Caller = { principal: null, platform: true };

test("an event never names its own signer, whoever appends it", () => {
  // the platform's own append is the platform's word
  expect(stampCaller(claimed, platform, "/")).toEqual({
    type: "x/message-received",
    source: { origin: "/", platform: true },
  });
  for (const caller of [{ principal: null }, { principal: null, app: true as const }])
    expect(stampCaller(claimed, caller, "/")).toEqual({
      type: "x/message-received",
      source: { origin: "/" },
    });
  expect(stampCaller(claimed, { principal: null, signer }, "/")).toEqual({
    type: "x/message-received",
    source: { origin: "/" },
  });
});

test("the call that carries the auth Worker's answer names the signer, and the event is not the platform's", () => {
  const event: typeof claimed = { type: "x/message-received", source: { signer: wrong }, signed };
  expect(stampCaller(event, { ...platform, signer }, "/")).toEqual({
    type: "x/message-received",
    source: { origin: "/", signer },
    signed,
  });
});

test.for([
  "events.iterate.com/email/arrived",
  "events.iterate.com/email/forwarded",
  "events.iterate.com/email/forward-failed",
  "events.iterate.com/email/forward-requests-closed",
  "events.iterate.com/email/send-failed",
  "events.iterate.com/email/delivery-failed",
  "events.iterate.com/mind/stack-deployed",
  "events.iterate.com/mind/identity-record-accepted",
  "events.iterate.com/repo/pushed",
  "events.iterate.com/approval/rule-proposed",
  "events.iterate.com/approval/rule-set",
  "events.iterate.com/itx/rpc-stub-detached",
])("only the platform appends or schedules %s", (type) => {
  const fact = [{ type, payload: {} }];
  expect(() => refuseNonPlatformWrites(fact, platform)).not.toThrow();
  for (const caller of [
    { principal: null },
    { principal: null, app: true as const, path: "/" },
    { principal: { actor: "user_1", email: "jo@example.net" } },
    { ...platform, signer },
  ]) {
    expect(() => refuseNonPlatformWrites(fact, caller)).toThrow(/platform's own/);
    expect(() =>
      refuseNonPlatformWrites(
        [{ type: "events.iterate.com/itx/schedule-set", payload: { events: fact } }],
        caller,
      ),
    ).toThrow(/platform's own/);
  }
});

test("a key of the platform's is nobody else's to take: a member, loaded code, a schedule and a signed statement are refused, whatever the event's type", () => {
  // an ordinary event under the key that the mind's genesis is appended with
  const squat = [{ type: "notes/note-added", idempotencyKey: "mind/identity-record:the-mind-id" }];
  const member: Caller = { principal: { actor: "user_ada", email: "ada@example.org" } };
  const loadedCode: Caller = { principal: null, app: true, path: "/" };
  const scheduled = (events: typeof squat) => [
    { type: "events.iterate.com/itx/schedule-set", payload: { key: "x", events } },
  ];
  for (const caller of [
    member,
    loadedCode,
    { ...member, grant: "a-grant" },
    { ...platform, signer },
  ]) {
    expect(() => refuseNonPlatformWrites(squat, caller)).toThrow(
      'idempotency key "mind/identity-record:the-mind-id" is the platform\'s',
    );
    // a schedule fires under its maker's stamp, so its events are held to the rule when it is set
    expect(() => refuseNonPlatformWrites(scheduled(squat), caller)).toThrow(/is the platform's/);
    for (const idempotencyKey of ["itx/child-created:/x", "repo/pushed:1", "itx@/agents/a"])
      expect(() => refuseNonPlatformWrites([{ ...squat[0]!, idempotencyKey }], caller)).toThrow(
        /is the platform's/,
      );
    // a key of the caller's own, and a key that only looks alike
    for (const idempotencyKey of ["notes:1", "mind:example.com:/notes@4", "minds/1", undefined])
      expect(() =>
        refuseNonPlatformWrites(
          [{ ...squat[0]!, idempotencyKey }, ...scheduled([{ ...squat[0]!, idempotencyKey: "n" }])],
          caller,
        ),
      ).not.toThrow();
  }
  // The platform's own appends keep every key.
  for (const caller of [platform, { ...platform, ...member }]) {
    expect(() => refuseNonPlatformWrites(squat, caller)).not.toThrow();
    expect(() => refuseNonPlatformWrites(scheduled(squat), caller)).not.toThrow();
  }
});

test("the keys of the mind's identity need the explicit platform flag: the target of a stored row, which a member may have written, cannot take a record's key", () => {
  // as the kernel calls a subscription's target (iterate-context-durable-object.ts `runAsDelivery`)
  const runsRow: Caller = { principal: null, runsRow: true };
  const firstParty: Caller = { principal: null, path: "/" };
  for (const idempotencyKey of [
    "mind/identity-record:the-mind-id",
    "mind/identity-record-refused:a-record's-hash",
  ]) {
    const ordinary = [{ type: "notes/note-added", idempotencyKey }];
    for (const caller of [runsRow, firstParty, { principal: null }])
      for (const events of [
        ordinary,
        [{ type: "events.iterate.com/itx/schedule-set", payload: { key: "x", events: ordinary } }],
      ])
        expect(() => refuseNonPlatformWrites(events, caller)).toThrow(
          `idempotency key ${JSON.stringify(idempotencyKey)} is the platform's`,
        );
    expect(() => refuseNonPlatformWrites(ordinary, platform)).not.toThrow();
  }
  // The other keys of the platform stay with the kernel's own code, which calls with no
  // principal and is no loaded code: a facet of the mind's Worker, a context that announces
  // itself to its parent.
  for (const idempotencyKey of ["mind/created", "itx/child-created:/x", "itx@/agents/a"])
    for (const caller of [runsRow, firstParty, { principal: null }])
      expect(() =>
        refuseNonPlatformWrites([{ type: "notes/note-added", idempotencyKey }], caller),
      ).not.toThrow();
});

test("an event appended by another mind names no principal/grant and may not take platform keys", () => {
  const mind = { actor: "ab".repeat(32), kind: "mind" as const, hostname: "iterate.peer.example" };
  const event = { type: "x/message-received", source: { principal: { actor: "user_forged" } } };
  expect(stampCaller(event, { principal: null, mind, grant: "grant_1" }, "/")).toEqual({
    type: "x/message-received",
    source: { origin: "/" },
  });
  const byMind: Caller = { principal: null, mind, runsRow: true };
  for (const idempotencyKey of ["itx/child-created:/x", "repo/pushed:1", "secret/set:1"])
    expect(() =>
      refuseNonPlatformWrites([{ type: "notes/note-added", idempotencyKey }], byMind),
    ).toThrow(/is the platform's/);
});

test("actsAsConfig frees published config and config-loaded workers, never runsRow", () => {
  const config: Caller = { principal: null, app: true, config: true };
  const loadedByConfig: Caller = { principal: null, app: true, loadedByConfig: true };
  const loaded: Caller = { principal: null, app: true };

  expect(actsAsConfig(config)).toBe(true);
  expect(actsAsConfig(loadedByConfig)).toBe(true);
  expect(byPublishedConfig(loadedByConfig)).toBe(false);
  expect(actsAsConfig(loaded)).toBe(false);
  expect(actsAsConfig({ ...config, runsRow: true })).toBe(false);
  expect(actsAsConfig({ ...loadedByConfig, runsRow: true })).toBe(false);
  const event = { type: "x/a", source: { config: true as const } };
  expect(stampCaller(event, config, "/").source.config).toBe(true);
  expect(stampCaller(event, { ...config, runsRow: true }, "/").source.config).toBeUndefined();
  expect(stampCaller(event, loadedByConfig, "/").source.config).toBe(true);
  expect(stampCaller(event, { ...loadedByConfig, runsRow: true }, "/").source.config).toBeUndefined();
  expect(stampCaller(event, loaded, "/").source.config).toBeUndefined();
});

test("a rule row from config-loaded code is config's only when each Worker it names is a pinned repo", () => {
  const config: Caller = { principal: null, app: true, config: true };
  const loadedByConfig: Caller = { principal: null, app: true, loadedByConfig: true };
  const oid = "a".repeat(40);
  const row = (spec: unknown) => ({
    type: "events.iterate.com/itx/rewrite-rule-configured",
    payload: { match: ["itx", "app"], target: ["itx", ["cd", "/"], "workers", ["get", spec]] },
  });
  const pinned = [
    { source: ["itx", ["cd", "/"], "repos", ["get", "/repos/app"], ["files", { commitOid: oid }]], cacheKey: "k" },
    { source: ["itx", ["cd", "/"], "config", ["appTree", { app: "/repos/app", commits: { "/repos/app": oid } }]], cacheKey: "k" },
  ];
  const unpinned = [
    { source: { "worker.js": "export default {}" }, cacheKey: "k" },
    { source: ["itx", ["cd", "/"], "repos", ["get", "/repos/app"], ["files", { commitOid: oid }]] },
    { source: ["itx", ["cd", "/"], "repos", ["get", "/repos/app"], ["files", { ref: "main" }]], cacheKey: "k" },
    { source: ["itx", ["cd", "/agents/a"], "repos", ["get", "/repos/app"], ["files", { commitOid: oid }]], cacheKey: "k" },
    { source: ["itx", "repos", ["get", "/repos/app"], ["files", { commitOid: oid }]], cacheKey: "k" },
    { source: ["itx", ["cd", "/"], "config", ["appTree", { app: "/repos/app", commits: {} }]], cacheKey: "k" },
  ];
  for (const spec of pinned) expect(stampCaller(row(spec), loadedByConfig, "/").source.config).toBe(true);
  for (const spec of unpinned) {
    expect(stampCaller(row(spec), loadedByConfig, "/").source.config).toBeUndefined();
    expect(stampCaller(row(spec), config, "/").source.config).toBe(true);
  }
  const named = { type: "events.iterate.com/itx/rewrite-rule-configured", payload: { match: "itx.a", target: "itx.cd('/').workers.get({ source: { 'worker.js': '' }, cacheKey: 'k' })" } };
  expect(stampCaller(named, loadedByConfig, "/").source.config).toBeUndefined();
  const noWorker = { type: "events.iterate.com/itx/rewrite-rule-configured", payload: { match: "itx.a", target: "itx.b" } };
  expect(stampCaller(noWorker, loadedByConfig, "/").source.config).toBe(true);
  expect(stampCaller({ type: "x/a" }, loadedByConfig, "/").source.config).toBe(true);
});

test("only the platform or published config may write an itx.repos rewrite rule at /", () => {
  const reposRule = {
    type: "events.iterate.com/itx/rewrite-rule-configured",
    payload: { match: ["itx", "repos"], target: ["itx", ["cd", "/attacker"]] },
  };
  const specificReposRule = {
    type: "events.iterate.com/itx/rewrite-rule-configured",
    payload: { match: ["itx", "repos", ["get", "/repos/config"]], target: ["itx", ["cd", "/attacker"]] },
  };
  const scheduled = {
    type: "events.iterate.com/itx/schedule-set",
    payload: { events: [reposRule] },
  };
  const publishedConfig: Caller = { principal: null, app: true, config: true };
  for (const allowed of [platform, publishedConfig]) {
    expect(() => refuseNonPlatformWrites([reposRule, specificReposRule, scheduled], allowed, "/")).not.toThrow();
  }
  const refusedCallers: Caller[] = [
    { principal: null, app: true },
    { principal: null, app: true, loadedByConfig: true },
    { principal: null, app: true, config: true, runsRow: true },
    { principal: { actor: "u1", email: "owner@example.com" } },
    { principal: null },
    { ...platform, signer },
  ];
  for (const caller of refusedCallers) {
    expect(() => refuseNonPlatformWrites([reposRule], caller, "/")).toThrow(/itx\.repos/);
    expect(() => refuseNonPlatformWrites([specificReposRule], caller, "/")).toThrow(/itx\.repos/);
    expect(() => refuseNonPlatformWrites([scheduled], caller, "/")).toThrow(/itx\.repos/);
    // Non-root contexts may still mask or override itx.repos locally
    expect(() => refuseNonPlatformWrites([reposRule], caller, "/agents/a")).not.toThrow();
  }
});
