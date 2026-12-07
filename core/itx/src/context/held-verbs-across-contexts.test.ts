import { actOfText, actText, type ActRule, type GateAnswer } from "iterate/acts";
import { print, type ItxExpression } from "iterate/expression";
import { expect, test } from "vitest";
import type { Caller } from "../caller.ts";
import { defineItxHost } from "../host.ts";
import {
  type ItxExpressionRewriteRule,
  ItxExpressionResolver,
} from "./itx-expression-rewriting.ts";

test("a rule for a verb whose row crosses to another context holds the call where it is walked, and the act says that the root read its name", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);

  await expect(mind.at("/").invoke("itx.agents.delete", "/agents/one")).rejects.toThrow(
    "itx.agents.delete: a member rejected this call: not this one",
  );
  // a verb beside it, which no rule names, runs
  await mind.at("/").invoke("itx.agents.list()");

  expect({ ran: mind.ran, held: mind.held() }).toEqual({
    ran: ["/agents: list"],
    held: [
      {
        act: "itx.agents.delete",
        args: ["/agents/one"],
        at: "/",
        resolved: expect.any(String),
        from: "/",
      },
    ],
  });
});

test("the facet's own name, with no spec, is the same verb to the root's rule", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);

  await expect(
    mind
      .at("/")
      .invoke(["itx", ["cd", "/agents"], "facets", ["get", "agents"], ["delete", "/agents/one"]]),
  ).rejects.toThrow("itx.agents.delete: a member rejected this call");

  expect({ ran: mind.ran, held: mind.held() }).toMatchObject({
    ran: [],
    held: [{ act: "itx.agents.delete", args: ["/agents/one"], at: "/" }],
  });
});

test("a name of the context's own table is read there, and the act says so", async () => {
  const mind = mindWith([{ verb: "itx.own.delete" }]);

  await expect(mind.at("/agents").invoke("itx.own.delete", "/agents/one")).rejects.toThrow(
    "rejected this call",
  );

  expect({ ran: mind.ran, held: mind.held() }).toMatchObject({
    ran: [],
    held: [{ act: "itx.own.delete", at: "/agents", from: "/agents" }],
  });
});

test("a rule with exceptConfig leaves the published config's own call free, across contexts too, and holds loaded code's", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete", exceptConfig: true }]);

  await mind
    .at("/", { principal: null, app: true, config: true })
    .invoke("itx.agents.delete", "/agents/one");
  await expect(
    mind.at("/", { principal: null, app: true }).invoke("itx.agents.delete", "/agents/two"),
  ).rejects.toThrow("itx.agents.delete: a member rejected this call");

  expect({ ran: mind.ran, held: mind.held() }).toMatchObject({
    ran: ["/agents: delete /agents/one"],
    held: [{ act: "itx.agents.delete", args: ["/agents/two"] }],
  });
});

test("a rule for a verb of the host's own root holds a script's call of it, and leaves the config's free when it says so", async () => {
  const mind = mindWith([{ verb: "itx.vault.set", exceptConfig: true }]);

  await expect(
    mind.at("/", { principal: null, app: true }).invoke("itx.vault.set", "a"),
  ).rejects.toThrow("itx.vault.set: a member rejected this call");
  await expect(
    mind.at("/", { principal: null, path: "/agents/one" }).invoke("itx.builtins.vault.set", "b"),
  ).rejects.toThrow("itx.vault.set: a member rejected this call");
  await mind.at("/", { principal: null, app: true, config: true }).invoke("itx.vault.set", "c");
  await expect(
    mind
      .at("/", { principal: null, app: true, config: true, runsRow: true })
      .invoke("itx.vault.set", "d"),
  ).rejects.toThrow("itx.vault.set: a member rejected this call");
  await mind
    .at("/", { principal: null, app: true, loadedByConfig: true })
    .invoke("itx.vault.set", "e");
  await expect(
    mind
      .at("/", { principal: null, app: true, loadedByConfig: true, runsRow: true })
      .invoke("itx.vault.set", "f"),
  ).rejects.toThrow("itx.vault.set: a member rejected this call");

  expect(mind.ran).toEqual(["/: set c", "/: set e"]);
});

