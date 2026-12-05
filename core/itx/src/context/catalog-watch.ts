// catalog-watch.ts — THE SESSION'S END OF A WATCH OF THE CATALOG (`itx.contexts.watch`). A client
// holds a capnweb callback and nothing else: its frames ride the connection that its session has
// already. This file is what stands between that callback and the object that owns the rows:
//
//   client ─capnweb, the session's one connection─► the session's end (../iterate-context.ts)
//   the session's end ─ONE hibernated WebSocket for all of the session's watches─► /awake
//   /awake (reactive-catalog.ts) ─a message for each write─► here ─`onFrame(frame)`─► client
//
// The socket is dialled at the session's first watch and closed with its last one, or with the
// session. It is the kernel's own dial into the context that accepts the awake sockets, as a
// context's awake socket is (awake.ts): no client, no loaded code and no other Worker can open one.
// The callback's stub lives here, in the stateless Worker, never in a Durable Object, so /awake
// hibernates under any number of watchers.
//
// A SOCKET THAT ENDS UNDER A LIVE SESSION (a deploy resets every Durable Object) is dialled again,
// and every watch is asked again with no cursor: each watcher gets a `reset` frame with the whole
// answer. A frame that does not follow the one before (`from`) is treated the same way. The dial
// goes on, backing off, for as long as the session has a watch: an outage of the catalog of any
// length ends no watch, and a watcher that asked for it (`status: true`) gets a `status` frame
// while it lasts. Only a catalog that refuses the dial ends every watch, and its handle's
// `ended()` says why.
//
// A WATCH THAT NAMES ITS FIELDS (`options.fields`) is cut down here, never in the catalog: the
// catalog keeps one window for a query, whoever watches it and whatever each watcher reads. This
// end sends such a watcher each row as its path and the named fields, and keeps what it sent for
// each path. A change of the catalog that changes none of those fields of any row, and takes no
// row out, sends the watcher nothing.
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

/** On a request to the context that accepts the awake sockets: the upgrade of a watch socket. */
export const CATALOG_WATCH_HEADER = "x-itx-catalog-watch";

/** One round of dials of a socket that dropped, as long as a lent stub's pager
 *  (rpc-stub-relay.ts). A watcher that asked for it gets a `status` frame after each round. */
const REDIAL_ROUND_MS = 60_000;
/** The pause between two rounds: from the first, doubled up to the most. */
const ROUND_PAUSE_MS = 15_000;
const ROUND_PAUSE_MOST_MS = 30_000;
/** A subscribe that the catalog does not answer in this time fails. The first watch of a mind
 *  waits for the catalog's first fill, a page of 500 rows at a time. */
const ANSWER_DEADLINE_MS = 60_000;
/** The runtime answers a keepalive for /awake, which sleeps on (the Durable Object's
 *  `setWebSocketAutoResponse`). Three in a row unanswered: the socket is dead, with no close. */
const KEEPALIVE_EVERY_MS = 5_000;

/** The most fields that a watch names, and the most characters of one name. */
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
          // a field of the row, or one key of a field that is an object: `metadata.status`
          .refine((name) => !name.startsWith(".") && !name.endsWith(".") && name.length > 0),
      )
      .min(1)
      .max(FIELDS_LIMIT)
      .optional(),
    group: z.string().min(1).max(GROUP_CHARS).optional(),
    status: z.literal(true).optional(),
  })
  .optional();

/** The fields that a watch names, in one form: each field of the row once, by name, the
 *  path first, with the keys that it is cut down to (`metadata.status` and `metadata.tags` are
 *  `["metadata", ["status", "tags"]]`), or with none for the whole field. The path is in every
 *  row, named or not. */
type RowFields = [field: string, keys?: string[]][];

function rowFields(names: readonly string[]): RowFields {
  const fields = new Map<string, Set<string> | null>([["path", null]]);
  for (const name of [...names].sort()) {
    const dot = name.indexOf(".");
    const field = dot < 0 ? name : name.slice(0, dot);
    const keys = fields.get(field);
    // the whole field is named too: it wins
    if (dot < 0 || keys === null) fields.set(field, null);
    else fields.set(field, (keys || new Set()).add(name.slice(dot + 1)));
  }
  return [...fields].map(([field, keys]) => (keys ? [field, [...keys]] : [field]));
}

/** A row cut down to the fields that its watcher names. A field that the row lacks is absent,
 *  and so is a key that the field lacks. Two rows that agree in every named field have the same
 *  JSON. */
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

