import { z } from "zod";
import type { CatalogOrder, CatalogWatches } from "iterate/api";
import { reportIssue } from "iterate/lib";
import type { AwakeContextState } from "./awake.ts";
import { activeContextActivities } from "./context-activity-stack.ts";

export const CATALOG_LIMITS = {
  limit: 500,
  windows: 512,
  subsPerSocket: 64,
  predicates: 8,
  keys: 500,
  factsPerRow: 2_048,
  factKeyChars: 80,
  factValueChars: 200,
  pathChars: 512,
  bodyChars: 32_000,
  subChars: 16,
  messageChars: 256_000,
  fillPage: 500,
  owedTries: 8,
} as const;

const SCHEMA = "1";
const WATCH_SOCKET_TAG = "catalog-watch";

export class CatalogRefusal extends Error {}

export class CatalogLimit extends Error {}

function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = text.charCodeAt(i + 1);
    if (unit > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) return false;
    i += 1;
  }
  return true;
}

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

type SortKey = [at: number, path: string];

const ORDER_INDEX = {
  active: { facts: "rcat_fact_active", column: "active_at" },
  created: { facts: "rcat_fact_created", column: "created_at" },
  path: { facts: "rcat_fact_path", column: "" },
} as const satisfies Record<CatalogOrder, { facts: string; column: string }>;

function compareSortKeys(order: CatalogOrder, a: SortKey, b: SortKey): number {
  if (order === "path") return compareTextBinary(a[1], b[1]);
  if (a[0] !== b[0]) return a[0] > b[0] ? -1 : 1;
  return -compareTextBinary(a[1], b[1]);
}

function orderTerms(order: CatalogOrder, at: string, forward: boolean): string {
  const { column } = ORDER_INDEX[order];
  if (!column) return `${at}.path ${forward ? "ASC" : "DESC"}`;
  const direction = forward ? "DESC" : "ASC";
  return `${at}.${column} ${direction}, ${at}.path ${direction}`;
}

function beyond(order: CatalogOrder, at: string, after: boolean, key: SortKey): Statement {
  const { column } = ORDER_INDEX[order];
  if (!column) return { sql: `${at}.path ${after ? ">" : "<"} ?`, args: [key[1]] };
  return { sql: `(${at}.${column}, ${at}.path) ${after ? "<" : ">"} (?, ?)`, args: [...key] };
}

type Fact = [key: string, value: string];
const factId = ([key, value]: Fact) => `${key}\0${value}`;

function usableFact(key: string, value: string): boolean {
  return (
    key.length > 0 &&
    key.length <= CATALOG_LIMITS.factKeyChars &&
    value.length <= CATALOG_LIMITS.factValueChars &&
    !key.includes("\0") &&
    !value.includes("\0") &&
    wellFormed(key) &&
    wellFormed(value)
  );
}

const FactValue = z.union([z.string(), z.number(), z.boolean()]);

function extractFacts(
  path: string,
  processors: readonly string[],
  metadata: Record<string, unknown>,
): Fact[] {
  const facts: Fact[] = [];
  const seen = new Set<string>();
  const add = (key: string, value: string) => {
    if (!usableFact(key, value)) return;
    const id = factId([key, value]);
    if (seen.has(id)) return;
    seen.add(id);
    facts.push([key, value]);
  };
  const parts = path.split("/").filter(Boolean);
  if (path !== "/") add("$parent", `/${parts.slice(0, -1).join("/")}`);
  parts.forEach((_, index) => add("$under", `/${parts.slice(0, index + 1).join("/")}`));
  for (const processor of processors) add("$processor", processor);
  for (const [key, raw] of Object.entries(metadata)) {
    if (key.startsWith("$")) continue;
    for (const item of Array.isArray(raw) ? raw : [raw]) {
      const value = FactValue.safeParse(item);
      if (value.success && (typeof value.data !== "number" || Number.isFinite(value.data)))
        add(key, String(value.data));
    }
  }
  if (facts.length > CATALOG_LIMITS.factsPerRow)
    throw new CatalogRefusal(
      `the row of ${path} has ${facts.length} facts, and the catalog indexes at most ${CATALOG_LIMITS.factsPerRow} for a row`,
    );
  return facts;
}

const ContextPath = z
  .string()
  .startsWith("/", 'a path starts with "/"')
  .max(CATALOG_LIMITS.pathChars)
  .refine((path) => !path.includes("\0") && wellFormed(path), "a path is well-formed text")
  .transform((path) => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path));

const WatchedQuery = z.strictObject({
  where: z.record(z.string(), FactValue).optional(),
  under: ContextPath.optional(),
  childrenOf: ContextPath.optional(),
  order: z.enum(["active", "created", "path"]).optional(),
  limit: z.number().int().min(1).max(CATALOG_LIMITS.limit).optional(),
  keys: z.array(ContextPath).max(CATALOG_LIMITS.keys).optional(),
  awake: z.literal(true).optional(),
});

type RangeQuery = { kind: "range"; predicates: Fact[]; order: CatalogOrder; limit: number };
type Query = RangeQuery | { kind: "keys"; keys: string[] } | { kind: "awake" };

export function normalizeQuery(spec: unknown): { query: Query; key: string } {
  const parsed = WatchedQuery.safeParse(spec);
  if (!parsed.success)
    throw new CatalogRefusal(`not a query of the catalog: ${z.prettifyError(parsed.error)}`);
  const { where, under, childrenOf, order, limit, keys, awake } = parsed.data;
  const ranged = Boolean(where || under || childrenOf || order || limit);
  if (awake) {
    if (ranged || keys) throw new CatalogRefusal("`awake: true` stands alone");
    return { query: { kind: "awake" }, key: '{"awake":true}' };
  }
  if (keys) {
    if (ranged) throw new CatalogRefusal("`keys` stands alone");
    const paths = [...new Set(keys)].sort(compareTextBinary);
    return { query: { kind: "keys", keys: paths }, key: JSON.stringify({ k: paths }) };
  }
  const facts = new Map<string, Fact>();
  const add = (key: string, value: string) => {
    if (!usableFact(key, value))
      throw new CatalogRefusal(`the fact "${key.slice(0, 40)}" is too long or is not plain text`);
    facts.set(factId([key, value]), [key, value]);
  };
  for (const [key, value] of Object.entries(where || {})) {
    if (key.startsWith("$") && !["$processor", "$parent", "$under"].includes(key))
      throw new CatalogRefusal(
        `the catalog has no fact "${key.slice(0, 40)}": the kernel's own are $processor, $parent and $under`,
      );
    add(key, String(value));
  }
  if (under && under !== "/") add("$under", under);
  if (childrenOf) add("$parent", childrenOf);
  if (facts.size > CATALOG_LIMITS.predicates)
    throw new CatalogRefusal(`a query names at most ${CATALOG_LIMITS.predicates} facts`);
  const query: RangeQuery = {
    kind: "range",
    predicates: [...facts.values()].sort(
      (a, b) => compareTextBinary(a[0], b[0]) || compareTextBinary(a[1], b[1]),
    ),
    order: order || "active",
    limit: limit || 50,
  };
  return { query, key: JSON.stringify({ p: query.predicates, o: query.order, l: query.limit }) };
}

