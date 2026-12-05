// catalog-replay.ts — the agents catalog's version re-reduce in workerd, run by
// ../catalog-replay.test.ts: a Durable Object whose SQLite holds a long log on `/agents`, read as a
// context's stream reads it (a row's JSON body, parsed), and the real engine, catalog and
// checkpoint table over the same storage.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ProcessorEngine, ReduceCheckpointTable } from "../../../../lib/src/stream/processor.ts";
import type { StreamEvent } from "../../../../lib/src/stream/processor.ts";
import { AgentCatalogProcessor } from "../../../../lib/src/agents/catalog.ts";
import { longLog } from "../../../../lib/src/agents/test-support.ts";

type Env = { LOGS: DurableObjectNamespace<Log> };

export class Log extends DurableObject {
  /** The log of `events` events over `agents` agents, and a checkpoint of an older version at its
   *  head, so the next catch-up re-reduces all of it. */
  seed(events: number, agents: number) {
    const { sql } = this.ctx.storage;
    sql.exec("CREATE TABLE IF NOT EXISTS events (offset INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    const log = longLog(events, agents);
    for (let at = 0; at < log.length; at += 5_000)
      this.ctx.storage.transactionSync(() => {
        for (const event of log.slice(at, at + 5_000))
          sql.exec("INSERT INTO events VALUES (?, ?)", event.offset, JSON.stringify(event));
      });
    const processor = catalog();
    new ReduceCheckpointTable(sql).write(
      processor.contract.slug,
      { reducerVersion: "4", reducedThroughOffset: log.length },
      processor.contract.initialState(),
      true,
    );
    return log.length;
  }

  /** The re-reduce, as the facet runs it at its first read after a version bump. `perEvent`: with
   *  the catalog's `reduceRun` taken away, as before the cure. */
  async rereduce(perEvent: boolean) {
    const { sql } = this.ctx.storage;
    const storage = new ReduceCheckpointTable(sql);
    const processor = catalog();
    if (perEvent) Object.defineProperty(processor, "reduceRun", { value: undefined });
    const engine = new ProcessorEngine(processor, {
      storage,
      stream: {
        append: () => Promise.reject(new Error("the replay appends nothing")),
        claim: () => Promise.resolve(),
        read: async (afterOffset = 0, limit = 500) => {
          const rows = sql
            .exec<{ body: string }>(
              "SELECT body FROM events WHERE offset > ? ORDER BY offset LIMIT ?",
              afterOffset,
              limit,
            )
            .toArray();
          const events = rows.map(({ body }) => JSON.parse(body) as StreamEvent);
          return {
            events,
            scannedThroughOffset: events.at(-1)?.offset ?? afterOffset,
            atHead: rows.length < limit,
          };
        },
      },
    });
    const { offset, state } = await engine.snapshot();
    return {
      offset,
      agents: Object.keys(state.agents).length,
      deleted: Object.keys(state.deleted).length,
      version: storage.read(processor.contract.slug)?.reducerVersion,
      progressLeft: storage.read(`${processor.contract.slug}#rereduce`) !== undefined,
      stateBytes: JSON.stringify(state).length,
    };
  }
}

function catalog() {
  return new AgentCatalogProcessor(() => ({ cd: () => ({}), [Symbol.dispose]() {} }) as never);
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    const log = this.env.LOGS.getByName(url.searchParams.get("log") ?? "agents");
    if (url.pathname === "/seed")
      return Response.json(
        await log.seed(Number(url.searchParams.get("events")), Number(url.searchParams.get("agents"))),
      );
    if (url.pathname === "/rereduce")
      return Response.json(await log.rereduce(url.searchParams.has("perEvent")));
    return new Response("no such route", { status: 404 });
  }
}