/** WHAT THE BUILT-IN `contexts.watch(query, options)` ANSWERS: the query, checked, for the
 *  session's end, which alone holds a callback and a socket. The built-in is reached through a
 *  context's own table, as `contexts.list` is, so who may list may watch. A ticket is data: it
 *  opens nothing, and whoever else reads one has what it sent. */
export type CatalogWatchTicket = {
  $itxCatalogWatch: {
    query: CatalogQuery;
    cursor?: CatalogCursor;
    fields?: string[];
    group?: string;
    status?: true;
  };
};

/** WHO MAY WATCH, AND WHO MAY ASK WHAT IS WATCHED: a session that is no code's (a member's, or
 *  the platform's own). Loaded code is refused, whatever its table lets through: `watches()`
 *  names the paths and the facts that other sessions ask for, which a rule that narrows
 *  `contexts.list` for some code does not narrow. The boundary is here, by the caller, and not by
 *  the name `contexts`. */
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
      // checked above, and again by the catalog itself, which trusts no ticket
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

/** What `itx.contexts.watch` answers: a handle whose dispose ends the watch. `ended()` settles
 *  when the watch ends in any other way, with the reason: the session ended, or the catalog could
 *  not be reached again. */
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

/** A watcher's callback as this end holds it: a stub of the client's function, or the function. */
type FrameCallback = ((frame: CatalogFrame<unknown> | CatalogStatusFrame) => unknown) & {
  dup?(): FrameCallback;
};

type Watch = {
  query: CatalogQuery;
  onFrame: FrameCallback;
  /** `more` on a frame of a write says that a later frame of that write goes to a watch of this
   *  group. The watches that name none are one group. */
  group: string | undefined;
  status: boolean;
  /** Of the watch's last frame: a change must follow it. */
  gen: string;
  rev: number;
  /** Of a watch that names its fields: the fields, each path's row as the watcher has it (its
   *  JSON), and the revision of the last frame that went to the watcher. A change says that it
   *  follows that one, since the frames between changed nothing that the watcher reads. */
  cut?: { fields: RowFields; sent: Map<string, string>; rev: number };
  /** Its query went to the catalog on a socket: a socket that takes that one's place asks it
   *  again. A watch that still waits for the first socket sends its query itself. */
  asked: boolean;
  /** Settles the call that made the watch, at the catalog's first answer or its refusal. */
  answered?: {
    resolve: () => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  end: (reason: string) => void;
};

/** What the catalog sends down a watch socket (reactive-catalog.ts, "THE WIRE"). */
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
    /** More of the same write comes in the next message. */
    more: z.literal(true).optional(),
  }),
  z.object({
    sub: z.string().optional(),
    error: z.string(),
    kind: z.enum(["query", "limit", "failed"]).optional(),
  }),
]);

type DialAnswer = { status: number; webSocket?: WebSocket | null; body?: ReadableStream | null };

/** ONE SESSION'S WATCHES, over one socket into the catalog. */
export class CatalogWatchRelay {
  readonly #dial: () => Promise<DialAnswer>;
  readonly #waitUntil: (work: Promise<unknown>) => void;
  readonly #watches = new Map<string, Watch>();
  #socket: WebSocket | undefined;
  #opening: Promise<WebSocket> | undefined;
  #keepalive: ReturnType<typeof setInterval> | undefined;
  #names = 0;
  #over = false;
  /** The frames of a write that the catalog sends in several messages: they go when its last
   *  message has come, as one batch. */
  #heldFrames: { sub: string; watch: Watch; frame: CatalogFrame<unknown> }[] = [];

  constructor(deps: {
    /** The upgrade request to the context that accepts the awake sockets. */
    dial: () => Promise<DialAnswer>;
    waitUntil: (work: Promise<unknown>) => void;
  }) {
    this.#dial = deps.dial;
    this.#waitUntil = deps.waitUntil;
  }

  /** Asks the catalog to keep answering the ticket's query. Resolves when `onFrame` has RETURNED
   *  from the first frame, the answer: a watcher that awaits the call has the answer. Waiting for
   *  the function's return is what makes that true for a session that ends in another Worker,
   *  where the call's answer and a call of the function travel apart, in no order. Rejects with
   *  the catalog's reason when it refuses the query. */
  async watch(ticket: CatalogWatchTicket, onFrame: FrameCallback): Promise<CatalogWatchHandle> {
    if (this.#over) throw unavailableError("disconnected", "contexts.watch: the session ended");
    const { query, cursor, fields, group, status } = ticket.$itxCatalogWatch;
    // dup first: the stub is the call's alone, and a watch outlives the call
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
    // capnweb's death signal for the client's stub: the watch has nobody to tell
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
            // our own deadline is an overload: the caller may ask again later, never at once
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

  /** The session's end: every watch ends with it, and the socket closes. Final. */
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
      // a socket that is closing takes its queries with it
    }
    watch.end(reason);
  }