test("a secret's value in a held call is its fingerprint in the act's text, and the call that waits is done with the value", async () => {
  const mind = mindWith([{ verb: "itx.vault.*" }]);
  mind.gate.answer = () => ({ state: "go", digest: "d", facts: [] });

  await mind.at("/").invoke("itx.vault.keep", "a", { token: "s3cret", note: "n" });
  await mind.at("/").invoke("itx.vault.keep", "a", { token: "s3cret", note: "n" });
  await mind.at("/").invoke("itx.vault.keep", "a", { token: "other", note: "n" });

  const texts = mind.asked.map((ask) => ask.text);
  expect({
    ran: mind.ran,
    shown: texts.some((text) => text.includes("s3cret")),
    held: mind.held()[0],
    asks: texts.length,
    sameValueSameText: texts[0] === texts[1],
    otherValueOtherText: texts[0] !== texts[2],
  }).toEqual({
    ran: ["/: keep a s3cret", "/: keep a s3cret", "/: keep a other"],
    shown: false,
    held: {
      act: "itx.vault.keep",
      args: [
        "a",
        { token: expect.stringMatching(/^withheld secret, sha256:[0-9a-f]{64}$/), note: "n" },
      ],
      at: "/",
      resolved: expect.any(String),
      withheld: true,
      from: "/",
    },
    asks: 3,
    sameValueSameText: true,
    otherValueOtherText: true,
  });
});

test("a held call with a secret's value that nobody approved while it waited says to call it again", async () => {
  const mind = mindWith([{ verb: "itx.vault.keep" }]);
  mind.gate.answer = () => ({ state: "waiting", digest: "d", facts: [] });

  await expect(mind.at("/").invoke("itx.vault.keep", "a", { token: "s3cret" })).rejects.toThrow(
    "It carries a secret's value, which is not kept: it is done only while its caller waits, so call it again.",
  );
  expect(mind.ran).toEqual([]);
});

test("a rule without exceptConfig holds both the published config and a worker it loaded", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);

  for (const caller of [
    { principal: null, app: true as const, config: true as const },
    { principal: null, app: true as const, loadedByConfig: true as const },
  ])
    await expect(mind.at("/", caller).invoke("itx.agents.delete", "/agents/one")).rejects.toThrow(
      "itx.agents.delete: a member rejected this call",
    );
  expect(mind.ran).toEqual([]);
});

test("a late approval calls the name at the context that read it: the act's own text runs once there, and another text does not", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  await mind
    .at("/")
    .invoke("itx.agents.delete", "/agents/one")
    .catch(() => undefined);
  const text = mind.asked[0]!.text;
  const approved = (approvedAct: string) =>
    mind
      .at("/", { principal: null, path: "/agents/web/caller" })
      .invokeApproved(approvedAct, "itx.agents.delete", ["/agents/one"]);

  await approved(text);
  await expect(
    approved(actText({ act: "itx.agents.delete", args: ["/agents/two"], at: "/" })),
  ).rejects.toThrow("changed while it waited for a member's approval");

  expect({ ran: mind.ran, asks: mind.asked.length }).toEqual({
    ran: ["/agents: delete /agents/one"],
    asks: 1,
  });
});

test("a call by the facet's own name is the same act as a call by the root's name, so its late approval, which calls the act's name, runs", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  const refused = (call: Promise<unknown>) => call.catch(() => undefined);
  await refused(
    mind
      .at("/")
      .invoke(["itx", ["cd", "/agents"], "facets", ["get", "agents"], ["delete", "/agents/one"]]),
  );
  await refused(mind.at("/").invoke("itx.agents.delete", "/agents/one"));
  const [byTheFacetsName, byTheRootsName] = mind.asked.map((ask) => ask.text);

  await mind.at("/").invokeApproved(byTheFacetsName!, "itx.agents.delete", ["/agents/one"]);

  expect({ same: byTheFacetsName === byTheRootsName, ran: mind.ran }).toEqual({
    same: true,
    ran: ["/agents: delete /agents/one"],
  });
});

