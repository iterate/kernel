// sdk/loaded-worker.test.ts — the platform's host of a loaded module, on the `cloudflare:workers`
// shim's base classes.
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { expect, test } from "vitest";
import { currentCause } from "../cause.ts";
import { ITERATE_CAUSE_HEADER, PERSON_METHOD_MAX_CHARS } from "../lib.ts";
import type { StatelessCapabilities } from "./index.ts";
import { hosts } from "./loaded-worker.ts";

test("a method runs under its call's cause, `using getItx()` releases, and no caller reaches a capability", async () => {
  const log: unknown[] = [];
  const itx = {
    get: (cause: unknown) => {
      log.push({ get: cause });
      return { append: () => log.push("append"), [Symbol.dispose]: () => log.push("dispose") };
    },
  };
  const host = statelessOf({ default: Plain }, itx);
  expect(Object.keys(WorkerEntrypoint.prototype)).toEqual([]);
  const cause = { chain: "a test's chain", depth: 1 };
  expect(await host.callWithCause(cause, [["act"]])).toBe(cause);
  expect(log).toEqual([{ get: cause }, "append", "dispose"]);
  for (const name of ["callWithCause", "getItx", "capabilities"])
    await expect(host.callWithCause(cause, [[name]])).rejects.toMatchObject({
      code: "NOT_A_METHOD",
    });
});

test("code outside any call runs under the newest cause its isolate saw, parent and all, never what only a call needs", async () => {
  const host = statelessOf({ default: Plain }, { get: () => ({ append() {}, [Symbol.dispose]() {} }) });
  const cause = { chain: "a test's chain", depth: 2, parent: "/x@4", hops: 3, writeKey: "k" };
  await host.callWithCause(cause, [["act"]]);
  expect(currentCause()).toEqual({ chain: "a test's chain", depth: 2, parent: "/x@4" });
});

test("a request's fetch leaves no newest cause behind, the mind's own deep one as a visitor's", async () => {
  const itx = { get: () => ({ append() {}, [Symbol.dispose]() {} }) };
  const plain = statelessOf({ default: Plain }, itx);
  const app = statelessOf(
    { default: () => ({ fetch: () => new Response(JSON.stringify(currentCause())) }) },
    itx,
  );
  const deep = { chain: "an own chain", depth: 17, at: 1 };
  const own = new Request("https://app.example.org/", {
    headers: { [ITERATE_CAUSE_HEADER]: JSON.stringify(deep) },
  });
  await plain.callWithCause({ chain: "a call's chain", depth: 2 }, [["act"]]);
  const during = await (await app.fetch(own)).json();
  const afterOwn = currentCause();
  await plain.callWithCause({ chain: "a call's chain", depth: 2 }, [["act"]]);
  await app.fetch(new Request("https://app.example.org/"));
  expect({ during, afterOwn, afterVisitor: currentCause() }).toEqual({
    during: deep,
    afterOwn: undefined,
    afterVisitor: undefined,
  });
});

test("a fetch that serves a member's request gets the member's own reach beside its own, and nothing else does", async () => {
  const log: unknown[] = [];
  const scope = (whose: string) => ({
    get: () => ({ whoami: () => log.push(whose), [Symbol.dispose]: () => log.push(`dispose ${whose}`) }),
  });
  const code = {
    default: (caps: StatelessCapabilities<{ whoami(): void }>) => ({
      fetch() {
        using member = caps.getMemberItx();
        member?.whoami();
        return new Response(String(member !== null));
      },
      act() {
        return caps.getMemberItx();
      },
    }),
  };
  const host = statelessOf(code, scope("own"));
  host.ctx.props = { ...host.ctx.props, member: scope("member") } as never;
  const served = await (await host.fetch(new Request("https://app.example.org/"))).text();
  const plain = await (await statelessOf(code, scope("own")).fetch(new Request("https://app.example.org/"))).text();
  expect({ served, plain, inAMethod: await statelessOf(code, scope("own")).callWithCause(undefined, [["act"]]), log }).toEqual({
    served: "true",
    plain: "false",
    inAMethod: null,
    log: ["member", "dispose member"],
  });
});

test("a fetch that serves a person's request asks the platform for their view of the context its code names, and nothing else does", async () => {
  const asked: unknown[] = [];
  const code = {
    default: (caps: StatelessCapabilities) => ({
      async fetch() {
        return Response.json(await caps.getPersonItx("/meet/a", { admits: "call" }));
      },
      act() {
        return caps.getPersonItx("/meet/a");
      },
    }),
  };
  const own = { get: () => ({ [Symbol.dispose]() {} }) };
  const host = statelessOf(code, own);
  const person = { personView: async (...args: unknown[]) => (asked.push(args), { view: "of /meet/a" }) };
  host.ctx.props = { ...host.ctx.props, person } as never;
  const served = await (await host.fetch(new Request("https://app.example.org/"))).json();
  const plain = await (await statelessOf(code, own).fetch(new Request("https://app.example.org/"))).json();
  expect({ served, plain, inAMethod: await statelessOf(code, own).callWithCause(undefined, [["act"]]), asked }).toEqual({
    served: { view: "of /meet/a" },
    plain: null,
    inAMethod: null,
    asked: [["/meet/a", { admits: "call" }]],
  });
});