  #closeSocket(): void {
    clearInterval(this.#keepalive);
    this.#keepalive = undefined;
    // the rest of a write that this socket was sending does not come: its watches are asked again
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
      // counted before the send: a send that throws is a keepalive that nobody answers
      unanswered += 1;
      try {
        socket.send(RPC_STUB_PAGER_KEEPALIVE_REQUEST);
      } catch {
        // closing: its close event, or three unanswered keepalives, dials again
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

  /** The socket ended under watches that live: dial again, and ask every query again. A watch
   *  that starts meanwhile waits for this dial (`#open`), and dials none of its own: two sockets
   *  of one session would each get the frames of the watches that were asked on it. */
  #lost(socket: WebSocket, why: string): void {
    if (this.#socket !== socket) return;
    this.#closeSocket();
    if (this.#over || this.#watches.size === 0) return;
    void this.#reach(why).catch(() => {});
  }

  /** The socket, dialled until the catalog answers, the session has no watch left, or the catalog
   *  refuses the dial. `dropped` says why a socket that was there is gone. */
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

  /** The watcher's next frame is the whole answer: it holds a frame that the catalog's next one
   *  does not follow, or none that this socket knows of. */
  #askAgain(sub: string): void {
    const watch = this.#watches.get(sub);
    if (!watch) return;
    watch.gen = "";
    watch.rev = -1;
    try {
      this.#socket?.send(JSON.stringify({ op: "subscribe", sub, query: watch.query }));
    } catch {
      // closing: the socket's end dials again and asks again
    }
  }

  #received(raw: string): void {
    let message: z.infer<typeof SocketMessage>;
    try {
      message = SocketMessage.parse(JSON.parse(raw));
    } catch {
      // the catalog's greeting, and its word that a query is taken off: nothing for a watcher
      return;
    }
    if ("error" in message) {
      const watch = this.#watches.get(message.sub || "");
      if (!watch) return;
      if (!watch.answered) return watch.end(message.error);
      clearTimeout(watch.answered.timer);
      // Each kind has its own code, so that a watcher knows what to do: write another query,
      // dispose a watch, or read the catalog in another way (`contexts.list`). The catalog's own
      // failure has no code: it is a defect, and the catalog reported it.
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
        // a watch that waits for its answer takes no change: the answer is newer than it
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
      // ONE WRITE IS ONE BATCH, however many messages the catalog cut it into: its frames go
      // when the last message has come. `more` is over the frames that go, within a group: the
      // last one of a group to go ends its batch, whatever the catalog held for a watch that is
      // gone or is asked again.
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
    // the whole answer: what this end kept of the answer before is void. After a `resume` it
    // knows the rows of the frame alone, and the first change of any other row goes on.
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
    // the call that made the watch settles when the watcher's function has returned from this
    // frame; until then the watch's end, or the deadline, still rejects it
    void handed.then(() => {
      if (watch.answered !== answered) return;
      clearTimeout(answered.timer);
      watch.answered = undefined;
      answered.resolve();
    });
  }

  /** The rows of a frame as their watcher gets them: whole, or cut down to the fields that it
   *  names. Of those, only the rows that differ from what the watcher has. */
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

  /** A change as its watcher gets it. For a watch that names its fields: nothing, when no row
   *  left the answer and no named field of a row changed. */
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

  /** One frame to one watcher: settles when the watcher's function has returned from it, or
   *  thrown. A change waits for nobody: the catalog's next frame goes when it comes, and a
   *  function that throws is its own page's fault. */
  #send(watch: Watch, frame: CatalogFrame<unknown> | CatalogStatusFrame): Promise<void> {
    try {
      return Promise.resolve(watch.onFrame(frame)).then(disposeRpcStub, () => {});
    } catch {
      // a stub that broke: its `onRpcBroken` ends the watch
      return Promise.resolve();
    }
  }
}

const relays = new WeakMap<object, CatalogWatchRelay>();

/** The one relay of a session: every context that the session reaches by `cd` shares its
 *  teardown, and so shares the socket. `register` puts the relay's end into that teardown. */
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
