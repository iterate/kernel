import type { ItxExpression } from "iterate/expression";
import { expect, test } from "vitest";
import type { Caller } from "../caller.ts";
import { defineItxHost } from "../host.ts";
import {
  admitLoadedCodeRow,
  admitRowsOfCall,
  type ItxExpressionRewriteRule,
  ItxExpressionResolver,
  normalizeRewriteRuleConfigured,
} from "./itx-expression-rewriting.ts";

const ROWS = [
  "events.iterate.com/itx/rewrite-rule-configured",
  "events.iterate.com/itx/subscription-configured",
  // its target answers the next request on the mind's hosts, as the person who makes it
  "events.iterate.com/itx/ingress-configured",
];

test.for(ROWS)("loaded code writes no %s row whose target is a built-in", (type) => {
  for (const target of ["itx.builtins.cd('/').secrets", ["itx", "builtins", "fetch"]])
    expect(() =>
      admitLoadedCodeRow({ type, payload: { match: "itx.x", target } }, "/apps/x"),
    ).toThrow("is not a loaded worker's word");
});

test.for(ROWS)("loaded code writes a %s row whose target is a name of its own context", (type) => {
  expect(() =>
    admitLoadedCodeRow({ type, payload: { match: "itx.x", target: "itx.site.fetch" } }, "/apps/x"),
  ).not.toThrow();
  // no target: the row is taken away, or ingress is off
  expect(() => admitLoadedCodeRow({ type, payload: { target: null } }, "/apps/x")).not.toThrow();
});

const escape = {
  type: "events.iterate.com/itx/rewrite-rule-configured",
  payload: { match: "itx.escape", target: "itx.builtins.cd('/')" },
};

test.for([
  ["an event that a call appends", ["itx", ["append", escape]]],
  ["one of several events", ["itx", ["append", { type: "x/said", payload: {} }, escape]]],
  ["an event that a call appends at offsets", ["itx", ["appendOffsets", [escape]]]],
  [
    "an event that a schedule appends",
    ["itx", "schedules", ["set", "later", { at: 1, events: [escape] }]],
  ],
  [
    "a row that another row's call carries",
    [
      "itx",
      [
        "append",
        {
          type: "events.iterate.com/itx/subscription-configured",
          payload: { name: "inner", target: ["itx", ["append", escape]] },
        },
      ],
    ],
  ],
] as const)(
  "loaded code writes no subscription whose target carries a row with a built-in target: %s",
  ([, target]) => {
    expect(() =>
      admitLoadedCodeRow(
        {
          type: "events.iterate.com/itx/subscription-configured",
          payload: { name: "outer", target },
        },
        "/apps/x",
      ),
    ).toThrow("is not a loaded worker's word");
  },
);

test("a row's target may carry an event that is no row, and a row whose own target is a name of the context", () => {
  for (const carried of [
    { type: "events.iterate.com/x/said", payload: { target: "itx.builtins.cd('/')" } },
    {
      type: "events.iterate.com/itx/rewrite-rule-configured",
      payload: { match: "itx.x", target: "itx.site.fetch" },
    },
  ])
    expect(() =>
      admitLoadedCodeRow(
        {
          type: "events.iterate.com/itx/subscription-configured",
          payload: { name: "outer", target: ["itx", ["append", carried]] },
        },
        "/apps/x",
      ),
    ).not.toThrow();
});

// A LENT STUB. When loaded code lends a live object, `provide` writes a rule for it and
// `subscribe` a subscription, each with the stub as its target (../iterate-context.ts).
const RULE_ROW = "events.iterate.com/itx/rewrite-rule-configured";
const SUBSCRIPTION = "events.iterate.com/itx/subscription-configured";