const AS_FUNCTION = "export default () => ({ fetch(request) { … } })";
const AS_CLASS = "export default class extends RpcTarget { constructor(caps) { super(); … } }";

// The forms from before capabilities read `env` and `ctx`, which a loaded class no longer has.
test.for([
  ["a WorkerEntrypoint", class extends WorkerEntrypoint {}, "extends WorkerEntrypoint", AS_CLASS],
  ["a DurableObject", class extends DurableObject {}, "extends DurableObject", AS_CLASS],
  ["a class of its own", class Probe {}, "is a class that extends no RpcTarget", AS_CLASS],
  ["a plain { fetch } object", { fetch: () => new Response("served") }, "is a plain object", AS_FUNCTION],
  ["a value that is no function", 7, "is not a class or function", `${AS_FUNCTION}, or ${AS_CLASS}`],
] as const)("%s is refused by name with what to write, as a worker and as a facet", async ([, exported, why, write]) => {
  const refusal = {
    code: "INVALID_INPUT",
    message: `this module's export "Old" ${why}: a loaded export is an RpcTarget class that is made with its capabilities, or a function of them (iterate/sdk). Write: ${write}`,
  };
  const itx = { get: () => ({ [Symbol.dispose]() {} }) };
  const worker = statelessOf({ Old: exported }, itx, "Old");
  await expect(worker.fetch(new Request("https://app.example.org/"))).rejects.toMatchObject(refusal);
  expect(() => worker.callWithCause(undefined, [["act"]])).toThrow(expect.objectContaining(refusal));
  const { Stateful } = hosts({ Old: exported });
  const facet = new Stateful(
    { props: { iterateContextName: "ctx", name: "old", path: "/", export: "Old" } } as never,
    {} as never,
  );
  expect(() => facet.open(itx as never)).toThrow(expect.objectContaining(refusal));
});

test("a facet's export that the module lacks is named as missing", () => {
  const { Stateful } = hosts({});
  const facet = new Stateful(
    { props: { iterateContextName: "ctx", name: "gone", path: "/", export: "Gone" } } as never,
    {} as never,
  );
  expect(() => facet.open({ get: () => ({}) } as never)).toThrow(
    'this module exports no class or function "Gone"',
  );
});

test("a person method answers a copy of its JSON within the bound; this, a stub, a function, an instance of a class or an answer over the bound is refused", async () => {
  const big = "x".repeat(PERSON_METHOD_MAX_CHARS);
  const answers: Record<string, () => unknown> = {
    json: () => ({ a: [1, "two", null, true], at: new Date(0) }),
    nothing: () => undefined,
    self: function (this: unknown) {
      return this;
    },
    stub: () => new (class extends RpcTarget {})(),
    fn: () => () => {},
    nested: () => ({ inside: () => {} }),
    instance: () => ({ bytes: new Uint8Array(2) }),
    big: () => big,
  };
  const { Stateful } = hosts({
    Room: () => ({ forPerson: () => answers }),
  });
  const facet = new Stateful(
    { props: { iterateContextName: "ctx", name: "room", path: "/", export: "Room" } } as never,
    {} as never,
  );
  Object.assign(facet, { ctx: { props: { iterateContextName: "ctx", name: "room", path: "/", export: "Room" }, storage: { sql: {} }, waitUntil() {} } });
  facet.open({ get: () => ({ [Symbol.dispose]() {} }) } as never);
  const asked = { principal: { actor: "usr_guest", kind: "guest" as const } };
  const call = (method: string) => facet.callAsPerson(undefined, asked, [[method]]);
  expect(await call("json")).toEqual({ a: [1, "two", null, true], at: new Date(0).toISOString() });
  expect(await call("nothing")).toBeUndefined();
  for (const method of ["self", "stub", "fn", "nested", "instance"])
    await expect(call(method)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringMatching(/answers JSON alone/),
    });
  await expect(call("big")).rejects.toMatchObject({
    code: "FORBIDDEN",
    message: expect.stringMatching(/over the 8388608 that a person method may answer/),
  });
});

/** The platform's host of `code`'s export, over the loopback `itx`. The shim's base class keeps no
 *  constructor arguments; the runtime's sets `ctx` from them. */
function statelessOf(code: Record<string, unknown>, itx: object, exportName?: string) {
  const { Stateless } = hosts(code);
  const host = new (Stateless as unknown as new () => InstanceType<typeof Stateless>)();
  return Object.assign(host, { ctx: { props: { itx, export: exportName }, waitUntil() {} } });
}

/** A loaded class: `act` reaches its context through the `getItx` capability. */
class Plain extends RpcTarget {
  readonly capabilities: StatelessCapabilities<{ append(): void }>;
  constructor(capabilities: StatelessCapabilities<{ append(): void }>) {
    super();
    this.capabilities = capabilities;
  }
  act() {
    using itx = this.capabilities.getItx();
    itx.append();
    return currentCause();
  }
}
