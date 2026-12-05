// THE LOOP CHAIN OF AN AGENT'S WORK, on real Streams over in-memory SQLite, in the shape that
// iterate.com's engineering manager met on 5 Dec 2026 (chain ~3jw9x): an agent's message, the
// config reaction that makes it context-added, the turn, its act (a card's commit), the board's
// task-changed, the follow's copy back to the agent, and its context-added again. The arrival takes
// the step (../cause.ts rule 6): a turn costs one step per context that the chain crosses.
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { oneStepDeeper } from "iterate/lib";
import type { StreamEvent } from "iterate/stream/processor";
import { causeOfDelivery, newChain, type Cause } from "../cause.ts";
import { defineItxHost } from "../host.ts";
import { Stream } from "./stream.ts";

test("an agent's message, its context-added and its turn are one step; a round through the board is three", () => {
  const em = open("/agents/engineering-manager");
  const board = open("/repos/task-board");
  const files = open("/task-files/task-board");
  const worker = open("/agents/worker");
  const chain = newChain("a call");

  const run = append(worker, "itx/run-requested", chain);
  const message = append(em, "agent/message-received", oneStepDeeper(own(run)));
  const turn = append(em, "agent/context-added", causeOfDelivery([message]));
  expect([message, turn].map(depth)).toEqual([1, 1]);

  // the turn's own events keep its depth, and each act beyond its log is one step
  const request = append(em, "llm-request/requested", own(turn));
  const commit = append(board, "repo/commit-completed", oneStepDeeper(own(request)));
  const changed = append(files, "tasks/task-changed", causeOfDelivery([commit]));
  const follow = append(em, "agent/message-received", causeOfDelivery([changed]));
  const next = append(em, "agent/context-added", causeOfDelivery([follow]));
  expect([request, commit, changed, follow, next].map(depth)).toEqual([1, 2, 3, 4, 4]);
});

test("a reaction to the context's own output steps as before, so a loop on one context still meets the guard", () => {
  const agent = open("/agents/a");
  let event = append(agent, "agent/message-received", { ...newChain("a call"), depth: 2 });
  const depths: number[] = [];
  for (let reaction = 0; reaction < 4; reaction += 1) {
    event = append(agent, "test/reacted", causeOfDelivery([event]));
    depths.push(depth(event));
  }
  expect(depths).toEqual([2, 3, 4, 5]);
});

test("a person's word begins its chain, and its first reaction there keeps depth 0", () => {
  const agent = open("/agents/a");
  const typed = append(agent, "agent/message-received", newChain("a person's page"));
  const added = append(agent, "agent/context-added", causeOfDelivery([typed]));
  expect([typed, added].map(depth)).toEqual([0, 0]);
});

test("a reaction whose clock forgave a step already, and one in the same append as its parent, keep their own count", () => {
  const agent = open("/agents/a");
  const long = Date.now() - 10 * 60_000;
  const arrived = append(agent, "agent/message-received", {
    chain: "a chain",
    depth: 6,
    at: long,
    parent: "/agents/b@3",
  });
  const added = append(agent, "agent/context-added", causeOfDelivery([arrived]));
  expect(depth(added)).toBe(2);
  const [first, second] = agent.append(
    { type: "test/arrived", source: { cause: { chain: "c", depth: 3, parent: "/agents/b@4" } } },
    {
      type: "test/reacted",
      source: { cause: { chain: "c", depth: 4, parent: `/agents/a@${added.offset + 1}` } },
    },
  );
  expect([first, second].map(depth)).toEqual([3, 3]);
});

function open(path: string) {
  return new Stream({
    // The cast: the stream's own storage type is not exported, and this has its two members.
    storage: storageOf(new DatabaseSync(":memory:")) as never,
    path,
    onCommit: () => {},
  });
}

function append(stream: Stream, type: string, cause: Cause): StreamEvent {
  return stream.append({ type: `events.iterate.com/${type}`, source: { cause } })[0]!;
}

/** The cause of what a processor appends to its own log while it handles `event`. */
function own(event: StreamEvent): Cause {
  return { ...event.source!.cause!, parent: `${event.path}@${event.offset}` };
}

const depth = (event: StreamEvent) => event.source!.cause!.depth;

function storageOf(db: DatabaseSync) {
  return {
    sql: {
      exec(query: string, ...params: unknown[]) {
        const statement = db.prepare(query);
        const rows = /^\s*(select|with|pragma)/i.test(query)
          ? (statement.all(...(params as never[])) as Record<string, unknown>[])
          : (statement.run(...(params as never[])), []);
        return {
          toArray: () => rows,
          one: () => rows[0],
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(closure: () => T): T {
      db.exec("BEGIN");
      try {
        const out = closure();
        db.exec("COMMIT");
        return out;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

defineItxHost({ firstPartyFacets: {} });