test("a call by the stub's own invoke is the same act as a call by the lent name, so its late approval runs", async () => {
  const mind = mindWith([{ verb: "itx.bridge.send" }]);
  await mind
    .at("/")
    .invoke(["itx", "rpcStubs", ["get", "k"], ["invoke", [["send", "jo"]]]])
    .catch(() => undefined);
  const text = mind.asked[0]!.text;

  await mind.at("/").invokeApproved(text, "itx.bridge.send", ["jo"]);

  expect({ held: mind.held(), ran: mind.ran }).toMatchObject({
    held: [{ act: "itx.bridge.send", args: ["jo"], at: "/" }],
    ran: ["/: send jo"],
  });
});

// Why the walk refuses these: ./dispatch.ts `FUNCTION_PROTOTYPE_CALLS`.
test.for([
  { name: "call", found: ["get", ["call", null, "k"]] },
  { name: "apply", found: ["get", ["apply", null, ["k"]]] },
  { name: "bind", found: ["get", ["bind", null, "k"], [""]] },
] satisfies { name: string; found: ItxExpression }[])(
  "a held verb's finder reached through the function's own $name runs nothing",
  async ({ found }) => {
    const mind = mindWith([{ verb: "itx.bridge.send" }]);

    await expect(
      mind.at("/").invoke(["itx", "rpcStubs", ...found, ["send", "jo"]]),
    ).rejects.toMatchObject({ code: "NOT_A_METHOD" });
    expect(mind).toMatchObject({ ran: [] });
  },
);

test.for([
  { verb: "itx.shout", given: "jo", ran: "/: send loud jo" },
  { verb: "itx.tag", given: { name: "eyes" }, ran: '/: send {"name":"eyes","kind":"tag"}' },
])(
  "a held call of $verb, whose row pins part of the call, is held with what its caller gave, and its late approval runs that call",
  async ({ verb, given, ran }) => {
    const mind = mindWith([{ verb }]);
    await mind
      .at("/")
      .invoke(verb, given)
      .catch(() => undefined);
    expect({ held: mind.held(), ran: mind.ran }).toEqual({
      held: [expect.objectContaining({ act: verb, args: [given] })],
      ran: [],
    });
    await mind.at("/").invokeApproved(mind.asked[0]!.text, verb, [given]);
    expect(mind).toMatchObject({ ran: [ran] });
  },
);

test("a rule on a name whose row fills in the call's arguments holds the call, and its late approval runs it once", async () => {
  const mind = mindWith([{ verb: "itx.say" }]);
  await mind
    .at("/")
    .invoke("itx.say", "jo")
    .catch(() => undefined);
  // held, by the name the member wrote, with the arguments the call gave: nothing ran
  expect({ held: mind.held(), ran: mind.ran }).toEqual({
    held: [expect.objectContaining({ act: "itx.say", args: ["jo"] })],
    ran: [],
  });
  // the same function by the bridge's own name is the same call, and is held too
  await mind
    .at("/")
    .invoke(["itx", "rpcStubs", ["get", "k"], ["send", "jo"]])
    .catch(() => undefined);
  expect({ asks: mind.asked.length, ran: mind.ran }).toEqual({ asks: 2, ran: [] });
  await mind.at("/").invokeApproved(mind.asked[0]!.text, "itx.say", ["jo"]);
  expect(mind).toMatchObject({ ran: ["/: send jo"] });
});

test("an approved text for a call that no rule holds now is refused: the member read a call that a rule held", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  await mind
    .at("/")
    .invoke("itx.agents.delete", "/agents/one")
    .catch(() => undefined);
  const text = mind.asked[0]!.text;

  mind.gate.rules = [];

  await expect(
    mind.at("/").invokeApproved(text, "itx.agents.delete", ["/agents/one"]),
  ).rejects.toThrow("itx.agents.delete changed while it waited for a member's approval");
  expect(mind).toMatchObject({ ran: [] });
});

