// WHO ASKED, AND WHAT A PERSON'S VIEW MAY CALL (./facet-host.ts `handle`, `#callOn`): the kernel's
// checks over stand-ins for a context's state, with the SDK's own facet shell behind them in Node.
// So each test goes the whole way from the Caller of a call to what the facet's `onBehalfOf()`
// reads. The facets are first-party ones: a loaded class takes the same checks, with its lists
// asked of it.
import { codedError, errorCode } from "iterate/lib";
import { FacetDurableObject, type OnBehalfOf } from "iterate/sdk";
import { walkUnderCause, type RpcSteps } from "../../../lib/src/sdk/call-with-cause.ts";
import { expect, test, vi } from "vitest";
import type { Caller } from "../caller.ts";
import { defineItxHost } from "../host.ts";
import { mintOnBehalfOf } from "../on-behalf-of.ts";
import { FacetHost } from "./facet-host.ts";

const PATH = "/agents/a";
const via = { appPage: "dash.example.com" };
const cause = { chain: "a test", depth: 0 };
const ADA = { actor: "user_1", email: "ada@example.com" };
const BOB = { actor: "user_9", name: "Bob", kind: "guest" as const };
const EVE = { actor: "user_2", name: "eve" };

test("a member's own session is who asked: their principal, grant and page, the call, and the mark of a member", async () => {
  const { call } = context();
  expect(await call(member, "call", ["end"])).toStrictEqual({
    asker: { principal: ADA, grant: "grant:ada", via, call: `${PATH}#call.end`, member: true },
  });
});

test("a person's view is who asked for a person method, as the kernel's Caller names them", async () => {
  const { call } = context();
  // a guest has no mark of a member
  expect(await call(personView(BOB), "call", ["join", "page-1"])).toStrictEqual({
    page: "page-1",
    asker: { principal: BOB, via, call: `${PATH}#call.join`, member: undefined },
  });
  // a member who opened the view: the view marks them on the Caller
  const adasView = {
    ...personView(ADA),
    onBehalfOf: { principal: ADA, via, member: true as const },
  };
  expect(await call(adasView, "call", ["join", "page-2"])).toStrictEqual({
    page: "page-2",
    asker: { principal: ADA, via, call: `${PATH}#call.join`, member: true },
  });
});

// The replay fact: loaded code hands its cause back, and a token on it may be one it kept from
// another person's call. The reader never reads the cause.
test("a call that came through loaded code names nobody, though its cause holds a person's valid token", async () => {
  const { call } = context();
  const token = await mintOnBehalfOf(
    { principal: ADA, call: `${PATH}#call.end` },
    "signing-secret",
    Date.now(),
  );
  const tokenOnTheCause = { ...cause, onBehalfOf: token };
  for (const caller of [
    { principal: null, app: true as const, cause: tokenOnTheCause },
    // a first-party facet's own onward call: the platform's loopback, which names a path
    { principal: null, path: PATH, cause: tokenOnTheCause },
  ])
    expect(await call(caller, "call", ["end"])).toEqual({ asker: undefined });
});

// The context hands a facet who asked as the third argument of its `callWithCause`. No caller's
// expression reaches that method: it is on no list (and the SDK's walk refuses the name as a step,
// for a class that lists it: core/lib/src/sdk/index.test.ts).
test("no caller reaches a facet's callWithCause, so none hands it an asker of its choosing", async () => {
  const { call } = context();
  const forged = { principal: ADA, call: `${PATH}#call.end` };
  for (const caller of [member, { principal: null, app: true as const, cause }, personView(BOB)]) {
    const refused = await call(caller, "call", ["callWithCause", cause, [["end"]], forged]).catch(
      (error) => error,
    );
    expect(errorCode(refused)).toBe("FORBIDDEN");
    expect(String(refused)).toMatch(/(platform-internal hook|does not offer a person view|not offered to a person|one method call alone)/);
  }
  expect(reached).toEqual([]);
});

