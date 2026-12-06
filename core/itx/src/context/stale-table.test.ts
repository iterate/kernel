// stale-table.test.ts — a call after a table's snapshot has ended is one trip
// (./rule-snapshots.ts `StaleTable`): a resolver sends the call with the version of the table that routed it, and
// routes it again by the table that the context answers when the version is not the table's.
import type { ItxExpression } from "iterate/expression";
import { expect, test } from "vitest";
import type { Caller } from "../caller.ts";
import { reachableContext } from "../context-stub.ts";
import { defineItxHost } from "../host.ts";
import { callContext } from "./built-ins.ts";
import {
  type ItxExpressionRewriteRule,
  ItxExpressionResolver,
} from "./itx-expression-rewriting.ts";
import { DurableObjectNameCodec } from "./paths.ts";
import { ruleSnapshots, StaleTable, type RulesSnapshotAnswer } from "./rule-snapshots.ts";

defineItxHost({ firstPartyFacets: {} });

type Table = { version: string; rules: ItxExpressionRewriteRule[] };
const NEAR: ItxExpressionRewriteRule = { match: ["itx", "near"], target: ["itx", "rewriteRules"] };
const ON: ItxExpressionRewriteRule = {
  match: ["itx", "near"],
  target: ["itx", ["cd", "/next"], "rewriteRules"],
};
const CALL: ItxExpression = ["itx", ["cd", "/far"], "near", ["list"]];

/** The contexts as one isolate reaches them: `/far`'s table as it is now, the snapshot last read
 *  of it, and what was read and sent. */
function world(now: Table, held?: Table & { ended: boolean }) {
  const reads: string[] = [];
  const ahead: string[] = [];
  const sent: { at: string; expression: ItxExpression; ifTable: Caller["ifTable"] }[] = [];
  let kept: (Table & { readAt: number; expiresAt: number }) | undefined = held && {
    version: held.version,
    rules: held.rules,
    readAt: held.ended ? Date.now() - 60_001 : Date.now(),
    expiresAt: held.ended ? Date.now() - 1 : Date.now() + 60_000,
  };
  const tableOf = (path: string) => (path === "/far" ? now : { version: "one", rules: [] });
  const resolver = new ItxExpressionResolver({
    path: "/caller",
    caller: () => ({ principal: null }),
    builtIns: {},
    reach: {
      recordLoopLimit: () => undefined,
      snapshotOf: async (path) => {
        // a snapshot that has not ended is not read again
        if (path === "/far" && kept && Date.now() < kept.expiresAt)
          return kept;
        reads.push(path);
        const fresh = { ...tableOf(path), readAt: Date.now(), expiresAt: Date.now() + 60_000 };
        if (path === "/far") kept = fresh;
        return fresh;
      },
      heldSnapshotOf: (path) => (path === "/far" ? kept : undefined),
      snapshotAhead: (path) => void ahead.push(path),
      located: async (at, expression, _args, caller) => {
        sent.push({ at, expression, ifTable: caller.ifTable });
        // the context, which runs the call only when the version is its table's
        if (caller.ifTable && caller.ifTable.version !== tableOf(at).version) {
          kept = { ...tableOf(at), readAt: Date.now(), expiresAt: Date.now() + 60_000 };
          throw new StaleTable(tableOf(at));
        }
        return `ran at ${at}`;
      },
      workersOf: () => ({}),
    },
  });
  return { resolver, reads, ahead, sent };
}

test("a call is sent by the table last read of its context, ended or not: no read of it, and the call says which table routed it", async () => {
  const table = { version: "one", rules: [NEAR] };
  const { resolver, reads, sent } = world(table, { ...table, ended: true });
  expect(await resolver.invoke(CALL)).toBe("ran at /far");
  expect(reads).toEqual(["/caller"]);
  expect(sent).toEqual([
    {
      at: "/far",
      expression: ["itx", "near", ["list"]],
      ifTable: { at: "/far", version: "one" },
    },
  ]);
});

test("a snapshot that has not ended routes the call as before, with no version", async () => {
  const table = { version: "one", rules: [NEAR] };
  const { resolver, sent } = world(table, { ...table, ended: false });
  expect(await resolver.invoke(CALL)).toBe("ran at /far");
  expect(sent.map(({ ifTable }) => ifTable)).toEqual([undefined]);
});

