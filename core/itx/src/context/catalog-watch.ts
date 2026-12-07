import { RpcTarget } from "capnweb";
import { z } from "zod";
import type { CatalogCursor, CatalogFrame, CatalogQuery, CatalogStatusFrame } from "iterate/api";
import { codedError } from "iterate/lib";
import type { Caller } from "../caller.ts";
import { unavailableError } from "../unavailable.ts";
import { asked, redial } from "./redial.ts";
import { CatalogRefusal, normalizeQuery } from "./reactive-catalog.ts";
import {
  disposeRpcStub,
  RPC_STUB_PAGER_KEEPALIVE_REQUEST,
  RPC_STUB_PAGER_KEEPALIVE_RESPONSE,
} from "./rpc-stubs.ts";

export const CATALOG_WATCH_HEADER = "x-itx-catalog-watch";

const REDIAL_ROUND_MS = 60_000;
const ROUND_PAUSE_MS = 15_000;
const ROUND_PAUSE_MOST_MS = 30_000;
const ANSWER_DEADLINE_MS = 60_000;
const KEEPALIVE_EVERY_MS = 5_000;

const FIELDS_LIMIT = 32;
const FIELD_CHARS = 120;
const GROUP_CHARS = 64;

const WatchOptions = z
  .strictObject({
    cursor: z.unknown().optional(),
    fields: z
      .array(
        z
          .string()
          .max(FIELD_CHARS)
          .refine((name) => !name.startsWith(".") && !name.endsWith(".") && name.length > 0),
      )
      .min(1)
      .max(FIELDS_LIMIT)
      .optional(),
    group: z.string().min(1).max(GROUP_CHARS).optional(),
    status: z.literal(true).optional(),
  })
  .optional();

type RowFields = [field: string, keys?: string[]][];

function rowFields(names: readonly string[]): RowFields {
  const fields = new Map<string, Set<string> | null>([["path", null]]);
  for (const name of [...names].sort()) {
    const dot = name.indexOf(".");
    const field = dot < 0 ? name : name.slice(0, dot);
    const keys = fields.get(field);
    if (dot < 0 || keys === null) fields.set(field, null);
    else fields.set(field, (keys || new Set()).add(name.slice(dot + 1)));
  }
  return [...fields].map(([field, keys]) => (keys ? [field, [...keys]] : [field]));
}

function cutRow(row: unknown, fields: RowFields): Record<string, unknown> {
  const whole = (typeof row === "object" && row) || {};
  const cut: Record<string, unknown> = {};
  for (const [field, keys] of fields) {
    if (!Object.hasOwn(whole, field)) continue;
    const value = (whole as Record<string, unknown>)[field];
    if (!keys) cut[field] = value;
    else if (typeof value === "object" && value && !Array.isArray(value))
      cut[field] = Object.fromEntries(
        keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key as never]]),
      );
  }
  return cut;
}

export type CatalogWatchTicket = {
  $itxCatalogWatch: {
    query: CatalogQuery;
    cursor?: CatalogCursor;
    fields?: string[];
    group?: string;
    status?: true;
  };
};

export function refuseLoadedCode(caller: Pick<Caller, "app">, call: "watch" | "watches"): void {
  if (caller.app)
    throw codedError(
      "FORBIDDEN",
      `contexts.${call} is a session's call: loaded code reads the catalog with contexts.list(options)`,
    );
}

export function catalogWatchTicket(query: unknown, options: unknown): CatalogWatchTicket {
  const parsed = WatchOptions.safeParse(options);
  if (!parsed.success)
    throw codedError(
      "INVALID_INPUT",
      `contexts.watch(query, onFrame, { cursor?, fields?, group?, status? }) is a session's call: the callback stays at the session's end, and the options are a cursor, the fields of a row that the watcher reads (at most ${FIELDS_LIMIT} names, as "activeMs" or "metadata.status"), and the group whose frames of one write end with one frame that has no "more" (a name of 1 to ${GROUP_CHARS} characters), and status: true for a status frame while the catalog cannot be reached. Loaded code reads the catalog with contexts.list(options)`,
    );
  try {
    normalizeQuery(query);
  } catch (error) {
    if (error instanceof CatalogRefusal)
      throw codedError("INVALID_INPUT", `contexts.watch: ${error.message}`);
    throw error;
  }
  return {
    $itxCatalogWatch: {
      query: query as CatalogQuery,
      cursor: parsed.data?.cursor as CatalogCursor | undefined,
      fields: parsed.data?.fields,
      group: parsed.data?.group,
      status: parsed.data?.status,
    },
  };
}

