/// <reference types="node" />
import { DatabaseSync } from "node:sqlite";
import type { SqlStorageValue } from "@cloudflare/workers-types";
import { codedError } from "../lib.ts";
import {
  validate,
  idempotencyConflictMessage,
  sameIdempotentEvent,
  type StreamEvent,
  type StreamEventInput,
  type ProcessorContract,
  type ProcessorEngine,
  type ProcessorStream,
  ReduceCheckpointTable,
  type SqlStorageHandle,
} from "./processor.ts";

export function committedEvent(
  offset: number,
  type: string,
  payload?: StreamEvent["payload"],
): StreamEvent {
  return {
    type,
    payload,
    offset,
    createdAt: new Date(offset * 1000).toISOString(),
    path: "/",
    source: { origin: "/" },
  };
}

export function reduceProcessor<State>(
  processor: {
    contract: ProcessorContract<State>;
    reduce(args: { event: StreamEvent; state: State }): State | null | undefined;
  },
  inputs: readonly {
    type: string;
    payload?: unknown;
    source?: StreamEventInput["source"];
    path?: string;
    idempotencyKey?: string;
  }[],
): State {
  let state = processor.contract.initialState();
  inputs.forEach((input, index) => {
    const schema = processor.contract.payloadSchemaFor?.(input.type);
    const parsed = schema && validate(schema, input.payload ?? {});
    if (parsed?.issues) return;
    const path = input.path || "/";
    const event = {
      ...committedEvent(index + 1, input.type),
      payload: parsed ? parsed.value : input.payload,
      source: { ...input.source, origin: input.source?.origin || path },
      path,
      idempotencyKey: input.idempotencyKey,
    } as StreamEvent;
    state = processor.reduce({ event, state }) ?? state;
  });
  return state;
}

export function memoryStream(path = "/") {
  const durableEvents: StreamEvent[] = [];
  const pushedEvents: StreamEvent[] = [];
  const eventsByIdempotencyKey = new Map<string, StreamEvent>();
  const engines: ProcessorEngine<any>[] = [];
  const claims: (number | null)[] = [];
  let maxAssigned = 0;
  let reads = 0;
  const stream: ProcessorStream = {
    claim: (at) => {
      claims.push(at);
      return Promise.resolve();
    },
    append: (...events: StreamEventInput[]) => {
      const scannedAfterOffset = maxAssigned;
      // Match Stream.append: validate the whole batch before touching either the
      // log or the assigned offset.  An echo is returned to the caller, but it
      // is not a fresh commit and must never be pushed to processors again.
      const batchKeys = new Map<string, StreamEvent>();
      const committedEvents: StreamEvent[] = [];
      const freshEvents: StreamEvent[] = [];
      let throughOffset = maxAssigned;
      for (const event of events) {
        if (event.idempotencyKey) {
          const existingEvent = batchKeys.get(event.idempotencyKey) ?? eventsByIdempotencyKey.get(event.idempotencyKey);
          if (existingEvent) {
            if (sameIdempotentEvent(existingEvent, event)) {
              committedEvents.push(existingEvent);
              continue;
            }
            throw codedError(
              "IDEMPOTENCY_CONFLICT",
              idempotencyConflictMessage(event.idempotencyKey, existingEvent.offset),
              { existingOffset: existingEvent.offset },
            );
          }
        }
        throughOffset += 1;
        const committedEvent: StreamEvent = {
          ...event,
          offset: throughOffset,
          createdAt: new Date(0).toISOString(),
          path,
          source: { ...event.source, origin: event.source?.origin || path },
        };
        if (event.idempotencyKey) batchKeys.set(event.idempotencyKey, committedEvent);
        committedEvents.push(committedEvent);
        freshEvents.push(committedEvent);
      }
      if (freshEvents.length === 0) return committedEvents;
      maxAssigned = throughOffset;
      for (const committedEvent of freshEvents) {
        if (!committedEvent.ephemeral) {
          durableEvents.push(committedEvent);
          if (committedEvent.idempotencyKey)
            eventsByIdempotencyKey.set(committedEvent.idempotencyKey, committedEvent);
        }
      }
      pushedEvents.push(...freshEvents);
      if (maxAssigned > scannedAfterOffset) {
        const scannedOffsetRange = { after: scannedAfterOffset, through: maxAssigned };
        for (const engine of engines)
          void engine.processEventBatch(freshEvents, scannedOffsetRange).catch(() => {});
      }
      return committedEvents;
    },
    read: (afterOffset = 0, limit = 500) => {
      reads += 1;
      const page = durableEvents.filter((event) => event.offset > afterOffset).slice(0, limit);
      return Promise.resolve({
        events: page,
        scannedThroughOffset:
          page.length === limit ? page[page.length - 1].offset : Math.max(afterOffset, maxAssigned),
        atHead:
          page.length < limit ||
          page[page.length - 1].offset === durableEvents[durableEvents.length - 1].offset,
      });
    },
  };
  return {
    stream,
    events: durableEvents,
    pushedEvents,
    engines,
    claims,
    get reads() {
      return reads;
    },
  };
}

class WriteCountingReduceCheckpointTable extends ReduceCheckpointTable {
  writes = 0;
  override write<State>(
    slug: string,
    cursor: { reducerVersion: string; reducedThroughOffset: number },
    state: State,
    stateChanged: boolean,
  ): void {
    this.writes++;
    super.write(slug, cursor, state, stateChanged);
  }
}

export function memoryStorage(): WriteCountingReduceCheckpointTable {
  return new WriteCountingReduceCheckpointTable(nodeSqliteDurableObjectStorage().sql);
}

export const settle = (ms = 25) => new Promise((r) => setTimeout(r, ms));

export function nodeSqliteDurableObjectStorage(): {
  sql: SqlStorageHandle;
  transactionSync<T>(closure: () => T): T;
} {
  const db = new DatabaseSync(":memory:");
  return {
    sql: {
      exec<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) {
        const statement = db.prepare(query);
        const bound = bindings as (string | number | null)[];
        if (statement.columns().length === 0) {
          statement.run(...bound);
          return Object.assign([] as T[], { toArray: () => [] as T[] });
        }
        const rows = statement.iterate(...bound) as IterableIterator<T>;
        return Object.assign(rows, { toArray: () => [...rows] });
      },
    },
    transactionSync: <T>(closure: () => T): T => {
      db.exec("BEGIN");
      try {
        const result = closure();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
