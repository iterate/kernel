// statement-shapes.ts — the statements that write many rows in one (json_each) on a Durable
// Object's own SQLite, run by ../statement-shapes.test.ts: the real stream and delivery with a
// log's followers, and the real reactive catalog with a row whose facts move. Each statement is
// recorded, so the test reads its plan on the same engine.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { ReactiveCatalog } from "../../../../itx/src/context/reactive-catalog.ts";
import { defineItxHost } from "../../../../itx/src/host.ts";
import { normalizeControlEvent } from "../../../../itx/src/stream/core-processor.ts";
import { Stream } from "../../../../itx/src/stream/stream.ts";
import { SubscriptionDelivery } from "../../../../itx/src/stream/subscription-delivery.ts";

defineItxHost({ firstPartyFacets: {} });

type Env = { STORES: DurableObjectNamespace<Store> };
type Ran = { query: string; params: unknown[] };

const FOLLOWERS = 20;

export class Store extends DurableObject {
  #ran: Ran[] = [];

  /** The storage, with each statement recorded. */
  #storage() {
    const { sql } = this.ctx.storage;
    const record = (query: string, params: unknown[]) => this.#ran.push({ query, params });
    return {
      sql: {
        exec(query: string, ...params: unknown[]) {
          record(query, params);
          return sql.exec(query, ...(params as SqlStorageValue[]));
        },
      } as unknown as SqlStorage,
      transactionSync: <T>(closure: () => T) => this.ctx.storage.transactionSync(closure),
    };
  }

  async followers() {
    const storage = this.#storage();
    let delivery: SubscriptionDelivery | undefined;
    const stream = new Stream({
      storage: storage as never,
      path: "/task-files/board",
      onCommit: (freshEvents, afterOffset, throughOffset) =>
        delivery?.onCommit(freshEvents, afterOffset, throughOffset),
    });
    stream.appendWakeRecord({ cause: "call" });
    const copies: string[] = [];
    delivery = new SubscriptionDelivery({
      stream,
      evaluateItxExpression: async (expression) => ({
        value: {},
        validUntil: Infinity,
        routedTo: JSON.stringify(expression),
      }),
      refuseHeldVerb: async () => {},
      pushEventBatchToFacet: async () => {},
      catchUpFacetFromLog: async () => {},
      reconcileAlarm: () => {},
      runAsDelivery: (_events, call) => call(),
      appendCopy: async (path) => void copies.push(path),
      abortIncarnation: () => {},
      metrics: () => {},
    });
    for (let index = 0; index < FOLLOWERS; index++)
      stream.append(
        normalizeControlEvent(
          {
            type: "events.iterate.com/itx/subscription-configured",
            payload: {
              name: `follow-${index}`,
              target: { path: `/agents/a${index}`, type: "test/message" },
              consumes: ["test/changed"],
              filter: `payload.file = "f${index}"`,
            },
          },
          "/task-files/board",
        ),
      );
    stream.append({ type: "test/changed", payload: { file: "nobody's" } });
    await turns();
    this.#ran = [];
    stream.append({ type: "test/changed", payload: { file: "nobody's" } });
    await turns();
    const ran = [...this.#ran];
    stream.append({ type: "test/changed", payload: { file: "f3" } });
    await turns();
    return {
      head: stream.highestDurableOffset(),
      copies,
      statements: ran.map(({ query }) => query),
      cursors: this.ctx.storage.sql
        .exec<{ cursor: string }>("SELECT cursor FROM subscription_cursors")
        .toArray()
        .map((row) => (JSON.parse(row.cursor) as { confirmedOffset: number }).confirmedOffset),
    };
  }

  catalog() {
    const storage = this.#storage();
    const catalog = new ReactiveCatalog(storage.sql, this.ctx, {
      awake: () => new Map(),
      seed: () => [],
      row: () => undefined,
    });
    catalog.fill();
    const row = (activeMs: number, status: string) => ({
      path: "/agents/a/b",
      activeMs,
      createdMs: 5,
      processors: ["agent"],
      metadata: { status, tags: ["x", "y"] },
    });
    catalog.upsert(row(10, "open"));
    this.#ran = [];
    // the time moves: every entry of `active`; then a fact changes: one in each index
    catalog.upsert(row(11, "open"));
    catalog.upsert(row(11, "closed"));
    const moves = this.#ran.filter(({ query }) => query.includes("json_each"));
    const { sql } = this.ctx.storage;
    return {
      moves: moves.map(({ query, params }) => ({
        query,
        plan: sql
          .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...(params as SqlStorageValue[]))
          .toArray()
          .map((step) => step.detail),
      })),
      facts: Object.fromEntries(
        ["rcat_fact_active", "rcat_fact_created", "rcat_fact_path"].map((table) => [
          table,
          sql.exec(`SELECT * FROM ${table} ORDER BY k, v`).toArray(),
        ]),
      ),
    };
  }
}

async function turns() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const url = new URL(request.url);
    const store = this.env.STORES.getByName(url.pathname);
    if (url.pathname === "/followers") return Response.json(await store.followers());
    if (url.pathname === "/catalog") return Response.json(await store.catalog());
    return new Response("no such route", { status: 404 });
  }
}