export function isCatalogWatchTicket(value: unknown): value is CatalogWatchTicket {
  // oxlint-disable-next-line iterate/simple-truthiness-check -- an answer of any shape: a table may send `contexts` to another object, which answers what it likes
  return typeof value === "object" && value !== null && "$itxCatalogWatch" in value;
}

export class CatalogWatchHandle extends RpcTarget {
  readonly #end: () => void;
  readonly #ended: Promise<string>;
  constructor(end: () => void, ended: Promise<string>) {
    super();
    this.#end = end;
    this.#ended = ended;
  }
  ended(): Promise<string> {
    return this.#ended;
  }
  [Symbol.dispose](): void {
    this.#end();
  }
}

type FrameCallback = ((frame: CatalogFrame<unknown> | CatalogStatusFrame) => unknown) & {
  dup?(): FrameCallback;
};

type Watch = {
  query: CatalogQuery;
  onFrame: FrameCallback;
  group: string | undefined;
  status: boolean;
  gen: string;
  rev: number;
  cut?: { fields: RowFields; sent: Map<string, string>; rev: number };
  asked: boolean;
  answered?: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  end: (reason: string) => void;
};

const SocketMessage = z.union([
  z.object({
    sub: z.string(),
    q: z.string(),
    gen: z.string(),
    rev: z.number(),
    full: z.boolean(),
    reset: z.array(z.unknown()).optional(),
    ids: z.array(z.string()).optional(),
    put: z.array(z.unknown()).optional(),
  }),
  z.object({
    gen: z.string(),
    rows: z.array(z.looseObject({ path: z.string() })),
    d: z.array(
      z.tuple([z.string(), z.number(), z.number(), z.array(z.string()), z.array(z.string())]),
    ),
    more: z.literal(true).optional(),
  }),
  z.object({
    sub: z.string().optional(),
    error: z.string(),
    kind: z.enum(["query", "limit", "failed"]).optional(),
  }),
]);

type DialAnswer = { status: number; webSocket?: WebSocket | null; body?: ReadableStream | null };

export class CatalogWatchRelay {
  readonly #dial: () => Promise<DialAnswer>;
  readonly #waitUntil: (work: Promise<unknown>) => void;
  readonly #watches = new Map<string, Watch>();
  #socket: WebSocket | undefined;
  #opening: Promise<WebSocket> | undefined;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #names = 0;
  #over = false;
  #heldFrames: { sub: string; watch: Watch; frame: CatalogFrame<unknown> }[] = [];

  constructor(deps: {
    dial: () => Promise<DialAnswer>;
    waitUntil: (work: Promise<unknown>) => void;
  }) {
    this.#dial = deps.dial;
    this.#waitUntil = deps.waitUntil;
  }