test("a context whose table has changed does not run the call: the call is routed again by the table it answered", async () => {
  // the table now sends the name on to another context
  const { resolver, reads, sent } = world(
    { version: "two", rules: [ON] },
    { version: "one", rules: [NEAR], ended: true },
  );
  expect(await resolver.invoke(CALL)).toBe("ran at /next");
  expect(sent.map(({ at, ifTable }) => ({ at, ifTable }))).toEqual([
    { at: "/far", ifTable: { at: "/far", version: "one" } },
    { at: "/next", ifTable: undefined },
  ]);
  // `/far`'s table came with its answer, and was not read again
  expect(reads.filter((path) => path === "/far")).toEqual([]);
});

test("an ended table that sends the call on, or names a worker, is read before the call goes anywhere", async () => {
  const { resolver, reads, sent } = world(
    { version: "two", rules: [NEAR] },
    { version: "one", rules: [ON], ended: true },
  );
  expect(await resolver.invoke(CALL)).toBe("ran at /far");
  expect(reads).toEqual(["/caller", "/far"]);
  expect(sent.map(({ at, ifTable }) => ({ at, ifTable }))).toEqual([
    { at: "/far", ifTable: undefined },
  ]);
});

test("a facet's handle is answered by the ended table, and the table is read beside the answer", async () => {
  const table = { version: "one", rules: [] };
  const { resolver, reads, ahead, sent } = world(table, { ...table, ended: true });
  const handle = await resolver.evaluate(["itx", ["cd", "/far"], "facets", ["get", "one"]]);
  expect(handle.value).toEqual({ $itxHandleExpression: ["itx", "facets", ["get", "one"]] });
  expect({ reads, sent }).toEqual({ reads: ["/caller"], sent: [] });
  expect(ahead).toContain("/far");
  // it stands for as long as the read may take, not for a snapshot's life
  expect(handle.validUntil - Date.now()).toBeLessThanOrEqual(1_000);
});

test("a route that is only read is never by an ended table", async () => {
  const worker: ItxExpressionRewriteRule = {
    match: ["itx", "near"],
    target: ["itx", "builtins", "workers", ["get", { source: "s", cacheKey: "k" }]],
  };
  const { resolver, reads } = world(
    { version: "two", rules: [worker] },
    { version: "one", rules: [NEAR], ended: true },
  );
  const named = await resolver.namedWorker(["itx", ["cd", "/far"], "near"]);
  expect(named.at).toBe("/far");
  expect(reads).toEqual(["/caller", "/far"]);
});

test("the stub makes a stale table of the context's envelope alone, never of an answer's data", async () => {
  const table: RulesSnapshotAnswer = { version: "two", rules: [NEAR], ttlMs: 5_000 };
  let envelope: unknown = { ok: false, staleTable: table };
  const namespace = { getByName: () => ({ invokeSafe: async () => envelope }) };
  const context = reachableContext(namespace as never, DurableObjectNameCodec.address("/far"), "t");
  const refused = await context.invoke(CALL).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(StaleTable);
  expect((refused as StaleTable).table).toEqual(table);
  // loaded code that answers the same words answers data
  envelope = { ok: true, data: { ok: false, staleTable: table } };
  expect(await context.invoke(CALL)).toEqual({ ok: false, staleTable: table });
});

test("a call that ends in a request carries no version: its caller reads the table first", async () => {
  const invoked: unknown[] = [];
  const context = {
    fetch: async () => new Response("fetched"),
    invoke: async (...call: unknown[]) => void invoked.push(call),
  };
  const request = new Request("https://far.example/");
  const refused = await callContext(
    () => context,
    ["itx", "near", ["fetch", request]],
    [],
    { principal: null, ifTable: { at: "/far", version: "one" } },
    "/far",
  ).catch((error: unknown) => error);
  expect(refused).toBeInstanceOf(StaleTable);
  expect((refused as StaleTable).table).toBeUndefined();
  expect(invoked).toEqual([]);
});

test("the table that a context answered is kept as a read sent with the call would be", async ({
  task,
}) => {
  const read = async () => {
    throw new Error("not read again");
  };
  expect(ruleSnapshots.held(task.name)).toBeUndefined();
  const sentAt = Date.now();
  ruleSnapshots.put(
    task.name,
    { version: "two", rules: [NEAR], routing: { fetchRoutes: {}, ingressTarget: null } },
    sentAt,
  );
  expect(await ruleSnapshots.get(task.name, {}, read)).toMatchObject({
    version: "two",
    rules: [NEAR],
    readAt: sentAt,
  });
  expect(ruleSnapshots.held(task.name)?.version).toBe("two");
});