test("two people's calls inside one method at once each read their own asker, and code outside a call reads nobody", async () => {
  const { call, facet } = context();
  let goOn = () => {};
  joinMayGoOn = new Promise((resolve) => (goOn = resolve));
  const bobs = call(personView(BOB), "call", ["join", "bobs-page"]);
  const eves = call(personView(EVE), "call", ["join", "eves-page"]);
  await vi.waitFor(() => expect(reached).toEqual(["join bobs-page", "join eves-page"]));
  goOn();
  expect(await Promise.all([bobs, eves])).toMatchObject([
    { page: "bobs-page", asker: { principal: BOB } },
    { page: "eves-page", asker: { principal: EVE } },
  ]);
  expect((facet("call") as Call).outsideACall()).toBeUndefined();
});

test.for<{ name: string; facet: string; steps: (string | unknown[])[]; refusal: RegExp }>([
  {
    name: "a method that the class does not offer in forPerson()",
    facet: "call",
    steps: [["end"]],
    refusal: /"end" is not offered to a person/,
  },
  {
    name: "a method of a first-party facet",
    facet: "notes",
    steps: [["add"]],
    refusal: /does not offer a person view/,
  },
  {
    // the view reads a snapshot by its text form; as an expression it is a person's call
    name: "a snapshot by expression on a first-party facet",
    facet: "notes",
    steps: [["snapshot"]],
    refusal: /does not offer a person view/,
  },
  {
    name: "a step past a person method",
    facet: "call",
    steps: [["join", "page-1"], "asker"],
    refusal: /one method call alone/,
  },
  {
    name: "a property, which is no call",
    facet: "call",
    steps: ["limits"],
    refusal: /one method call alone/,
  },
  {
    name: "fetch on a person view",
    facet: "call",
    steps: [["fetch", "https://example.com/"]],
    refusal: /one method call alone/,
  },
  {
    name: "the core reduce's facet-shaped address",
    facet: "core",
    steps: [["snapshot"]],
    refusal: /does not offer a person view/,
  },
])("a person's view is refused $name, in words, before the facet's code runs", async (row) => {
  const { call } = context();
  const refused = await call(personView(BOB), row.facet, ...row.steps).catch((error) => error);
  expect(errorCode(refused)).toBe("FORBIDDEN");
  expect(String(refused)).toMatch(row.refusal);
  expect(reached).toEqual([]);
});

// There was a count by person and minute here until 4 Dec 2026 (./facet-public-methods.ts).
test("a person's calls of a person method are not counted: a guest calls as often as a member does", async () => {
  using _clock = clockAt(60_000 * 1_000);
  const { call } = context();
  for (let n = 0; n < 1_500; n++)
    await expect(call(personView(BOB), "call", ["join", `page-${n}`])).resolves.toBeDefined();
  // and a function of the guest's page among the arguments reaches the facet's method as it is
  const toThePage = () => {};
  expect(await call(personView(BOB), "call", ["join", toThePage])).toMatchObject({
    page: toThePage,
  });
});

test("a new version's deletion takes every facet that ran, and its rows", async () => {
  const { call, host, kv, facet } = context();
  await call(member, "notes", ["add"]);
  expect([...kv.keys()]).toContain("facet-ran:notes");

  host.deleteEveryFacet();

  expect({ facet: facet("notes"), rows: [...kv.keys()] }).toEqual({ facet: undefined, rows: [] });
});

test("a new version's deletion takes a facet this incarnation never started, from each kind of row alone, and the claims it held in memory", () => {
  const { host, kv, deleted } = context({
    "facet-ran:loaded": true,
    "facet:loaded": { source: "export default {}", className: "Loaded" },
    "facet:loaded:restarts": 1,
    "facet-claim:notes": { at: 1_000 },
    "facet-claim-failures:call": 2,
  });
  expect(host.deadlines()).toEqual([{ name: "notes", at: 1_000 }]);

  const names = host.deleteEveryFacet();

  expect({
    names: names.sort(),
    deleted: deleted.sort(),
    rows: [...kv.keys()],
    deadlines: host.deadlines(),
  }).toEqual({
    names: ["call", "loaded", "notes"],
    deleted: ["call", "loaded", "notes"],
    rows: [],
    deadlines: [],
  });
});