  async watch(ticket: CatalogWatchTicket, onFrame: FrameCallback): Promise<CatalogWatchHandle> {
    if (this.#over) throw unavailableError("disconnected", "contexts.watch: the session ended");
    const { query, cursor, fields, group, status } = ticket.$itxCatalogWatch;
    const callback = onFrame.dup ? onFrame.dup() : onFrame;
    const sub = `w${(this.#names += 1).toString(36)}`;
    let settleEnded = (_reason: string) => {};
    const ended = new Promise<string>((resolve) => (settleEnded = resolve));
    const watch: Watch = {
      query,
      onFrame: callback,
      group,
      status: status === true,
      gen: "",
      rev: -1,
      cut: fields && { fields: rowFields(fields), sent: new Map(), rev: -1 },
      asked: false,
      end: (reason) => {
        if (this.#watches.get(sub) !== watch) return;
        this.#watches.delete(sub);
        if (watch.answered) {
          clearTimeout(watch.answered.timer);
          watch.answered.reject(unavailableError("disconnected", `contexts.watch: ${reason}`));
        }
        disposeRpcStub(callback);
        settleEnded(reason);
        if (this.#watches.size === 0) this.#closeSocket();
      },
    };
    this.#watches.set(sub, watch);
    (callback as { onRpcBroken?: (broken: () => void) => void }).onRpcBroken?.(() =>
      this.#drop(sub, "the watcher's session broke"),
    );
    try {
      const socket = await this.#open();
      await new Promise<void>((resolve, reject) => {
        watch.answered = {
          resolve,
          reject,
          timer: setTimeout(
            () =>
              reject(unavailableError("overloaded", "contexts.watch: the catalog did not answer")),
            ANSWER_DEADLINE_MS,
          ),
        };
        socket.send(JSON.stringify({ op: "subscribe", sub, query, cursor }));
        watch.asked = true;
      });
    } catch (error) {
      watch.answered = undefined;
      this.#drop(sub, "the watch was refused");
      throw error;
    }
    return new CatalogWatchHandle(() => this.#drop(sub, "the watcher ended it"), ended);
  }

  dispose(): void {
    this.#over = true;
    for (const watch of [...this.#watches.values()]) watch.end("the session ended");
    this.#closeSocket();
  }

  #drop(sub: string, reason: string): void {
    const watch = this.#watches.get(sub);
    if (!watch) return;
    try {
      this.#socket?.send(JSON.stringify({ op: "unsubscribe", sub }));
    } catch {
    }
    watch.end(reason);
  }

  #closeSocket(): void {
    clearInterval(this.#keepalive);
    this.#keepalive = undefined;
    this.#heldFrames = [];
    const socket = this.#socket;
    this.#socket = undefined;
    try {
      socket?.close(1000, "no watch is left");
    } catch {
      // already closing
    }
  }

  #open(): Promise<WebSocket> {
    if (this.#socket) return Promise.resolve(this.#socket);
    return this.#opening || this.#reach();
  }

  #attach(socket: WebSocket): void {
    this.#socket = socket;
    let unanswered = 0;
    clearInterval(this.#keepalive);
    this.#keepalive = setInterval(() => {
      if (this.#socket !== socket) return;
      if (unanswered >= 3) return this.#lost(socket, "its keepalives went unanswered");
      unanswered += 1;
      try {
        socket.send(RPC_STUB_PAGER_KEEPALIVE_REQUEST);
      } catch {
      }
    }, KEEPALIVE_EVERY_MS);
    socket.addEventListener("message", (event) => {
      unanswered = 0;
      if (this.#socket !== socket || typeof event.data !== "string") return;
      if (event.data === RPC_STUB_PAGER_KEEPALIVE_RESPONSE) return;
      this.#received(event.data);
    });
    const gone = (event: { reason?: string }) => this.#lost(socket, event.reason || "it closed");
    socket.addEventListener("close", gone);
    socket.addEventListener("error", () => gone({ reason: "it failed" }));
  }

  #lost(socket: WebSocket, why: string): void {
    if (this.#socket !== socket) return;
    this.#closeSocket();
    if (this.#over || this.#watches.size === 0) return;
    void this.#reach(why).catch(() => {});
  }

  #reach(dropped?: string): Promise<WebSocket> {
    const reaching = this.#dialUntilReached(dropped).then((socket) => {
      this.#attach(socket);
      for (const [sub, watch] of this.#watches) if (watch.asked) this.#askAgain(sub);
      return socket;
    });
    this.#opening = reaching;
    this.#waitUntil(
      reaching
        .then(
          () => {},
          () => {},
        )
        .finally(() => {
          if (this.#opening === reaching) this.#opening = undefined;
        }),
    );
    return reaching;
  }

  async #dialUntilReached(dropped: string | undefined): Promise<WebSocket> {
    const unwanted = () => this.#over || this.#watches.size === 0;
    const away = { since: Date.now(), dials: 0 };
    if (dropped) this.#tellAway(away);
    for (let round = 0; ; round += 1) {
      if (round > 0) {
        const pause = Math.min(ROUND_PAUSE_MS * 2 ** (round - 1), ROUND_PAUSE_MOST_MS);
        await asked(unwanted, Date.now() + pause);
      }
      const redialed = await redial(
        this.#dial as () => Promise<DialAnswer & { webSocket?: WebSocket | null }>,
        unwanted,
        REDIAL_ROUND_MS,
      );
      if (!redialed) throw unavailableError("disconnected", "contexts.watch: the session ended");
      away.dials += redialed.dials;
      if (!("gaveUp" in redialed)) {
        if (dropped)
          console.info({ event: "catalog-watch.redialed", why: dropped, attempt: away.dials });
        return redialed.socket;
      }
      if (redialed.refused) {
        console.error({
          event: "catalog-watch.redial-refused",
          message: "the catalog refused a session's watch socket: its watches end",
          why: dropped,
          lastFailure: redialed.gaveUp,
        });
        const reason = `the catalog refused the dial (${redialed.gaveUp}): watch again`;
        for (const watch of [...this.#watches.values()]) watch.end(reason);
        throw unavailableError("disconnected", `contexts.watch: ${reason}`);
      }
      this.#tellAway({ ...away, failure: redialed.gaveUp });
    }
  }

  #tellAway(away: { since: number; dials: number; failure?: string }): void {
    for (const watch of this.#watches.values())
      if (watch.status)
        void this.#send(watch, {
          type: "status",
          gen: watch.gen,
          rev: watch.cut ? watch.cut.rev : watch.rev,
          catalog: "redialing",
          ...away,
        });
  }

  #askAgain(sub: string): void {
    const watch = this.#watches.get(sub);
    if (!watch) return;
    watch.gen = "";
    watch.rev = -1;
    try {
      this.#socket?.send(JSON.stringify({ op: "subscribe", sub, query: watch.query }));
    } catch {
    }
  }

  #received(raw: string): void {
    let message: z.infer<typeof SocketMessage>;
    try {
      message = SocketMessage.parse(JSON.parse(raw));
    } catch {
      return;
    }
    if ("error" in message) {
      const watch = this.#watches.get(message.sub || "");
      if (!watch) return;
      if (!watch.answered) return watch.end(message.error);
      clearTimeout(watch.answered.timer);
      const text = `contexts.watch: ${message.error}`;
      watch.answered.reject(
        message.kind === "query"
          ? codedError("INVALID_INPUT", text)
          : message.kind === "limit"
            ? codedError("WATCH_LIMIT", text)
            : new Error(text),
      );
      return;
    }
    if ("d" in message) {
      const rows = new Map(message.rows.map((row) => [row.path, row]));
      for (const [sub, from, rev, del, put] of message.d) {
        const watch = this.#watches.get(sub);
        if (!watch || watch.rev < 0) continue;
        if (watch.gen !== message.gen || watch.rev !== from) {
          this.#askAgain(sub);
          continue;
        }
        watch.rev = rev;
        const change = this.#cutChange(watch, {
          from,
          rev,
          del,
          rows: put.map((path) => rows.get(path)),
        });
        if (change)
          this.#heldFrames.push({
            sub,
            watch,
            frame: { type: "change", gen: message.gen, ...change },
          });
      }
      if (message.more) return;
      const batch = this.#heldFrames.filter(({ sub, watch }) => this.#watches.get(sub) === watch);
      this.#heldFrames = [];
      const lastOfGroup = new Map(batch.map(({ watch }, at) => [watch.group, at]));
      batch.forEach(({ watch, frame }, at) =>
        this.#send(watch, at < lastOfGroup.get(watch.group)! ? { ...frame, more: true } : frame),
      );
      return;
    }
    const watch = this.#watches.get(message.sub);
    if (!watch) return;
    watch.gen = message.gen;
    watch.rev = message.rev;
    const head = { gen: message.gen, rev: message.rev, q: message.q, full: message.full };
    if (watch.cut) watch.cut = { fields: watch.cut.fields, sent: new Map(), rev: message.rev };
    const answer = this.#cutRows(watch, message.reset || message.put || []);
    const handed = this.#send(
      watch,
      message.reset
        ? { type: "reset", ...head, rows: answer }
        : { type: "resume", ...head, ids: message.ids || [], rows: answer },
    );
    const { answered } = watch;
    if (!answered) return;
    void handed.then(() => {
      if (watch.answered !== answered) return;
      clearTimeout(answered.timer);
      watch.answered = undefined;
      answered.resolve();
    });
  }

  #cutRows(watch: Watch, rows: unknown[]): unknown[] {
    const { cut } = watch;
    if (!cut) return rows;
    const changed: unknown[] = [];
    for (const row of rows) {
      const mine = cutRow(row, cut.fields);
      if (typeof mine.path !== "string") continue;
      const json = JSON.stringify(mine);
      if (cut.sent.get(mine.path) === json) continue;
      cut.sent.set(mine.path, json);
      changed.push(mine);
    }
    return changed;
  }

  #cutChange<Change extends { from: number; rev: number; del: string[]; rows: unknown[] }>(
    watch: Watch,
    change: Change,
  ): Change | undefined {
    const { cut } = watch;
    if (!cut) return change;
    for (const path of change.del) cut.sent.delete(path);
    const rows = this.#cutRows(watch, change.rows);
    if (change.del.length === 0 && rows.length === 0) return undefined;
    const from = cut.rev;
    cut.rev = change.rev;
    return { ...change, from, rows };
  }

  #send(watch: Watch, frame: CatalogFrame<unknown> | CatalogStatusFrame): Promise<void> {
    try {
      return Promise.resolve(watch.onFrame(frame)).then(disposeRpcStub, () => {});
    } catch {
      return Promise.resolve();
    }
  }
}

const relays = new WeakMap<object, CatalogWatchRelay>();

export function catalogWatchRelayOf(
  session: object,
  make: () => CatalogWatchRelay,
  register: (relay: CatalogWatchRelay) => void,
): CatalogWatchRelay {
  let relay = relays.get(session);
  if (!relay) {
    relay = make();
    relays.set(session, relay);
    register(relay);
  }
  return relay;
}