test.for(["the same context", "another context, where the call is sent on"] as const)(
  "a call whose name goes, while it waits, to a function of %s that no rule holds is not run when the member approves",
  async (where) => {
    // the rule names the bridge: it holds the bridge's verbs and no other function
    const mind = mindWith([{ verb: "itx.bridge" }]);
    const target: ItxExpressionRewriteRule["target"] =
      where === "the same context"
        ? ["itx", "facets", ["get", "agents", spec], "list"]
        : ["itx", "agents", "list"];
    mind.gate.answer = () => {
      // while the call waits, a row for the verb's own name sends it elsewhere; then the member's yes
      mind.rows["/"]!.push({ match: ["itx", "bridge", "send"], target });
      return { state: "go", digest: "d", facts: [] };
    };

    await expect(mind.at("/").invoke("itx.bridge.send", "jo")).rejects.toThrow(
      "itx.bridge.send changed while it waited for a member's approval",
    );
    expect(mind).toMatchObject({ ran: [] });
  },
);

test("an act that loaded code asked for says so, and its late approval runs as loaded code or not at all", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  const loadedCode = { principal: null, app: true } as const;
  await mind
    .at("/", loadedCode)
    .invoke("itx.agents.delete", "/agents/one")
    .catch(() => undefined);
  const text = mind.asked[0]!.text;
  const approved = (caller: Caller) =>
    mind.at("/", caller).invokeApproved(text, "itx.agents.delete", ["/agents/one"]);

  await expect(approved({ principal: null })).rejects.toThrow(
    "changed while it waited for a member's approval",
  );
  await approved(loadedCode);

  expect({ held: mind.held(), ran: mind.ran }).toMatchObject({
    held: [{ act: "itx.agents.delete", at: "/", byLoadedCode: true }],
    ran: ["/agents: delete /agents/one"],
  });
});

test("an act that a stored row's run asked for says so, and its late approval runs as a row's run or not at all", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  // as the ingress row's target is run for a request: the person who asks, and the mark
  const rowsRun = { principal: null, runsRow: true } as const;
  await mind
    .at("/", rowsRun)
    .invoke("itx.agents.delete", "/agents/one")
    .catch(() => undefined);
  const text = mind.asked[0]!.text;
  const approved = (caller: Caller) =>
    mind.at("/", caller).invokeApproved(text, "itx.agents.delete", ["/agents/one"]);

  // without the mark the call is another act: what it writes would not be checked
  await expect(approved({ principal: null })).rejects.toThrow(
    "changed while it waited for a member's approval",
  );
  await approved(rowsRun);

  expect({ held: mind.held(), ran: mind.ran }).toMatchObject({
    held: [{ act: "itx.agents.delete", at: "/", byRow: true }],
    ran: ["/agents: delete /agents/one"],
  });
});

test("a rule holds the rows under its name, where no row is at the name itself", async () => {
  const mind = mindWith([{ verb: "itx.whatsapp.*" }, { verb: "itx.team.*" }]);
  const rejected = "a member rejected this call";

  // the lend `whatsapp.alice`, by its name and by the stub's own name
  await expect(mind.at("/").invoke("itx.whatsapp.alice.send", "jo")).rejects.toThrow(rejected);
  await expect(
    mind.at("/").invoke(["itx", "rpcStubs", ["get", "itx.whatsapp.alice"], ["send", "jo"]]),
  ).rejects.toThrow(rejected);
  // a row of the root's that sends the call on to `/agents`, where it is walked
  await expect(mind.at("/").invoke("itx.team.agents.delete", "/agents/one")).rejects.toThrow(
    rejected,
  );

  expect({ ran: mind.ran, held: mind.held() }).toMatchObject({
    ran: [],
    held: [
      { act: "itx.whatsapp.alice.send", args: ["jo"], at: "/" },
      { act: "itx.whatsapp.alice.send", args: ["jo"], at: "/" },
      { act: "itx.team.agents.delete", args: ["/agents/one"], at: "/" },
    ],
  });
  // its late approval, which calls the act's name, runs it
  await mind.at("/").invokeApproved(mind.asked[0]!.text, "itx.whatsapp.alice.send", ["jo"]);
  expect(mind).toMatchObject({ ran: ["/: send jo"] });
});

test("a row under a rule's name that is longer than a written expression may be leaves a call of another name free", async () => {
  const mind = mindWith([{ verb: "itx.whatsapp.*" }]);
  mind.rows["/"]!.push({
    match: ["itx", "whatsapp", ["bob", "x".repeat(4096)]],
    target: ["itx", "rpcStubs", ["get", "bob"]],
  });

  await mind.at("/").invoke("itx.agents.list()");

  expect(mind).toMatchObject({ ran: ["/agents: list"] });
});