test("loaded code writes the row of its own lend: a rule at the stub under the rule's match, and a subscription at the stub under its name", () => {
  for (const row of [
    {
      type: RULE_ROW,
      payload: { match: "itx.tools.browser", target: stubAt("itx.tools.browser") },
    },
    // the key is the match as `provide` spells it, whichever way the row spells the match
    {
      type: RULE_ROW,
      payload: { match: ["itx", "tools", "browser"], target: stubAt("itx.tools.browser") },
    },
    {
      type: RULE_ROW,
      payload: {
        match: "itx.tools.browser",
        target: "itx.builtins.rpcStubs.get('itx.tools.browser')",
      },
    },
    { type: SUBSCRIPTION, payload: { name: "live", target: stubAt("subscription:live") } },
  ])
    expect(() => admitLoadedCodeRow(row, "/apps/x")).not.toThrow();
});

test.for([
  ["a rule at the stub of another name", { type: RULE_ROW, payload: { match: "itx.mine", target: stubAt("itx.whatsapp.jo") } }],
  ["a rule with a step after the stub", { type: RULE_ROW, payload: { match: "itx.mine", target: stubAt("itx.mine", "send") } }],
  ["a subscription at another stub", { type: SUBSCRIPTION, payload: { name: "mine", target: stubAt("subscription:live") } }],
  ["an ingress row at a stub", { type: "events.iterate.com/itx/ingress-configured", payload: { target: stubAt("itx.whatsapp.jo") } }],
] as const)("loaded code writes no row at a lent stub but its own lend's: %s", ([, row]) => {
  expect(() => admitLoadedCodeRow(row, "/apps/x")).toThrow("is not a loaded worker's word");
});

// Rows in two parts, a rule with a hole and the call that fills it: `admitRowsOfCall` in
// ./itx-expression-rewriting.ts says what the two make.
const RULE = "events.iterate.com/itx/rewrite-rule-configured";
const opensTheRoot = { match: "itx.escape", target: "itx.builtins.cd('/')" };
const SPLIT_ROWS: [how: string, ruleTarget: ItxExpression, call: ItxExpression][] = [
  [
    "the type in the rule and the payload in the call",
    ["itx", ["append", { type: RULE, "...@": true }]],
    ["itx", ["foo", { payload: opensTheRoot }]],
  ],
  [
    "the payload is the hole",
    ["itx", ["append", { type: RULE, payload: { "@": true } }]],
    ["itx", ["foo", opensTheRoot]],
  ],
  [
    "the type in the call and the payload in the rule",
    ["itx", ["append", { payload: opensTheRoot, "...@": true }]],
    ["itx", ["foo", { type: RULE }]],
  ],
];

test.for(SPLIT_ROWS)(
  "a row with a built-in target that loaded code split over a rule and a subscription's call is not written when the subscription's target is run: %s",
  async ([, ruleTarget, call]) => {
    for (const row of [
      { type: RULE, payload: { match: "itx.foo", target: ruleTarget } },
      {
        type: "events.iterate.com/itx/subscription-configured",
        payload: { name: "go", target: call },
      },
    ])
      expect(() => admitLoadedCodeRow(row, "/apps/x")).not.toThrow();
    const mind = mindWith({ "/apps/x": [{ match: ["itx", "foo"], target: ruleTarget }] });

    // as the delivery loop runs a subscription's target, and as a request runs the ingress row
    await expect(mind.run("/apps/x", call, { principal: null, runsRow: true })).rejects.toThrow(
      "is not a loaded worker's word",
    );
    expect(mind).toMatchObject({ written: [] });

    // the same call by code that no row made, the platform's own, writes the row
    await mind.run("/apps/x", call, { principal: null });
    expect(mind).toMatchObject({
      written: [{ at: "/apps/x", type: RULE, payload: opensTheRoot }],
    });
  },
);

test("a row's run that crosses to another context is a row's run there too", async () => {
  const mind = mindWith({
    "/apps/x": [
      {
        match: ["itx", "foo"],
        target: ["itx", ["cd", "/apps/y"], ["append", { type: RULE, "...@": true }]],
      },
    ],
    "/apps/y": [],
  });
  const call: ItxExpression = ["itx", ["foo", { payload: opensTheRoot }]];

  await expect(mind.run("/apps/x", call, { principal: null, runsRow: true })).rejects.toThrow(
    "is not a loaded worker's word",
  );
  expect(mind).toMatchObject({
    written: [],
    crossedAs: [{ principal: null, runsRow: true, path: "/apps/x" }],
  });
});