test("a claim under the core reduce's name is no facet: the deletion takes its rows and deletes no facet", () => {
  const { host, kv, deleted } = context({
    "facet-claim:core": { at: 1_000 },
    "facet-claim-failures:core": 1,
  });

  const names = host.deleteEveryFacet();

  expect({ names, deleted, rows: [...kv.keys()], deadlines: host.deadlines() }).toEqual({
    names: [],
    deleted: [],
    rows: [],
    deadlines: [],
  });
});

test("a first-party facet that ran is named as one a new version would leave behind", async () => {
  const { call, host } = context();
  expect(host.firstPartyFacetsHosted()).toEqual([]);
  await call(member, "notes", ["add"]);
  expect(host.firstPartyFacetsHosted()).toEqual(["notes"]);
});

test("a first-party facet known only by its claim, or only by a row that hosts it, is named too", () => {
  const { host } = context(
    { "facet-claim:notes": { at: 1_000 } },
    {
      calls: { hostedFacet: { name: "notes", className: "Notes" } },
    },
  );
  expect(host.firstPartyFacetsHosted().sort()).toEqual(["notes"]);
});

/** A context's facet host over stand-ins: storage in a Map, and facets made from `classes`.
 *  What the facets recorded for an earlier test is forgotten. */
// What a reader that got `NO_FACET` waits for (iterate/client `connectLiveState`).
test("a row that hosts a facet says facet-hosted once after the turn, as an ephemeral event; a row that hosts none says nothing", async () => {
  const { host, appended } = context(
    {},
    { "hosts-notes": { hostedFacet: { name: "notes" } }, plain: {} },
  );
  const configured = (name: string) => ({
    type: "events.iterate.com/itx/subscription-configured",
    payload: { name, target: "itx.facets.get('notes')" },
  });
  host.refreshFacetStartupMemosFromHostingConfigurations([
    configured("hosts-notes"),
    configured("plain"),
    configured("hosts-notes"),
  ] as never);
  expect(appended).toEqual([]); // after the turn, when the row is committed
  await Promise.resolve();
  expect(appended).toEqual([
    { type: "events.iterate.com/itx/facet-hosted", ephemeral: true, payload: { name: "notes" } },
  ]);
});

// A BIRTH STARTS EVERY FACET THAT RAN, WHATEVER WOKE THE CONTEXT (`startFacetsTheLastIncarnationRan`):
// a facet stopped after writes resets its context's next commit unless started first. A start
// refused for the facet's code is no guard, and was a failed start at every wake for good (4 Dec
// 2026: one describe pass over ~450 old contexts tripped a kernel round with 800 of them).
test("a birth whose start of a facet is refused for its code starts it at no later birth; a facet that starts is started at each", async () => {
  const rows = {
    "facet-ran:call": true,
    "facet:call": { source: { "worker.js": "export class Call {}" }, className: "Call" },
    "facet-ran:instance": true,
    "facet:instance": {
      source: ["itx", ["cd", "/"], "config"],
      mainModule: "apps/cloudflare-simulator/backend.ts",
      className: "CloudflareSimulatorInstanceDurableObject",
    },
  };
  const first = context(rows);
  const { startMs } = await first.host.startFacetsTheLastIncarnationRan();
  expect({ started: first.started, rows: [...first.kv.keys()].filter(ran) }).toEqual({
    started: ["call"],
    rows: ["facet-ran:call"],
  });
  // each start of the birth is timed, the refused one too: the wake's log line names the slowest
  expect([...startMs.keys()].sort()).toEqual(["call", "instance"]);

  const next = context(Object.fromEntries(first.kv));
  await next.host.startFacetsTheLastIncarnationRan();
  expect({ started: next.started, namedWorkerReads: next.namedWorkerReads }).toEqual({
    started: ["call"],
    namedWorkerReads: 0,
  });
  // the facet and its storage stay: a new version's deletion still finds it by its spec row
  expect(next.host.deleteEveryFacet().sort()).toEqual(["call", "instance"]);
});

