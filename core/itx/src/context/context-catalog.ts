import * as v from "valibot";
import type { ContextListing, ContextListOptions } from "iterate/api";
import type { AwakeContextState } from "./awake.ts";
import { activeContextActivities, ContextActivity } from "./context-activity-stack.ts";
import { DurableObjectNameCodec } from "./paths.ts";
import { migrateSummary } from "./gadget-schema.ts";
import { ContextSummary } from "./context-summary.ts";

export function compareTextBinary(a: string, b: string): number {
  if (a === b) return 0;
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xSurrogate = x >= 0xd800 && x <= 0xdfff;
    const ySurrogate = y >= 0xd800 && y <= 0xdfff;
    if (xSurrogate === ySurrogate) return x < y ? -1 : 1;
    return xSurrogate ? 1 : -1;
  }
  return a.length < b.length ? -1 : 1;
}

export type ContextSummaryRow = {
  path: string;
  activeMs: number;
  createdMs: number;
  processors?: string[];
  metadata?: Record<string, unknown>;
  [field: string]: unknown;
};

const StoredContextSummary = v.object({
  ...ContextSummary.entries,
  processors: v.array(v.string()),
  storageBytes: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const ContextSummaryMessage = v.object({
  ...StoredContextSummary.entries,
  activities: v.optional(v.array(ContextActivity)),
});
export type ContextSummaryMessage = v.InferOutput<typeof ContextSummaryMessage>;

export class NotASummary extends Error {}

export class ContextCatalog {
  readonly #sql: SqlStorage;
  #tableMade = false;

  constructor(sql: SqlStorage) {
    this.#sql = sql;
  }

  #table(): void {
    if (this.#tableMade) return;
    this.#sql.exec(
      `CREATE TABLE IF NOT EXISTS context_catalog (
         path TEXT PRIMARY KEY,
         through_offset INTEGER NOT NULL,
         active_at TEXT NOT NULL,
         summary TEXT NOT NULL
       )`,
    );
    this.#sql.exec(
      "CREATE INDEX IF NOT EXISTS context_catalog_active_at ON context_catalog (active_at DESC)",
    );
    // Validate the whole inventory before moving any index keys. The same
    // codec serves lookups and alarms. One SQL statement makes collisions
    // abort the whole move without changing logs, offsets or metadata.
    const moves = [];
    for (const { path } of this.#sql.exec<{ path: string }>(
      "SELECT path FROM context_catalog WHERE path = '/devices' OR path GLOB '/devices/*'",
    )) moves.push(DurableObjectNameCodec.parse(path));
    if (moves.length) this.#sql.exec(
      `UPDATE context_catalog AS c SET path = json_extract(m.value, '$.path')
       FROM json_each(?) AS m WHERE c.path = json_extract(m.value, '$.name')`,
      JSON.stringify(moves),
    );
    this.#tableMade = true;
  }

  store(
    path: string,
    message: string,
  ): { activities: ContextActivity[] | undefined; row: ContextSummaryRow | undefined } {
    let parsed: ContextSummaryMessage;
    try {
      parsed = v.parse(ContextSummaryMessage, JSON.parse(message));
    } catch (error) {
      throw new NotASummary(error instanceof Error ? error.message : String(error));
    }
    migrateSummary(path, parsed);
    const { activities, ...durable } = parsed;
    this.#table();
    const { rowsWritten } = this.#sql.exec(
      `INSERT INTO context_catalog (path, through_offset, active_at, summary) VALUES (?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET
         through_offset = excluded.through_offset,
         active_at = excluded.active_at,
         summary = excluded.summary
       WHERE excluded.through_offset >= context_catalog.through_offset`,
      path,
      durable.throughOffset,
      durable.lastActivityAt || durable.lastEventAt || "",
      JSON.stringify(durable),
    );
    return { activities, row: rowsWritten > 0 ? watchedRowOf(path, durable) : undefined };
  }

  list(
    options: ContextListOptions,
    awake: ReadonlyMap<string, AwakeContextState>,
    now = Date.now(),
  ): ContextListing[] {
    this.#table();
    const limit = Math.min(Math.max(1, options.limit ?? 200), 1_000);
    const terms = (options.search || "").toLowerCase().split(/\s+/).filter(Boolean);
    const under = options.under && options.under !== "/" ? options.under : undefined;
    const after = typeof options.after === "string" ? options.after : undefined;
    const matchesPath = (path: string) =>
      (!under || path === under || path.startsWith(`${under}/`)) &&
      (after === undefined || compareTextBinary(path, after) > 0);
    const page = (rows: ContextListing[]) =>
      (after === undefined
        ? rows
        : rows.toSorted((a, b) => compareTextBinary(a.path, b.path))
      ).slice(0, limit);
    const where: string[] = [];
    const bindings: (string | number)[] = [];
    if (under) {
      where.push("(path = ? OR substr(path, 1, ?) = ?)");
      bindings.push(under, under.length + 1, `${under}/`);
    }
    if (after !== undefined) {
      where.push("path > ?");
      bindings.push(after);
    }
    for (const term of terms) {
      where.push("(instr(lower(path), ?) > 0 OR instr(lower(summary), ?) > 0)");
      bindings.push(term, term);
    }
    if (options.awake) {
      const paths = [...awake.keys()].filter(matchesPath);
      if (paths.length === 0) return [];
      where.push(`path IN (SELECT value FROM json_each(?))`);
      bindings.push(JSON.stringify(paths));
    }
    const rows = this.#sql
      .exec<{ path: string; summary: string }>(
        `SELECT path, summary FROM context_catalog
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY ${after === undefined ? "active_at DESC, path" : "path"} LIMIT ?`,
        ...bindings,
        limit,
      )
      .toArray();
    const toListing = (path: string, summaryJson: string): ContextListing => {
      const { throughOffset: _, ...stored } = v.parse(StoredContextSummary, JSON.parse(summaryJson));
      migrateSummary(path, stored);
      const awakeState = awake.get(path);
      if (!awakeState) return { path, ...stored };
      const liveActivities = activeContextActivities(awakeState.activities, now);
      return {
        path,
        ...stored,
        awake: { since: awakeState.since },
        ...(liveActivities.length > 0 && { activities: liveActivities }),
      };
    };
    const toUnlistedAwake = (path: string): ContextListing => {
      const awakeState = awake.get(path);
      const liveActivities = activeContextActivities(awakeState?.activities, now);
      return {
        path,
        awake: { since: awakeState?.since ?? now },
        eventCount: 0,
        eventTypes: {},
        recentTypes: [],
        processors: [],
        ...(liveActivities.length > 0 && { activities: liveActivities }),
      };
    };
    const listed = rows.map(({ path, summary }) => toListing(path, summary));
    const candidates = [...awake.keys()].filter(matchesPath);
    if (candidates.length === 0) return listed;

    const storedRows = this.#sql
      .exec<{ path: string; summary: string }>(
        "SELECT path, summary FROM context_catalog WHERE path IN (SELECT value FROM json_each(?))",
        JSON.stringify(candidates),
      )
      .toArray();
    const storedByPath = new Map(storedRows.map((row) => [row.path, row.summary]));

    if (terms.length > 0) {
      const listedPaths = new Set(listed.map((row) => row.path));
      const extraAwakeMatches: ContextListing[] = [];
      for (const path of candidates) {
        if (listedPaths.has(path)) continue;
        const storedSummary = storedByPath.get(path);
        const candidateListing = storedSummary
          ? toListing(path, storedSummary)
          : toUnlistedAwake(path);
        const haystack = [
          path,
          storedSummary || "",
          ...(candidateListing.activities || []).flatMap((item) => [
            item.text,
            item.key,
            ...(item.tags || []),
          ]),
        ]
          .join(" ")
          .toLowerCase();
        if (terms.every((term) => haystack.includes(term))) {
          extraAwakeMatches.push(candidateListing);
        }
      }
      return page([...extraAwakeMatches, ...listed]);
    }

    const unlisted = candidates.filter((path) => !storedByPath.has(path)).map(toUnlistedAwake);
    return page([...unlisted, ...listed]);
  }
}

function watchedRowOf(
  path: string,
  { throughOffset: _, ...listing }: v.InferOutput<typeof StoredContextSummary>,
): ContextSummaryRow {
  return {
    path,
    activeMs: Date.parse(listing.lastActivityAt || listing.lastEventAt || "") || 0,
    createdMs: Date.parse(listing.createdAt || "") || 0,
    ...listing,
  };
}