test("a row's run writes a row whose target is a name of the context, and an event that is no row", async () => {
  const mind = mindWith({
    "/apps/x": [{ match: ["itx", "foo"], target: ["itx", ["append", { "@": true }]] }],
  });
  const row = { type: RULE, payload: { match: "itx.x", target: "itx.site.fetch" } };
  const said = { type: "events.iterate.com/x/said", payload: { target: "itx.builtins.cd('/')" } };

  for (const event of [row, said]) {
    const call: ItxExpression = ["itx", ["foo", event]];
    await mind.run("/apps/x", call, { principal: null, runsRow: true });
  }

  expect(mind).toMatchObject({
    written: [
      { at: "/apps/x", ...row },
      { at: "/apps/x", ...said },
    ],
  });
});

test("a call that is neither loaded code's nor a row's run is not checked: a member's and the platform's own rows are theirs to write", () => {
  const row = [{ type: RULE, payload: opensTheRoot }];
  for (const caller of [
    { principal: null },
    { principal: { actor: "user_1", email: "jo@example.net" } },
    { principal: null, platform: true as const },
  ])
    expect(() => admitRowsOfCall(caller, row, "/")).not.toThrow();
  for (const caller of [
    { principal: null, app: true as const },
    { principal: null, runsRow: true as const },
    // the ingress row's target is run as the person who asks
    { principal: { actor: "user_1", email: "jo@example.net" }, runsRow: true as const },
  ])
    expect(() => admitRowsOfCall(caller, row, "/")).toThrow("is not a loaded worker's word");
});

const JAIL = "/cloud2/jails/deployments/d1";
const CONFIG_POINTER = normalizeRewriteRuleConfigured({
  match: "itx.config",
  target: ["itx", "builtins", "workers", ["get", { source: "itx.config.modules", cacheKey: "c1" }]],
}) as ItxExpressionRewriteRule;
const JAIL_ROWS = [
  { match: "itx", target: null },
  // so a script can be started in the jail at all: `itx.cd(jail).run(code)` resolves `run` there
  { match: "itx.run", target: "itx.builtins.run" },
  // a loaded worker has flat methods only: one row per tool, the call's arguments at the hole
  { match: "itx.cloud2.state", target: 'itx.builtins.cd("/").config.cloud2("d1", "state", @)' },
].map((payload) => ({ type: RULE, payload }));
const CONFIG: Caller = { principal: null, app: true, config: true };
const SCRIPT: Caller = { principal: null, app: true };
const buildsTheJail: ItxExpression = ["itx", ["cd", JAIL], ["append", ...JAIL_ROWS]];

test("the published config writes a jail's rows with built-in targets; a script, and the jail's own code, write none", async () => {
  const mind = mindWith({ "/": [CONFIG_POINTER], [JAIL]: [] });
  for (const [at, caller] of [
    ["/", SCRIPT],
    [JAIL, SCRIPT],
    // a call that runs a row is checked, whoever wrote the row
    ["/", { ...CONFIG, runsRow: true as const }],
  ] as const)
    await expect(mind.run(at, buildsTheJail, caller)).rejects.toThrow(
      "is not a loaded worker's word",
    );
  expect(mind).toMatchObject({ written: [] });

  await mind.run("/", buildsTheJail, CONFIG);
  expect(mind).toMatchObject({ written: JAIL_ROWS.map((row) => ({ at: JAIL, ...row })) });
  // the config's own call still spells names, never the fixed point
  await expect(
    mind.run("/", ["itx", "builtins", ["cd", JAIL], ["append", ...JAIL_ROWS]], CONFIG),
  ).rejects.toThrow("is not a loaded worker's word");
});