test("a call of a facet whose code is refused leaves no row for the next birth to start it by", async () => {
  const first = context({
    "facet:instance": {
      source: ["itx", ["cd", "/"], "config"],
      mainModule: "apps/cloudflare-simulator/backend.ts",
      className: "CloudflareSimulatorInstanceDurableObject",
    },
  });
  await expect(first.call(member, "instance", ["revive"])).rejects.toThrow("publishes no module");
  expect([...first.kv.keys()].filter(ran)).toEqual([]);

  const next = context(Object.fromEntries(first.kv));
  await next.host.startFacetsTheLastIncarnationRan();
  expect(next.namedWorkerReads).toBe(0);
});

test("a birth whose start of a facet fails for another reason starts it again at the next birth", async () => {
  const rows = {
    "facet-ran:flaky": true,
    "facet:flaky": {
      source: ["itx", ["cd", "/"], "config"],
      mainModule: "config/flaky.ts",
      className: "Flaky",
    },
  };
  const first = context(rows, {}, { namedWorkerFails: new Error("network connection lost") });
  await first.host.startFacetsTheLastIncarnationRan();
  expect([...first.kv.keys()].filter(ran)).toEqual(["facet-ran:flaky"]);
});

const ran = (key: string) => key.startsWith("facet-ran:");

function context(
  rows: Record<string, unknown> = {},
  subscriptions: Record<string, object> = {},
  { namedWorkerFails }: { namedWorkerFails?: Error } = {},
) {
  reached.length = 0;
  joinMayGoOn = Promise.resolve();
  let caller: Caller = { principal: null };
  const kv = new Map<string, unknown>(
    Object.entries(
      Object.keys(rows).length === 0
        ? { "facet:call": { source: { "worker.js": "export class Call {}" }, className: "Call" } }
        : rows,
    ),
  );
  const deleted: string[] = [];
  const facets = new Map<string, object>();
  const started: string[] = [];
  const appended: unknown[] = [];
  let namedWorkerReads = 0;
  const ctx = {
    storage: {
      kv: {
        get: (key: string) => kv.get(key),
        put: (key: string, value: unknown) => void kv.set(key, value),
        delete: (key: string) => kv.delete(key),
        list: ({ prefix }: { prefix: string }) => [...kv].filter(([key]) => key.startsWith(prefix)),
      },
    },
    // what the runtime mints a class with stands in as the class's own maker
    exports: Object.fromEntries(
      Object.entries(classes).map(([className, make]) => [className, () => make]),
    ),
    facets: {
      get: (name: string, start: () => { class: () => object }) => {
        if (!facets.has(name)) {
          started.push(name);
          facets.set(name, start().class());
        }
        return facets.get(name);
      },
      delete: (name: string) => {
        deleted.push(name);
        facets.delete(name);
      },
    },
    blockConcurrencyWhile: (work: () => Promise<unknown>) => work(),
  };
  const host = new FacetHost({
    ctx,
    deployId: "deploy-1",
    iterateContextName: "context-a",
    path: PATH,
    itxEntrypoint: () => ({}) as Fetcher,
    stream: {
      coreReducedState: { subscriptions },
      append: (...events: unknown[]) => void appended.push(...events),
    },
    resolveItxExpression: () => [{ name: "notes" }],
    // the published config, which no longer has the cloudflare simulator's module
    namedWorker: async () => {
      namedWorkerReads++;
      if (namedWorkerFails) throw namedWorkerFails;
      return {
        vouched: true,
        spec: {
          source: ["itx", "config", ["modules", {}]],
          mainModule: "config/worker.ts",
          manifest: {
            generation: 1,
            modules: { "config/worker.ts": { identity: "entry", classes: [] } },
          },
        },
      };
    },
    reconcileAlarm: () => {},
    loadedFacetMaterialized: () => {},
    deliveriesQueuedFor: async () => {},
    cause: () => caller.cause,
    caller: () => caller,
    causeOfCall: () => caller.cause,
  } as unknown as ConstructorParameters<typeof FacetHost>[0]);
  return {
    started,
    appended,
    get namedWorkerReads() {
      return namedWorkerReads;
    },
    host,
    kv,
    deleted,
    facet: (name: string) => facets.get(name),
    /** One call by itx expression, as `as` makes it. The host reads the caller as the call
     *  starts. Async, as the walk that reaches a handle is: a refusal is a rejection. */
    call: async (as: Caller, facet: string, ...steps: (string | unknown[])[]) => {
      caller = as;
      // the cast: a test's steps are an expression's, with arguments of any kind
      return host.handle(facet).invoke(steps as never);
    },
  };
}