function queryName(query: Query): string {
  const text =
    query.kind === "range" ? JSON.stringify([query.order, query.predicates]) : query.kind;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** What a watcher holds of a query (iterate/api `CatalogCursor`). */
const WatcherCursor = z.object({
  gen: z.string(),
  rev: z.number(),
  q: z.string(),
  bound: z.tuple([z.number(), z.string()]).nullable().optional(),
  have: z.array(z.string()).optional(),
});

export type CatalogRowInput = {
  path: string;
  activeMs: number;
  createdMs: number;
  processors?: string[];
  metadata?: Record<string, unknown>;
  [field: string]: unknown;
};

type StoredRow = { path: string; active_at: number; created_at: number; rev: number; body: string };

function rowJson(row: StoredRow): string {
  return `{"path":${JSON.stringify(row.path)},"activeMs":${row.active_at},"createdMs":${row.created_at},"rev":${row.rev},${row.body.slice(1)}`;
}

function keyOf(
  order: CatalogOrder,
  row: Pick<StoredRow, "active_at" | "created_at" | "path">,
): SortKey {
  if (order === "path") return [0, row.path];
  return [order === "active" ? row.active_at : row.created_at, row.path];
}

const ROW_COLUMNS = "r.path, r.active_at, r.created_at, r.rev, r.body";

type LiveWindow = {
  id: number;
  key: string;
  query: Query;
  driver: number;
  size: number;
  bound: SortKey | null;
  rev: number;
};

type PendingFrame = {
  windowId: number;
  from: number;
  rev: number;
  del: string[];
  put: [string, string][];
};

/** What a watch socket remembers through a hibernation: its id, and its queries by the name the
 *  watcher gave each. */
const WatchAttachment = z.object({ sid: z.string(), subs: z.record(z.string(), z.number()) });

const WatchRequest = z.object({
  op: z.enum(["subscribe", "unsubscribe"]),
  sub: z.string().min(1).max(CATALOG_LIMITS.subChars),
  query: z.unknown().optional(),
  cursor: z.unknown().optional(),
});

type Statement = { sql: string; args: unknown[] };

type CatalogHost = Pick<DurableObjectState, "getWebSockets" | "acceptWebSocket" | "getTags"> & {
  storage: Pick<DurableObjectStorage, "transactionSync">;
};

type WatchSocket = { ws: WebSocket; subs: Map<string, number> };

type CatalogDeps = {
  awake: () => ReadonlyMap<string, AwakeContextState>;
  seed: (after: string, limit: number) => CatalogRowInput[];
  row: (path: string) => CatalogRowInput | undefined;
};

export class ReactiveCatalog {
  readonly #sql: SqlStorage;
  readonly #ctx: CatalogHost;
  readonly #deps: CatalogDeps;
  #ready = false;
  #gen = "";
  #rev = 0;
  #filled: { started: boolean; done: boolean; after: string } = {
    started: false,
    done: false,
    after: "",
  };

  #owed = false;

  // What follows is memory that a hibernation drops. Each is read again when it is first needed:
  // the windows from `rcat_window`, the sockets from their attachments.
  #windows: Map<number, LiveWindow> | undefined;
  #windowIdByKey = new Map<string, number>();
  #rangeWindowsByFact = new Map<string, Set<number>>();
  #keysWindowsByPath = new Map<string, Set<number>>();
  #awakeWindowId: number | undefined;
  #sockets: Map<string, WatchSocket> | undefined;
  #watchers = new Map<number, Map<string, Set<string>>>();

  counters = {
    statements: 0,
    rowsRead: 0,
    rowsWritten: 0,
    writes: 0,
    sameWrites: 0,
    quietWrites: 0,
    windowChecks: 0,
    seeks: 0,
    messagesSent: 0,
    charsSent: 0,
    rowsNotResent: 0,
    windowsMade: 0,
    windowsDropped: 0,
  };

  constructor(sql: SqlStorage, ctx: CatalogHost, deps: CatalogDeps) {
    this.#sql = sql;
    this.#ctx = ctx;
    this.#deps = deps;
  }

  #ensureTables(): void {
    if (this.#ready) return;
    this.#sql.exec(
      "CREATE TABLE IF NOT EXISTS rcat_meta (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL) WITHOUT ROWID",
    );
    const read = () =>
      new Map(
        this.#sql
          .exec<{ k: string; v: string }>("SELECT k, v FROM rcat_meta")
          .toArray()
          .map((row) => [row.k, row.v]),
      );
    let meta = read();
    if (meta.get("schema") !== SCHEMA) {
      for (const table of [
        "rcat_row",
        "rcat_fact_active",
        "rcat_fact_created",
        "rcat_fact_path",
        "rcat_window",
        "rcat_owed",
      ])
        this.#sql.exec(`DROP TABLE IF EXISTS ${table}`);
      this.#sql.exec(
        `CREATE TABLE rcat_row (
          path TEXT COLLATE BINARY PRIMARY KEY NOT NULL,
          active_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          rev INTEGER NOT NULL,
          body TEXT NOT NULL,
          facts TEXT NOT NULL
        ) WITHOUT ROWID`,
      );
      this.#sql.exec("CREATE INDEX rcat_row_active ON rcat_row (active_at DESC, path DESC)");
      this.#sql.exec("CREATE INDEX rcat_row_created ON rcat_row (created_at DESC, path DESC)");
      for (const { facts, column } of Object.values(ORDER_INDEX))
        this.#sql.exec(
          `CREATE TABLE ${facts} (
            k TEXT COLLATE BINARY NOT NULL,
            v TEXT COLLATE BINARY NOT NULL,
            ${column && `${column} INTEGER NOT NULL,`}
            path TEXT COLLATE BINARY NOT NULL,
            PRIMARY KEY (k, v, ${column && `${column} DESC,`} path${column && " DESC"})
          ) WITHOUT ROWID`,
        );
      this.#sql.exec(
        `CREATE TABLE rcat_window (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT COLLATE BINARY NOT NULL UNIQUE,
          driver INTEGER NOT NULL,
          size INTEGER NOT NULL,
          b_at INTEGER,
          b_path TEXT COLLATE BINARY,
          rev INTEGER NOT NULL
        )`,
      );
      this.#sql.exec(
        `CREATE TABLE rcat_owed (
          path TEXT COLLATE BINARY PRIMARY KEY NOT NULL,
          tries INTEGER NOT NULL,
          due_at INTEGER NOT NULL
        ) WITHOUT ROWID`,
      );
      this.#sql.exec("DELETE FROM rcat_meta");
      this.#sql.exec(
        "INSERT INTO rcat_meta (k, v) VALUES ('schema', ?), ('gen', ?), ('rev', '0')",
        SCHEMA,
        crypto.randomUUID().slice(0, 8),
      );
      meta = read();
    }
    this.#gen = meta.get("gen") || "";
    this.#rev = Number(meta.get("rev") || "0");
    const filled = meta.get("filled");
    this.#filled = {
      started: meta.has("filled"),
      done: filled === "done",
      after: filled?.startsWith(">") ? filled.slice(1) : "",
    };
    this.#owed = meta.has("owed");
    this.#ready = true;
  }

  #exec<T extends Record<string, SqlStorageValue>>(sql: string, ...args: unknown[]): T[] {
    this.counters.statements += 1;
    const cursor = this.#sql.exec<T>(sql, ...args);
    const rows = cursor.toArray();
    this.counters.rowsRead += cursor.rowsRead || 0;
    this.counters.rowsWritten += cursor.rowsWritten || 0;
    return rows;
  }

  #forget(): void {
    this.#ready = false;
    this.#windows = undefined;
    this.#sockets = undefined;
  }

  active(): boolean {
    this.#ensureTables();
    return this.#filled.started;
  }

  fill(): void {
    this.#ensureTables();
    while (!this.#filled.done) {
      const page = this.#deps.seed(this.#filled.after, CATALOG_LIMITS.fillPage);
      const last = page.at(-1)?.path;
      const mark = last ? `>${last}` : "done";
      const pending: PendingFrame[] = [];
      try {
        this.#ctx.storage.transactionSync(() => {
          for (const row of page) {
            try {
              this.#upsertOne(row, pending);
            } catch (error) {
              if (!(error instanceof CatalogRefusal)) throw error;
            }
          }
          this.#exec("UPDATE rcat_meta SET v = ? WHERE k = 'rev'", String(this.#rev));
          this.#exec(
            "INSERT INTO rcat_meta (k, v) VALUES ('filled', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
            mark,
          );
        });
      } catch (error) {
        this.#forget();
        throw error;
      }
      this.#filled = { started: true, done: !last, after: last || "" };
      this.#dispatch(pending);
    }
  }

  #loadWindows(): Map<number, LiveWindow> {
    this.#ensureTables();
    if (this.#windows) return this.#windows;
    const windows = new Map<number, LiveWindow>();
    this.#windows = windows;
    this.#windowIdByKey = new Map();
    this.#rangeWindowsByFact = new Map();
    this.#keysWindowsByPath = new Map();
    this.#awakeWindowId = undefined;
    const rows = this.#exec<{
      id: number;
      key: string;
      driver: number;
      size: number;
      b_at: number | null;
      b_path: string | null;
      rev: number;
    }>("SELECT id, key, driver, size, b_at, b_path, rev FROM rcat_window");
    for (const row of rows)
      this.#indexWindow(windows, {
        id: row.id,
        key: row.key,
        query: queryOfKey(row.key),
        driver: row.driver,
        size: row.size,
        // oxlint-disable-next-line iterate/simple-truthiness-check -- SQL NULL means "no bound"; a bound's own time may be 0 and its path is never empty
        bound: row.b_at === null || row.b_path === null ? null : [row.b_at, row.b_path],
        rev: row.rev,
      });
    return windows;
  }

  #indexWindow(windows: Map<number, LiveWindow>, win: LiveWindow): void {
    windows.set(win.id, win);
    this.#windowIdByKey.set(win.key, win.id);
    const into = (index: Map<string, Set<number>>, at: string) => {
      let ids = index.get(at);
      if (!ids) index.set(at, (ids = new Set()));
      ids.add(win.id);
    };
    if (win.query.kind === "range") into(this.#rangeWindowsByFact, driverFactOf(win));
    else if (win.query.kind === "keys")
      for (const path of win.query.keys) into(this.#keysWindowsByPath, path);
    else this.#awakeWindowId = win.id;
  }

  #dropWindow(win: LiveWindow): void {
    this.#loadWindows().delete(win.id);
    this.#windowIdByKey.delete(win.key);
    this.#watchers.delete(win.id);
    const out = (index: Map<string, Set<number>>, at: string) => {
      const ids = index.get(at);
      ids?.delete(win.id);
      if (ids?.size === 0) index.delete(at);
    };
    if (win.query.kind === "range") out(this.#rangeWindowsByFact, driverFactOf(win));
    else if (win.query.kind === "keys")
      for (const path of win.query.keys) out(this.#keysWindowsByPath, path);
    else this.#awakeWindowId = undefined;
    this.#exec("DELETE FROM rcat_window WHERE id = ?", win.id);
    this.counters.windowsDropped += 1;
  }

  #saveWindow(win: LiveWindow): void {
    this.#exec(
      "UPDATE rcat_window SET size = ?, b_at = ?, b_path = ?, rev = ? WHERE id = ?",
      win.size,
      win.bound ? win.bound[0] : null,
      win.bound ? win.bound[1] : null,
      win.rev,
      win.id,
    );
  }

  #rangeSql(
    query: RangeQuery,
    driver: number,
  ): { from: string; join: string; where: string[]; args: unknown[]; at: string } {
    const driven = query.predicates[driver];
    if (!driven) return { from: "rcat_row r", join: "", where: [], args: [], at: "r" };
    const where = ["f0.k = ?", "f0.v = ?"];
    const args: unknown[] = [...driven];
    query.predicates.forEach((fact, index) => {
      if (index === driver) return;
      where.push(
        "EXISTS (SELECT 1 FROM rcat_fact_path fi WHERE fi.k = ? AND fi.v = ? AND fi.path = f0.path)",
      );
      args.push(...fact);
    });
    return {
      from: `${ORDER_INDEX[query.order].facts} f0`,
      join: " JOIN rcat_row r ON r.path = f0.path",
      where,
      args,
      at: "f0",
    };
  }

  #windowSql(query: RangeQuery, driver: number): Statement {
    const { from, join, where, args, at } = this.#rangeSql(query, driver);
    return {
      sql: `SELECT ${ROW_COLUMNS} FROM ${from}${join}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY ${orderTerms(query.order, at, true)} LIMIT ?`,
      args: [...args, query.limit],
    };
  }

  #followerSql(query: RangeQuery, driver: number, bound: SortKey): Statement {
    const { from, join, where, args, at } = this.#rangeSql(query, driver);
    const after = beyond(query.order, at, true, bound);
    return {
      sql: `SELECT ${ROW_COLUMNS} FROM ${from}${join} WHERE ${[...where, after.sql].join(" AND ")} ORDER BY ${orderTerms(query.order, at, true)} LIMIT 1`,
      args: [...args, ...after.args],
    };
  }

  #edgeSql(query: RangeQuery, driver: number, bound: SortKey | null): Statement {
    const { from, where, args, at } = this.#rangeSql(query, driver);
    const before = bound ? beyond(query.order, at, false, bound) : { sql: "", args: [] };
    const conditions = [...where, before.sql].filter(Boolean);
    const column = ORDER_INDEX[query.order].column;
    return {
      sql: `SELECT ${column ? `${at}.${column}` : "0"} AS at, ${at}.path AS path FROM ${from}${conditions.length ? ` WHERE ${conditions.join(" AND ")}` : ""} ORDER BY ${orderTerms(query.order, at, false)} LIMIT 1`,
      args: [...args, ...before.args],
    };
  }

  #windowRows(query: RangeQuery, driver: number): StoredRow[] {
    const { sql, args } = this.#windowSql(query, driver);
    return this.#exec<StoredRow>(sql, ...args);
  }

  #follower(win: LiveWindow, query: RangeQuery, bound: SortKey): StoredRow | undefined {
    this.counters.seeks += 1;
    const { sql, args } = this.#followerSql(query, win.driver, bound);
    return this.#exec<StoredRow>(sql, ...args)[0];
  }

  #edge(win: LiveWindow, query: RangeQuery, bound: SortKey | null): SortKey | null {
    this.counters.seeks += 1;
    const { sql, args } = this.#edgeSql(query, win.driver, bound);
    const row = this.#exec<{ at: number; path: string }>(sql, ...args)[0];
    return row ? [row.at, row.path] : null;
  }

  #chooseDriver(query: RangeQuery): number {
    if (query.predicates.length < 2) return 0;
    let best = 0;
    let fewest = Infinity;
    query.predicates.forEach((fact, index) => {
      const counted =
        this.#exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM (SELECT 1 FROM rcat_fact_path WHERE k = ? AND v = ? LIMIT 1000)",
          ...fact,
        )[0]?.n || 0;
      if (counted < fewest) {
        fewest = counted;
        best = index;
      }
    });
    return best;
  }

  #keysRows(paths: readonly string[]): StoredRow[] {
    return this.#exec<StoredRow>(
      `SELECT ${ROW_COLUMNS} FROM rcat_row r WHERE r.path IN (SELECT value FROM json_each(?)) ORDER BY r.path`,
      JSON.stringify(paths),
    );
  }

  keep(input: CatalogRowInput): void {
    if (!this.active()) return;
    let written = true;
    try {
      this.#keepOrRefuse(input);
    } catch (error) {
      written = false;
      reportIssue("reactive-catalog.write", error, { path: input.path });
      this.#owe(input.path);
    }
    if (!this.#owed) return;
    if (written) this.#exec("DELETE FROM rcat_owed WHERE path = ?", input.path);
    this.settleOwed();
  }

  #keepOrRefuse(input: CatalogRowInput): void {
    try {
      this.upsert(input);
    } catch (error) {
      if (!(error instanceof CatalogRefusal)) throw error;
      console.info({
        event: "context.reactive-catalog-row-refused",
        path: input.path,
        message: error.message,
      });
      this.deleteMany([input.path]);
    }
  }

  #owe(path: string): void {
    const now = Date.now();
    this.#exec(
      `INSERT INTO rcat_owed (path, tries, due_at) VALUES (?, 1, ?)
       ON CONFLICT (path) DO UPDATE SET
         due_at = ? + MIN(60000 * (1 << MIN(rcat_owed.tries, 5)), 1800000),
         tries = rcat_owed.tries + 1`,
      path,
      now + 60_000,
      now,
    );
    if (!this.#owed)
      this.#exec(
        "INSERT INTO rcat_meta (k, v) VALUES ('owed', '1') ON CONFLICT (k) DO UPDATE SET v = '1'",
      );
    this.#owed = true;
  }

  settleOwed(): void {
    if (!this.active() || !this.#owed) return;
    const due = this.#exec<{ path: string }>(
      "SELECT path FROM rcat_owed WHERE tries < ? AND due_at <= ? ORDER BY due_at LIMIT 20",
      CATALOG_LIMITS.owedTries,
      Date.now(),
    );
    for (const { path } of due) {
      try {
        const row = this.#deps.row(path);
        if (row) this.#keepOrRefuse(row);
        else this.deleteMany([path]);
        this.#exec("DELETE FROM rcat_owed WHERE path = ?", path);
      } catch (error) {
        reportIssue("reactive-catalog.settle", error, { path });
        this.#owe(path);
      }
    }
    if (this.#exec("SELECT 1 AS one FROM rcat_owed LIMIT 1").length > 0) return;
    this.#exec("DELETE FROM rcat_meta WHERE k = 'owed'");
    this.#owed = false;
  }

  upsertMany(inputs: readonly CatalogRowInput[]): WriteResult {
    return this.#write((out) => inputs.filter((input) => this.#upsertOne(input, out)).length);
  }

  upsert(input: CatalogRowInput): WriteResult {
    return this.upsertMany([input]);
  }

  deleteMany(paths: readonly string[]): WriteResult {
    return this.#write((out) => paths.filter((path) => this.#deleteOne(path, out)).length);
  }

  #write(work: (out: PendingFrame[]) => number): WriteResult {
    if (!this.active()) return { rev: this.#rev, changed: 0, frames: 0, messages: 0, chars: 0 };
    const pending: PendingFrame[] = [];
    let changed = 0;
    try {
      this.#ctx.storage.transactionSync(() => {
        changed = work(pending);
        if (changed > 0)
          this.#exec("UPDATE rcat_meta SET v = ? WHERE k = 'rev'", String(this.#rev));
      });
    } catch (error) {
      this.#forget();
      throw error;
    }
    return { rev: this.#rev, changed, frames: pending.length, ...this.#dispatch(pending) };
  }

  #storedRow(path: string): (StoredRow & { facts: string }) | undefined {
    return this.#exec<StoredRow & { facts: string }>(
      "SELECT path, active_at, created_at, rev, body, facts FROM rcat_row WHERE path = ?",
      path,
    )[0];
  }

  #upsertOne(input: CatalogRowInput, out: PendingFrame[]): boolean {
    const row = RowInput.safeParse(input);
    if (!row.success)
      throw new CatalogRefusal(`not a row of the catalog: ${z.prettifyError(row.error)}`);
    const { path, activeMs: activeAt, createdMs: createdAt, ...listing } = row.data;
    const { processors, metadata } = listing;
    const body = JSON.stringify(listing);
    if (body.length > CATALOG_LIMITS.bodyChars)
      throw new CatalogRefusal(
        `the row of ${path} is longer than ${CATALOG_LIMITS.bodyChars} characters`,
      );
    const old = this.#storedRow(path);
    if (old && old.active_at === activeAt && old.created_at === createdAt && old.body === body) {
      this.counters.sameWrites += 1;
      return false;
    }
    const facts = extractFacts(path, processors, metadata);
    const oldFacts = old ? (JSON.parse(old.facts) as Fact[]) : [];
    this.#rev += 1;
    const next: StoredRow = {
      path,
      active_at: activeAt,
      created_at: createdAt,
      rev: this.#rev,
      body,
    };
    this.#exec(
      `INSERT INTO rcat_row (path, active_at, created_at, rev, body, facts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET active_at = excluded.active_at,
         created_at = excluded.created_at, rev = excluded.rev, body = excluded.body,
         facts = excluded.facts`,
      path,
      activeAt,
      createdAt,
      next.rev,
      body,
      JSON.stringify(facts),
    );
    this.#moveFacts(old, oldFacts, next, facts);
    this.counters.writes += 1;
    this.#notify(old, new Set(oldFacts.map(factId)), next, new Set(facts.map(factId)), out);
    return true;
  }

  #deleteOne(path: string, out: PendingFrame[]): boolean {
    const old = this.#storedRow(path);
    if (!old) return false;
    const oldFacts = JSON.parse(old.facts) as Fact[];
    this.#rev += 1;
    this.#exec("DELETE FROM rcat_row WHERE path = ?", path);
    this.#moveFacts(old, oldFacts, undefined, []);
    this.counters.writes += 1;
    this.#notify(old, new Set(oldFacts.map(factId)), undefined, new Set(), out);
    return true;
  }

  #moveFacts(
    old: StoredRow | undefined,
    oldFacts: readonly Fact[],
    next: StoredRow | undefined,
    nextFacts: readonly Fact[],
  ): void {
    const oldIds = new Set(oldFacts.map(factId));
    const nextIds = new Set(nextFacts.map(factId));
    for (const [order, { facts: table, column }] of Object.entries(ORDER_INDEX) as [
      CatalogOrder,
      (typeof ORDER_INDEX)[CatalogOrder],
    ][]) {
      const oldAt = old && keyOf(order, old)[0];
      const nextAt = next && keyOf(order, next)[0];
      const moved = oldAt !== nextAt;
      const at = column && ` AND ${column} = ?`;
      const out = old ? oldFacts.filter((fact) => moved || !nextIds.has(factId(fact))) : [];
      if (old && out.length > 0)
        this.#exec(
          `DELETE FROM ${table} WHERE (k, v) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))${at} AND path = ?`,
          JSON.stringify(out),
          ...(column ? [oldAt] : []),
          old.path,
        );
      const into = next ? nextFacts.filter((fact) => moved || !oldIds.has(factId(fact))) : [];
      if (next && into.length > 0)
        this.#exec(
          `INSERT INTO ${table} (k, v, ${column && `${column}, `}path) SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ${column && "?, "}? FROM json_each(?)`,
          ...(column ? [nextAt] : []),
          next.path,
          JSON.stringify(into),
        );
    }
  }

  #notify(
    old: StoredRow | undefined,
    oldFacts: ReadonlySet<string>,
    next: StoredRow | undefined,
    nextFacts: ReadonlySet<string>,
    out: PendingFrame[],
  ): void {
    const windows = this.#loadWindows();
    if (windows.size === 0) return;
    const before = out.length;
    const candidates = new Set<number>();
    const collect = (ids: ReadonlySet<number> | undefined) => {
      if (ids) for (const id of ids) candidates.add(id);
    };
    collect(this.#rangeWindowsByFact.get("*"));
    for (const fact of oldFacts) collect(this.#rangeWindowsByFact.get(fact));
    for (const fact of nextFacts) collect(this.#rangeWindowsByFact.get(fact));
    for (const id of candidates) {
      const win = windows.get(id);
      if (win?.query.kind === "range")
        this.#advance(win, win.query, old, oldFacts, next, nextFacts, out);
    }

    const path = next?.path || old?.path || "";
    for (const id of this.#keysWindowsByPath.get(path) || []) {
      const win = windows.get(id);
      if (!win) continue;
      this.counters.windowChecks += 1;
      out.push({
        windowId: id,
        from: win.rev,
        rev: this.#rev,
        del: next ? [] : [path],
        put: next ? [[path, rowJson(next)]] : [],
      });
      win.rev = this.#rev;
      this.#saveWindow(win);
    }
    if (out.length === before) this.counters.quietWrites += 1;
  }

  #advance(
    win: LiveWindow,
    query: RangeQuery,
    old: StoredRow | undefined,
    oldFacts: ReadonlySet<string>,
    next: StoredRow | undefined,
    nextFacts: ReadonlySet<string>,
    out: PendingFrame[],
  ): void {
    this.counters.windowChecks += 1;
    const matches = (facts: ReadonlySet<string>) =>
      query.predicates.every((fact) => facts.has(factId(fact)));
    const compare = (a: SortKey, b: SortKey) => compareSortKeys(query.order, a, b);
    const oldKey = old && matches(oldFacts) ? keyOf(query.order, old) : null;
    const nextKey = next && matches(nextFacts) ? keyOf(query.order, next) : null;

    const emit = (del: string[], put: StoredRow[]) => {
      out.push({
        windowId: win.id,
        from: win.rev,
        rev: this.#rev,
        del,
        put: put.map((row) => [row.path, rowJson(row)]),
      });
      win.rev = this.#rev;
      this.#saveWindow(win);
    };

    if (win.size < query.limit) {
      if (!oldKey && !nextKey) return;
      if (!nextKey || !next) {
        win.size -= 1;
        return emit([oldKey ? oldKey[1] : ""], []);
      }
      if (!oldKey) {
        win.size += 1;
        if (win.size === query.limit) win.bound = this.#edge(win, query, null);
      }
      return emit([], [next]);
    }

    const bound = win.bound;
    if (!bound) throw new Error(`the full window ${win.id} has no bound`);
    const wasIn = !!oldKey && compare(oldKey, bound) <= 0;
    if (!wasIn) {
      if (!nextKey || !next || compare(nextKey, bound) > 0) return;
      win.bound = this.#edge(win, query, bound);
      return emit([bound[1]], [next]);
    }
    if (!nextKey || !next) {
      const follower = this.#follower(win, query, bound);
      if (follower) win.bound = keyOf(query.order, follower);
      else {
        win.size -= 1;
        win.bound = null;
      }
      return emit([oldKey[1]], follower ? [follower] : []);
    }
    const moved = compare(nextKey, bound);
    const wasLast = compare(oldKey, bound) === 0;
    if (moved === 0 || (moved < 0 && !wasLast)) return emit([], [next]);
    if (moved < 0) {
      win.bound = this.#edge(win, query, bound);
      return emit([], [next]);
    }
    const follower = this.#follower(win, query, bound);
    if (!follower) throw new Error(`the window ${win.id} lost the row that moved past its bound`);
    win.bound = keyOf(query.order, follower);
    if (follower.path === next.path) return emit([], [next]);
    return emit([oldKey[1]], [follower]);
  }

  awakeWatched(): boolean {
    this.#loadWindows();
    return this.#awakeWindowId !== undefined;
  }

  awakeChanged(path: string, state: AwakeContextState | undefined): void {
    const windows = this.#loadWindows();
    const win = this.#awakeWindowId === undefined ? undefined : windows.get(this.#awakeWindowId);
    if (!win) return;
    this.#dispatch([
      {
        windowId: win.id,
        from: win.rev,
        rev: win.rev,
        del: state ? [] : [path],
        put: state ? [[path, awakeJson(path, state)]] : [],
      },
    ]);
  }

  #loadSockets(): Map<string, WatchSocket> {
    if (this.#sockets) return this.#sockets;
    this.#loadWindows();
    const sockets = new Map<string, WatchSocket>();
    this.#sockets = sockets;
    this.#watchers = new Map();
    for (const ws of this.#ctx.getWebSockets(WATCH_SOCKET_TAG)) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const attachment = WatchAttachment.safeParse(ws.deserializeAttachment()).data;
      if (!attachment) continue;
      const subs = new Map(Object.entries(attachment.subs));
      sockets.set(attachment.sid, { ws, subs });
      for (const [sub, windowId] of subs) this.#watch(windowId, attachment.sid, sub);
    }
    return sockets;
  }

  #watch(windowId: number, sid: string, sub: string): void {
    let bySocket = this.#watchers.get(windowId);
    if (!bySocket) this.#watchers.set(windowId, (bySocket = new Map()));
    let subs = bySocket.get(sid);
    if (!subs) bySocket.set(sid, (subs = new Set()));
    subs.add(sub);
  }

  #unwatch(windowId: number, sid: string, sub: string): void {
    const bySocket = this.#watchers.get(windowId);
    const subs = bySocket?.get(sid);
    subs?.delete(sub);
    if (subs?.size === 0) bySocket?.delete(sid);
    if (bySocket && bySocket.size > 0) return;
    const win = this.#loadWindows().get(windowId);
    if (win) this.#dropWindow(win);
  }

  #dispatch(pending: readonly PendingFrame[]): { messages: number; chars: number } {
    if (pending.length === 0) return { messages: 0, chars: 0 };
    const sockets = this.#loadSockets();
    const windows = this.#loadWindows();
    type Part = { rows: Map<string, string>; frames: string[]; chars: number };
    const bySocket = new Map<string, Part[]>();
    for (const frame of pending) {
      const watchers = this.#watchers.get(frame.windowId);
      if (!watchers?.size) {
        const win = windows.get(frame.windowId);
        if (win) this.#dropWindow(win);
        continue;
      }
      const tail = `,${frame.from},${frame.rev},${JSON.stringify(frame.del)},${JSON.stringify(frame.put.map(([path]) => path))}]`;
      const rowChars = frame.put.reduce((sum, [, json]) => sum + json.length, 0);
      for (const [sid, subs] of watchers) {
        let parts = bySocket.get(sid);
        if (!parts) bySocket.set(sid, (parts = [{ rows: new Map(), frames: [], chars: 0 }]));
        let part = parts[parts.length - 1];
        if (!part || part.chars > CATALOG_LIMITS.messageChars)
          parts.push((part = { rows: new Map(), frames: [], chars: 0 }));
        for (const [path, json] of frame.put) part.rows.set(path, json);
        for (const sub of subs) part.frames.push(`[${JSON.stringify(sub)}${tail}`);
        part.chars += rowChars + tail.length * subs.size;
      }
    }
    let messages = 0;
    let chars = 0;
    for (const [sid, parts] of bySocket) {
      const socket = sockets.get(sid);
      if (!socket) continue;
      parts.forEach((part, at) => {
        const more = at < parts.length - 1 ? ',"more":true' : "";
        const message = `{"gen":${JSON.stringify(this.#gen)},"rows":[${[...part.rows.values()].join(",")}],"d":[${part.frames.join(",")}]${more}}`;
        if (!this.#send(socket.ws, message)) return;
        messages += 1;
        chars += message.length;
      });
    }
    return { messages, chars };
  }

  #send(ws: WebSocket, message: string): boolean {
    try {
      ws.send(message);
      this.counters.messagesSent += 1;
      this.counters.charsSent += message.length;
      return true;
    } catch {
      return false;
    }
  }

  /** The upgrade of a watch socket: the object's end is accepted with the hibernation API. */
  acceptWatchWebSocket(): Response {
    const pair = new WebSocketPair();
    try {
      this.attachWatchSocket(pair[1]);
    } catch (error) {
      return new Response(`${error instanceof Error ? error.message : String(error)}\n`, {
        status: 503,
      });
    }
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  attachWatchSocket(ws: WebSocket): void {
    this.#ensureTables();
    this.#ctx.acceptWebSocket(ws, [WATCH_SOCKET_TAG]);
    const sid = crypto.randomUUID().slice(0, 12);
    ws.serializeAttachment({ sid, subs: {} } satisfies z.infer<typeof WatchAttachment>);
    this.#sockets?.set(sid, { ws, subs: new Map() });
    this.#send(ws, JSON.stringify({ hello: { gen: this.#gen, rev: this.#rev } }));
  }

  isWatchWebSocket(ws: WebSocket): boolean {
    return this.#ctx.getTags(ws).includes(WATCH_SOCKET_TAG);
  }

  handleWatchMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    let request: z.infer<typeof WatchRequest> | undefined;
    try {
      try {
        request = WatchRequest.parse(JSON.parse(typeof raw === "string" ? raw : ""));
      } catch {
        throw new CatalogRefusal(
          `a message is one JSON object, { op: "subscribe" | "unsubscribe", sub: a name of 1 to ${CATALOG_LIMITS.subChars} characters, query?, cursor? }`,
        );
      }
      const sockets = this.#loadSockets();
      const sid = WatchAttachment.safeParse(ws.deserializeAttachment()).data?.sid || "";
      const socket = sockets.get(sid);
      if (!socket) throw new CatalogRefusal("this socket is not a watch socket");
      socket.ws = ws;
      if (request.op === "subscribe") {
        this.#subscribe(sid, socket, request.sub, request.query, request.cursor);
        return;
      }
      const windowId = socket.subs.get(request.sub);
      socket.subs.delete(request.sub);
      ws.serializeAttachment({ sid, subs: Object.fromEntries(socket.subs) });
      if (windowId !== undefined) this.#unwatch(windowId, sid, request.sub);
      this.#send(ws, JSON.stringify({ sub: request.sub, unsubscribed: true }));
    } catch (error) {
      const kind =
        error instanceof CatalogRefusal
          ? "query"
          : error instanceof CatalogLimit
            ? "limit"
            : "failed";
      if (kind === "failed") {
        this.#forget();
        reportIssue("reactive-catalog.watch", error, { sub: request?.sub });
      }
      this.#send(
        ws,
        JSON.stringify({
          sub: request?.sub,
          kind,
          error:
            kind !== "failed" && error instanceof Error
              ? error.message
              : "the catalog failed, and its log says why",
        }),
      );
    }
  }

  #subscribe(sid: string, socket: WatchSocket, sub: string, spec: unknown, cursor: unknown): void {
    const { query, key } = normalizeQuery(spec);
    const had = socket.subs.get(sub);
    if (had === undefined && socket.subs.size >= CATALOG_LIMITS.subsPerSocket)
      throw new CatalogLimit(
        `a session holds at most ${CATALOG_LIMITS.subsPerSocket} watches: dispose one first`,
      );
    if (query.kind !== "awake") {
      this.fill();
      this.settleOwed();
    }
    const windows = this.#loadWindows();

    let win = windows.get(this.#windowIdByKey.get(key) ?? -1);
    let rows: StoredRow[] | undefined;
    if (!win) {
      if (windows.size >= CATALOG_LIMITS.windows)
        for (const stale of [...windows.values()])
          if (!this.#watchers.get(stale.id)?.size) this.#dropWindow(stale);
      if (windows.size >= CATALOG_LIMITS.windows)
        throw new CatalogLimit(
          `the catalog holds at most ${CATALOG_LIMITS.windows} different live queries`,
        );
      const driver = query.kind === "range" ? this.#chooseDriver(query) : 0;
      rows = query.kind === "range" ? this.#windowRows(query, driver) : undefined;
      const last =
        rows && query.kind === "range" && rows.length === query.limit ? rows.at(-1) : undefined;
      const bound = last && query.kind === "range" ? keyOf(query.order, last) : null;
      const made = this.#exec<{ id: number }>(
        "INSERT INTO rcat_window (key, driver, size, b_at, b_path, rev) VALUES (?, ?, ?, ?, ?, ?) RETURNING id",
        key,
        driver,
        rows?.length || 0,
        bound ? bound[0] : null,
        bound ? bound[1] : null,
        this.#rev,
      )[0];
      if (!made) throw new Error("the window was not stored");
      win = { id: made.id, key, query, driver, size: rows?.length || 0, bound, rev: this.#rev };
      this.#indexWindow(windows, win);
      this.counters.windowsMade += 1;
    }
    socket.subs.set(sub, win.id);
    socket.ws.serializeAttachment({ sid, subs: Object.fromEntries(socket.subs) });
    this.#watch(win.id, sid, sub);
    if (had !== undefined && had !== win.id) this.#unwatch(had, sid, sub);
    this.#sendAnswer(socket.ws, sub, win, cursor, rows);
  }

  #sendAnswer(
    ws: WebSocket,
    sub: string,
    win: LiveWindow,
    rawCursor: unknown,
    known?: StoredRow[],
  ): void {
    const query = win.query;
    const q = queryName(query);
    const head = `{"sub":${JSON.stringify(sub)},"q":"${q}","gen":${JSON.stringify(this.#gen)},"rev":${win.rev}`;
    if (query.kind === "awake") {
      const awake = [...this.#deps.awake()].map(([path, state]) => awakeJson(path, state));
      this.#send(ws, `${head},"full":false,"reset":[${awake.join(",")}]}`);
      return;
    }
    const rows =
      known ||
      (query.kind === "range" ? this.#windowRows(query, win.driver) : this.#keysRows(query.keys));
    const full = query.kind === "range" && rows.length === query.limit;
    const cursor = WatcherCursor.safeParse(rawCursor).data;
    if (!cursor || cursor.gen !== this.#gen || cursor.q !== q) {
      this.#send(ws, `${head},"full":${full},"reset":[${rows.map(rowJson).join(",")}]}`);
      return;
    }
    const have = new Set(cursor.have);
    const { bound } = cursor;
    const held = (row: StoredRow) =>
      row.rev <= cursor.rev &&
      (query.kind === "range"
        ? !!bound && compareSortKeys(query.order, keyOf(query.order, row), bound) <= 0
        : have.has(row.path));
    const put = rows.filter((row) => !held(row));
    this.counters.rowsNotResent += rows.length - put.length;
    this.#send(
      ws,
      `${head},"full":${full},"ids":${JSON.stringify(rows.map((row) => row.path))},"put":[${put.map(rowJson).join(",")}]}`,
    );
  }

  handleWatchClose(ws: WebSocket): void {
    try {
      ws.close(1000, "closed");
    } catch {
      // already closing
    }
    const attachment = WatchAttachment.safeParse(ws.deserializeAttachment()).data;
    if (!attachment) return;
    const sockets = this.#loadSockets();
    const subs = sockets.get(attachment.sid)?.subs || new Map(Object.entries(attachment.subs));
    sockets.delete(attachment.sid);
    for (const [sub, windowId] of subs) this.#unwatch(windowId, attachment.sid, sub);
  }

  verify(): string[] {
    const faults: string[] = [];
    for (const win of this.#loadWindows().values()) {
      if (win.query.kind !== "range") continue;
      const rows = this.#windowRows(win.query, win.driver);
      const last = rows.length === win.query.limit ? rows.at(-1) : undefined;
      const bound = last ? keyOf(win.query.order, last) : null;
      if (rows.length !== win.size || JSON.stringify(bound) !== JSON.stringify(win.bound))
        faults.push(
          `window ${win.id} ${win.key}: stored size ${win.size} bound ${JSON.stringify(win.bound)}, rows give size ${rows.length} bound ${JSON.stringify(bound)}`,
        );
      const newest = rows.reduce((max, row) => Math.max(max, row.rev), 0);
      if (newest > win.rev)
        faults.push(
          `window ${win.id}: a row of revision ${newest} is past the window's ${win.rev}`,
        );
    }
    return faults;
  }

  watches(options: { verify?: boolean; plans?: boolean } = {}): CatalogWatches {
    const windows = [...this.#loadWindows().values()];
    const sockets = this.#loadSockets();
    return {
      active: this.#filled.started,
      gen: this.#gen,
      rev: this.#rev,
      rows:
        this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rcat_row").toArray()[0]?.n || 0,
      sockets: sockets.size,
      awake: this.#deps.awake().size,
      windows: windows.map((win) => ({
        query: win.key,
        size: win.size,
        bound: win.bound,
        rev: win.rev,
        watchers: [...(this.#watchers.get(win.id)?.values() || [])].reduce(
          (sum, subs) => sum + subs.size,
          0,
        ),
      })),
      owed: this.#owed
        ? this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM rcat_owed").toArray()[0]?.n || 0
        : 0,
      counters: { ...this.counters },
      ...(options.verify && { faults: this.verify() }),
      ...(options.plans && { plans: this.#plans() }),
    };
  }

  #plans(): Record<string, string[]> {
    const plan = ({ sql, args }: Statement) =>
      this.#sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...args)
        .toArray()
        .map((row) => row.detail);
    const plans: Record<string, string[]> = {};
    const at: SortKey = [1_000, "/t"];
    for (const order of Object.keys(ORDER_INDEX) as CatalogOrder[]) {
      const queries: Record<string, RangeQuery> = {
        "no fact": { kind: "range", predicates: [], order, limit: 50 },
        "one fact": { kind: "range", predicates: [["status", "open"]], order, limit: 50 },
        "two facts": {
          kind: "range",
          predicates: [
            ["priority", "high"],
            ["status", "open"],
          ],
          order,
          limit: 50,
        },
      };
      for (const [facts, query] of Object.entries(queries)) {
        plans[`${order}, ${facts}: the window`] = plan(this.#windowSql(query, 0));
        plans[`${order}, ${facts}: the follower (the backfill)`] = plan(
          this.#followerSql(query, 0, at),
        );
        plans[`${order}, ${facts}: the row above the bound`] = plan(this.#edgeSql(query, 0, at));
        plans[`${order}, ${facts}: the last matching row`] = plan(this.#edgeSql(query, 0, null));
      }
    }
    plans["rows by key"] = plan({
      sql: `SELECT ${ROW_COLUMNS} FROM rcat_row r WHERE r.path IN (SELECT value FROM json_each(?))`,
      args: ["[]"],
    });
    return plans;
  }
}

type WriteResult = {
  rev: number;
  changed: number;
  frames: number;
  messages: number;
  chars: number;
};

const RowInput = z.looseObject({
  path: ContextPath,
  activeMs: z.number().int(),
  createdMs: z.number().int(),
  processors: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

function queryOfKey(key: string): Query {
  const stored = JSON.parse(key) as { p?: Fact[]; o?: CatalogOrder; l?: number; k?: string[] };
  if (stored.p)
    return {
      kind: "range",
      predicates: stored.p,
      order: stored.o || "active",
      limit: stored.l || 50,
    };
  return stored.k ? { kind: "keys", keys: stored.k } : { kind: "awake" };
}

function driverFactOf(win: LiveWindow): string {
  const fact = win.query.kind === "range" ? win.query.predicates[win.driver] : undefined;
  return fact ? factId(fact) : "*";
}

function awakeJson(path: string, state: AwakeContextState): string {
  const activities = activeContextActivities(state.activities);
  return JSON.stringify({ path, since: state.since, ...(activities.length > 0 && { activities }) });
}