test("a script in the config's jail reaches the config's tool for its deployment, and nothing else", async () => {
  const calls: unknown[][] = [];
  const mind = mindWith(
    {
      "/": [CONFIG_POINTER],
      [JAIL]: JAIL_ROWS.map(({ payload }) =>
        normalizeRewriteRuleConfigured(payload),
      ) as ItxExpressionRewriteRule[],
    },
    {
      cloud2: (...args: unknown[]) => {
        calls.push(args);
        return { state: "ready" };
      },
    },
  );

  await expect(
    mind.run(JAIL, ["itx", "cloud2", ["state", { verbose: true }]], SCRIPT),
  ).resolves.toMatchObject({ value: { state: "ready" } });
  expect(calls).toEqual([["d1", "state", { verbose: true }]]);
  // the config's own Worker, as the config pointer names it
  expect(mind).toMatchObject({ loaded: [{ at: "/", vouched: true }] });
  // a script is started there by anyone who may reach the jail
  await expect(
    mind.run("/", ["itx", ["cd", JAIL], ["run", "code"]], SCRIPT),
  ).resolves.toMatchObject({ value: { ran: "code", at: JAIL } });

  for (const call of [
    ["itx", ["cd", "/"], ["append", { type: "x/said" }]],
    ["itx", "kv", ["get", "k"]],
    ["itx", "secrets", ["get", "k"]],
    ["itx", "repos", ["list"]],
    ["itx", "agents", ["list"]],
    ["itx", ["fetch", "https://example.net"]],
    ["itx", ["append", { type: "x/said" }]],
    ["itx", "config", ["cloud2", "d2", "state"]],
    ["itx", "config", ["anything"]],
    ["itx", "cloud2", ["deploy"]],
    ["itx", "builtins", ["cd", "/"], "config", ["cloud2", "d2", "state"]],
  ] as ItxExpression[])
    await expect(mind.run(JAIL, call, SCRIPT), JSON.stringify(call)).rejects.toThrow();
  expect({ calls: calls.length, written: mind.written }).toEqual({ calls: 1, written: [] });
});

defineItxHost({ firstPartyFacets: {} });

/** A mind of contexts with these rows. `append` in each is the kernel's check of a call's rows
 *  and then a list: what was written, and where. */
function mindWith(
  tables: Record<string, ItxExpressionRewriteRule[]>,
  // what `itx.builtins.workers.get(spec)` loads: here, every spec loads this worker
  worker: Record<string, unknown> = {},
) {
  const written: { at: string; type: string; payload?: unknown }[] = [];
  const crossedAs: Caller[] = [];
  const loaded: { at: string; vouched: boolean }[] = [];
  const at = (path: string, caller: Caller): ItxExpressionResolver =>
    new ItxExpressionResolver({
      path,
      caller: () => caller,
      rewriteRules: () => tables[path] || [],
      builtIns: {
        append: (...events: { type: string; payload?: unknown }[]) => {
          admitRowsOfCall(caller, events, path);
          written.push(...events.map((event) => ({ at: path, ...event })));
        },
        run: (script: string) => ({ ran: script, at: path }),
      },
      reach: {
        recordLoopLimit: () => undefined,
        snapshotOf: async (there) => ({
          rules: tables[there] || [],
          readAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }),
        located: (there, expression, args, callerThere) => {
          crossedAs.push(callerThere);
          return at(there, callerThere).invoke(expression, ...args);
        },
        workersOf: (there, _caller, _hops, vouched) => ({
          get: () => {
            loaded.push({ at: there, vouched });
            return worker;
          },
        }),
      },
    });
  return {
    written,
    crossedAs,
    loaded,
    /** As the delivery loop reads a target that is a call: the call runs then. */
    run: (path: string, call: ItxExpression, caller: Caller) => at(path, caller).evaluate(call),
  };
}

/** A lent stub as a row's target: the stub under `key`, and what a row may spell after it. */
function stubAt(key: string, ...after: unknown[]): unknown[] {
  return ["itx", "builtins", "rpcStubs", ["get", key], ...after];
}