test("a subscription does not deliver to a verb that a rule holds across contexts, and delivers to the verb beside it", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);

  await expect(mind.at("/").refuseHeldVerb(["itx", "agents", "delete"])).rejects.toThrow(
    "waits for a member's approval when it is called, so a subscription does not deliver to it",
  );
  await expect(mind.at("/").refuseHeldVerb(["itx", "agents", "list"])).resolves.toBeUndefined();
});

test("a gate whose rules cannot be read fails the call and the delivery: no verb runs, and no member is asked", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  mind.gate.unread = new Error("the vault is away");

  await expect(mind.at("/").invoke("itx.agents.delete", "/agents/one")).rejects.toThrow(
    "the vault is away",
  );
  await expect(mind.at("/").refuseHeldVerb(["itx", "agents", "delete"])).rejects.toThrow(
    "the vault is away",
  );
  expect({ ran: mind.ran, asks: mind.asked.length }).toEqual({ ran: [], asks: 0 });
});

// A mind of two contexts. The root's `itx.agents` is a facet of `/agents`, found with a spec: a
// call of it is sent on to `/agents` and walked there, and the table there has no name `itx.agents`.
const spec = { className: "AgentCollection" };
const tables: Record<string, ItxExpressionRewriteRule[]> = {
  "/": [
    {
      match: ["itx", "agents"],
      target: ["itx", ["cd", "/agents"], "facets", ["get", "agents", spec]],
    },
    // a bridge that is lent at the root
    { match: ["itx", "bridge"], target: ["itx", "rpcStubs", ["get", "k"]] },
    // a lend with a dotted name (`iterate provide whatsapp.alice`): no row is at `itx.whatsapp`
    {
      match: ["itx", "whatsapp", "alice"],
      target: ["itx", "rpcStubs", ["get", "itx.whatsapp.alice"]],
    },
    // a name under which a row sends the call on: no row is at `itx.team`
    {
      match: ["itx", "team", "agents"],
      target: ["itx", ["cd", "/agents"], "facets", ["get", "agents", spec]],
    },
    // a name whose row fills in the call: `itx.say(to)` is the bridge's `send(to)`
    { match: ["itx", "say"], target: ["itx", "rpcStubs", ["get", "k"], ["send", { "@": true }]] },
    // rows that pin part of the call: `itx.shout(to)` is `send("loud", to)`, and `itx.tag(fields)`
    // is `send({ kind: "tag", ...fields })`
    {
      match: ["itx", "shout"],
      target: ["itx", "rpcStubs", ["get", "k"], ["send", "loud", { "@": true }]],
    },
    {
      match: ["itx", "tag"],
      target: ["itx", "rpcStubs", ["get", "k"], ["send", { kind: "tag", "...@": true }]],
    },
  ],
  "/agents": [{ match: ["itx", "own"], target: ["itx", "facets", ["get", "agents", spec]] }],
};

type Ask = { text: string; from?: string };
type Gate = { rules: ActRule[]; unread?: Error; asked: Ask[]; answer: (ask: Ask) => GateAnswer };
/** What the one host of this file reads: the gate of the test that runs. */
let now: Gate = { rules: [], asked: [], answer: rejects };
function rejects(): GateAnswer {
  return { state: "rejected", digest: "d", reason: "not this one", by: "a member", facts: [] };
}
defineItxHost({
  firstPartyFacets: {},
  // a root of the host's own, implicit at `/` alone, as the mind Worker's `secrets` is
  roots: {
    vault: {
      description: "a root of the host",
      build: () => undefined,
      secretArgs: { keep: [[1, "token"]] },
    },
  },
  acts: {
    verbRules: async () => {
      if (now.unread) throw now.unread;
      return now.rules;
    },
    ask: async ({ text, from }) => {
      now.asked.push({ text, from });
      return now.answer({ text, from });
    },
  },
});

/** The mind with these approval rules, and a member who rejects each act at once unless the test
 *  gives the gate another answer: a resolver at each context, each context's rows, what its
 *  functions ran, and what the gate was asked. */
