// THE BOUNDARY'S WORD THAT A SOCKET IS ON ITS WAY (./serve-host.ts `socketAheadResponse`): the
// reads that the socket's own request waits for begin with it.
import { env } from "cloudflare:workers";
import { ITX_SOCKET_AHEAD_HEADER } from "iterate/lib";
import { expect, test } from "vitest";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { contextReach } from "./context/stateless-context.ts";
import { defineItxHost } from "./host.ts";
import type { IterateContextNamespace } from "./iterate-context.ts";
import { socketAheadResponse } from "./serve-host.ts";

const read = { tables: [] as string[], gate: 0 };
let answerTable = () => {};
const namespace = {
  getByName: (name: string) => ({
    rulesSnapshot: async () => {
      read.tables.push(DurableObjectNameCodec.parse(name).path);
      await new Promise<void>((resolve) => (answerTable = resolve));
      return { version: "1", rules: [], routing: { ingressTarget: null, fetchRoutes: {} } };
    },
  }),
} as unknown as IterateContextNamespace;
Object.assign(env, { CONTEXTS: namespace });
defineItxHost({
  firstPartyFacets: {},
  acts: {
    verbRules: async () => {
      read.gate += 1;
      return [];
    },
    ask: async () => {
      throw new Error("no act is asked about here");
    },
  },
});

test("the boundary's word begins one read of the root's table and one of the gate's rules, which outlive its answer; the request that follows takes that read of the table; any other request is not such a word", async () => {
  const kept: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => void kept.push(work) } as ExecutionContext;
  expect(socketAheadResponse(new Request("https://dash.example.org/itx"), ctx)).toBeNull();
  expect({ read, kept: kept.length }).toEqual({ read: { tables: [], gate: 0 }, kept: 0 });
  const answer = socketAheadResponse(
    new Request("https://dash.example.org", { headers: { [ITX_SOCKET_AHEAD_HEADER]: "1" } }),
    ctx,
  );
  // answered while the table is still on its way
  expect(answer).toMatchObject({ status: 204, body: null });
  expect({ read, kept: kept.length }).toEqual({ read: { tables: ["/"], gate: 1 }, kept: 2 });
  const following = contextReach({ namespace, ctx }).snapshotOf("/");
  answerTable();
  expect(await following).toMatchObject({ version: "1" });
  await Promise.all(kept);
  expect(read.tables).toEqual(["/"]);
});