/** A member's own session, as the boundary stamps it. */
const member: Caller = { principal: ADA, grant: "grant:ada", via, cause };
/** A person's view, as person-context.ts builds the Caller of a person method's call. */
const personView = (principal: OnBehalfOf["principal"]): Caller => ({
  principal: null,
  cause,
  onBehalfOf: { principal, via },
});

/** Each `join` waits here, so two calls can be inside the method at once. */
let joinMayGoOn = Promise.resolve();
/** Every call that reached a facet's own code. */
const reached: string[] = [];

class Call extends FacetDurableObject {
  limits = { seats: 4 };
  forPerson() {
    return { join: (page: string) => this.join(page) };
  }
  async join(page: string) {
    reached.push(`join ${page}`);
    await joinMayGoOn;
    return { page, asker: this.onBehalfOf() };
  }
  end() {
    reached.push("end");
    return { asker: this.onBehalfOf() };
  }
  /** What code of the facet reads when no call is running. */
  outsideACall() {
    return this.onBehalfOf();
  }
  async callAsPerson(c: unknown, asked: OnBehalfOf, steps: RpcSteps) {
    const view = this.forPerson();
    try {
      return await walkUnderCause(view, c, steps, undefined, asked);
    } catch (error) {
      if (errorCode(error) === "NOT_A_METHOD") {
        const [step] = steps;
        const m = Array.isArray(step) ? step[0] : String(step);
        throw codedError("FORBIDDEN", `facet "call": ${JSON.stringify(m)} is not offered to a person`);
      }
      throw error;
    }
  }
  open() {}
  openAndCall(
    _itx: unknown,
    _root: unknown,
    c: unknown,
    steps: RpcSteps,
    asked?: OnBehalfOf,
  ) {
    return this.callWithCause(c, steps, asked);
  }
  openAndCallAsPerson(
    _itx: unknown,
    _root: unknown,
    c: unknown,
    asked: OnBehalfOf,
    steps: RpcSteps,
  ) {
    return this.callAsPerson(c, asked, steps);
  }
}

class Notes extends FacetDurableObject {
  add() {
    reached.push("add");
  }
  snapshot() {
    reached.push("snapshot");
  }
}

const classes: Record<string, () => object> = {
  Call: () => new Call({} as never, {} as never),
  Notes: () => new Notes({} as never, {} as never),
};
defineItxHost({
  firstPartyFacets: {
    notes: { className: "Notes" },
  },
  loader: {
    prepareConfinedWorker: async () => ({
      loaderId: "test-call-loader",
      load: () =>
        ({
          getDurableObjectClass: () => classes.Call,
        }) as never,
      retire: () => {},
    }),
  },
});

/** The clock held at `now` until the test ends. */
function clockAt(now: number): Disposable {
  vi.useFakeTimers({ now });
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}