function mindWith(rules: ActRule[]) {
  const ran: string[] = [];
  const located: string[] = [];
  const gate: Gate = { rules, asked: [], answer: rejects };
  now = gate;
  const rows = Object.fromEntries(
    Object.entries(tables).map(([path, table]) => [path, [...table]]),
  );
  const at = (path: string, caller: Caller = { principal: null }): ItxExpressionResolver => {
    const collection = {
      list: () => ran.push(`${path}: list`),
      delete: (agent: string) => ran.push(`${path}: delete ${agent}`),
    };
    return new ItxExpressionResolver({
      path,
      caller: () => caller,
      rewriteRules: () => rows[path]!,
      builtIns: {
        facets: { get: () => collection },
        vault: {
          set: (name: string) => ran.push(`${path}: set ${name}`),
          keep: (name: string, value: { token: string }) =>
            ran.push(`${path}: keep ${name} ${value.token}`),
        },
        rpcStubs: {
          get: () => ({
            send: (...sent: unknown[]) =>
              ran.push(
                `${path}: send ${sent.map((one) => (typeof one === "string" ? one : JSON.stringify(one))).join(" ")}`,
              ),
          }),
        },
      },
      reach: {
        recordLoopLimit: () => undefined,
        snapshotOf: async (there) => ({
          rules: rows[there]!,
          readAt: Date.now(),
          expiresAt: Date.now() + 60_000,
        }),
        // as a context's own entry does: an approved text is taken off the caller for that call
        located: (there, expression, args, { approvedAct, ...callerThere }) => {
          located.push(print(expression));
          return approvedAct
            ? at(there, callerThere).invokeApproved(approvedAct, expression, args)
            : at(there, callerThere).invoke(expression, ...args);
        },
        workersOf: () => ({}),
      },
    });
  };
  return {
    at,
    gate,
    rows,
    asked: gate.asked,
    ran,
    located,
    held: () => gate.asked.map(({ text, from }) => ({ ...actOfText(text), from })),
  };
}

test("another context's facets.get(name) is answered as the handle's expression without a call of that context, and its method's call is sent whole", async () => {
  const mind = mindWith([{ verb: "itx.agents.delete" }]);
  const get: ItxExpression = ["itx", ["cd", "/agents"], "facets", ["get", "agents"]];

  expect(await mind.at("/").invoke(get)).toEqual({
    $itxHandleExpression: ["itx", "facets", ["get", "agents"]],
  });
  expect(mind.located).toEqual([]);

  // the method's call goes to the context, where the rule holds it as before
  await expect(mind.at("/").invoke([...get, ["delete", "/agents/one"]])).rejects.toThrow(
    "itx.agents.delete: a member rejected this call",
  );
  await mind.at("/").invoke([...get, ["list"]]);
  expect({ ran: mind.ran, located: mind.located }).toEqual({
    ran: ["/agents: list"],
    located: ["itx.facets.get('agents').delete('/agents/one')", "itx.facets.get('agents').list()"],
  });
});

test("facets.get goes to the context when its table sends the name elsewhere, when a rule holds it, and when it comes with a spec", async () => {
  const get: ItxExpression = ["itx", ["cd", "/agents"], "facets", ["get", "agents"]];

  const rowed = mindWith([]);
  rowed.rows["/agents"]!.push({ match: ["itx", "facets"], target: ["itx", "rpcStubs"] });
  expect(await rowed.at("/").invoke(get)).toHaveProperty("send");

  const held = mindWith([{ verb: "itx.facets.get" }]);
  await expect(held.at("/").invoke(get)).rejects.toThrow("a member rejected this call");

  const withSpec = mindWith([]);
  expect(
    await withSpec.at("/").invoke(["itx", ["cd", "/agents"], "facets", ["get", "agents", spec]]),
  ).toHaveProperty("list");

  expect([rowed, held, withSpec].map((mind) => mind.located)).toEqual([
    ["itx.facets.get('agents')"],
    ["itx.facets.get('agents')"],
    ["itx.facets.get('agents',{className:'AgentCollection'})"],
  ]);
});
