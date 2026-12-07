// shares.ts — A SHARE, OPENED: the kernel's reads and writes of a share's log, by the rules of
// iterate/shares. A raw append writes share/created and share/ended: what a share may be is
// checked here, when one is opened.
import { RpcStub, RpcTarget } from "capnweb";
import { normalizedItxExpression } from "iterate/expression";
import { codedError, errorCode } from "iterate/lib";
import { stampedExpiryOf, stampedPersonOf, type Person, type Principal } from "iterate/principal";
import {
  holds,
  isLive,
  mintsAShare,
  SHARE_ENDED,
  SHARE_JOINED,
  shareOf,
  shareProblem,
  type Share,
} from "iterate/shares";
import type { StreamEvent } from "iterate/stream/processor";
import { newChain, type Cause } from "./cause.ts";
import { sha256Hex } from "./caller.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { contextReach } from "./context/stateless-context.ts";
import { isLoadedWorkerPlatformFailure, warnIfLoadedCallHung } from "./context/worker-loader.ts";
import { contextAt, contexts, itxEntrypointFor, itxLoader, shareSessionEntrypoint } from "./host.ts";
import { disposeRpcStub } from "./context/rpc-stubs.ts";
import { IterateContextRpcTarget } from "./iterate-context.ts";
import { blockWatchOf, PERSON_BLOCKED, PERSON_UNBLOCKED, principalOf } from "./person-context.ts";
import { SessionTeardown, serveSession } from "./session.ts";

async function readShare(path: string, cause: Cause): Promise<Share | undefined> {
  const events: StreamEvent[] = [];
  for (let after = 0; ; ) {
    const page = (await contextAt(path).invoke(
      ["itx", "builtins", ["readEvents", after, 1000]],
      [],
      { principal: null, cause },
    )) as { events: StreamEvent[]; scannedThroughOffset: number; atHead: boolean };
    events.push(...structuredClone(page.events));
    if (page.atHead || page.scannedThroughOffset <= after) break;
    after = page.scannedThroughOffset;
  }
  return shareOf(path, events);
}

// One answer for a share that is not there and one that is not theirs: a holder learns nothing of
// another's share.
const refused = (path: string) =>
  codedError("FORBIDDEN", `${path}: there is no share of yours here, or it has ended`);

/** A PERSON JOINS A SHARE TO A LINK with the link's secret. Of a link "once", the first who
 *  joins holds it, and no one after them. For the platform's session (K2) to call: it names the
 *  person, so it is offered on no itx. */
export async function joinShare(args: {
  path: string;
  secret: string;
  person: Person;
  cause?: Cause;
}): Promise<Share> {
  const { path, secret, person } = args;
  const cause = args.cause ?? newChain("a share's link");
  if (shareProblem(path)) throw refused(path);
  const share = await readShare(path, cause);
  const to = share?.created.to;
  if (!share || typeof to !== "object" || !isLive(share, Date.now())) throw refused(path);
  if ((await sha256Hex(secret)) !== to.hash) throw refused(path);
  if (holds(share, person, Date.now())) return share;
  if (to.link === "once" && share.joined.length) throw refused(path);
  const joined = {
    type: SHARE_JOINED,
    payload: { person: principalOf(person) },
    // of a link "once", a second person's join is a conflict: only one is ever written
    idempotencyKey: to.link === "once" ? "share/joined" : `share/joined:${person.userId}`,
  };
  await contextAt(path)
    .invoke(["itx", "builtins", ["append", joined]], [], { principal: null, platform: true, cause })
    .catch((error: unknown) => {
      if (errorCode(error) !== "IDEMPOTENCY_CONFLICT") throw error;
    });
  const now = await readShare(path, cause);
  if (!now || !holds(now, person, Date.now())) throw refused(path);
  return now;
}

/** THE TARGET THAT A SHARE'S SESSION SERVES to `person`: the share's thing, loaded from its
 *  repo's tip, opened with `open({ args, person, share, itx })` (iterate/sdk `ShareOpened`). Its
 *  constructor gets the mind's itx, for its own acts; `itx` here is the session's, whose appends
 *  are stamped with the person and the share and whose facet calls are the person's.
 *  It runs in the Worker that asks, never in a context: a stub that came back through a Durable
 *  Object would send every one of the page's calls through it. For the platform's session (K2). */
export async function openShare(args: {
  ctx: ExecutionContext | DurableObjectState;
  path: string;
  person: Person;
  cause?: Cause;
}): Promise<{ main: unknown; share: Share }> {
  const { ctx, path, person } = args;
  const cause = args.cause ?? newChain("a share's session");
  if (shareProblem(path)) throw refused(path);
  const share = await readShare(path, cause);
  if (!share || shareProblem(path, share.created) || !holds(share, person, Date.now()))
    throw refused(path);
  const { repo, export: className, file } = share.created.thing;
  const root = DurableObjectNameCodec.stringify("/");
  const atRoot = contextReach({ namespace: contexts(), ctx }).loadedCodeAt("/", cause);
  const tip = await atRoot(normalizedItxExpression(["itx", "repos", ["get", repo], ["tip"]]));
  if (typeof tip !== "string")
    throw codedError("NOT_CREATED", `${path}: ${repo} has no commit to run`);
  const prepared = await itxLoader("a share").prepareConfinedWorker({
    iterateContextName: root,
    recoveryOwner: itxEntrypointFor(ctx, root),
    source: ["itx", "repos", ["get", repo], ["files", { commitOid: tip }]],
    cacheKey: `${repo}:${tip}`,
    mainModule: file,
    invoke: atRoot,
    where: "a share",
  });
  const principal: Principal = principalOf(person);
  try {
    // the cast: the loaded host is known here by its props alone
    const thing = (
      prepared.load().getEntrypoint as unknown as (
        name: undefined,
        options: { props: object },
      ) => { callWithCause(cause: unknown, steps: unknown[]): Promise<unknown> }
    )(undefined, {
      props: {
        itx: itxEntrypointFor(ctx, root),
        export: className,
        onBehalfOf: { principal, grant: `share:${path}` },
      },
    });
    const opened = {
      args: share.created.args ?? null,
      person: principal,
      share: path,
      itx: shareSessionEntrypoint(ctx, root, { principal, share: path }),
    };
    const main = await thing
      .callWithCause(cause, [["openShare", opened, { signed: share.signed }]])
      .catch(
        warnIfLoadedCallHung({
          steps: "openShare",
          callerPath: path,
          where: "a share",
          loaderId: prepared.loaderId,
        }),
      );
    if (main == null)
      throw codedError("NOT_A_METHOD", `${path}: ${repo}'s ${className}.open() answered no target`);
    return { main, share };
  } catch (error) {
    if (isLoadedWorkerPlatformFailure(error)) prepared.retire();
    throw error;
  }
}

// The longest delay a timer takes (2^31 − 1 ms).
const MAX_TIMER_MS = 2 ** 31 - 1;

/** A PERSON'S SOCKET OF A SHARE (`/.iterate/itx?share=<path>` of a host that serves a member's
 *  socket, ./serve-host.ts): its main is a door, `whoami()`, `open()` and `join(secret)`, and the
 *  last two answer the share's thing's target. So a link's secret never goes in a URL. The person
 *  is the one the boundary stamped on the upgrade, and the socket opens from a page of this host
 *  alone. It closes when their sign-in ends, at the share's `until`, and at a share/ended that
 *  counts, which a live subscription of the share's log pushes. */
export function shareItxSession(args: {
  ctx: ExecutionContext;
  request: Request;
  path: string;
}): Response {
  const { ctx, request, path } = args;
  const url = new URL(request.url);
  const person = stampedPersonOf(request);
  const endsAt = stampedExpiryOf(request);
  if (!person || !endsAt)
    return new Response("Sign in\n", {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Bearer realm="iterate", scope="identity"',
        "Cache-Control": "no-store",
      },
    });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("Open this path as a WebSocket: it is a share's socket.\n", {
      status: 426,
      headers: { upgrade: "websocket" },
    });
  if (request.headers.get("origin") !== url.origin)
    return new Response("This socket opens from a page of this host alone\n", { status: 403 });
  if (shareProblem(path)) return new Response(`${shareProblem(path)}\n`, { status: 404 });
  return serveSession(ctx, {
    caller: { principal: null },
    endsAt,
    endReason: "the sign-in for this session ended: sign in again",
    path,
    root: (context, teardown, end) => new ShareDoor({ ctx, path, person, context, teardown, end }),
  });
}

type DoorArgs = {
  ctx: ExecutionContext;
  path: string;
  person: Person;
  context: { subscribe(input: object): Promise<unknown> };
  teardown: SessionTeardown;
  end: (code: number, reason: string) => void;
};

class ShareDoor extends RpcTarget {
  readonly #args: DoorArgs;
  #opened?: Promise<unknown>;
  constructor(args: DoorArgs) {
    super();
    this.#args = args;
  }
  whoami() {
    return { person: principalOf(this.#args.person), share: this.#args.path };
  }
  async join(secret: unknown) {
    if (typeof secret !== "string") throw codedError("INVALID_INPUT", "join(secret): a string");
    const { path, person } = this.#args;
    await joinShare({ path, secret, person });
    return this.open();
  }
  open() {
    // one target for the socket: a second open answers the first's
    return (this.#opened ??= this.#open().catch((error: unknown) => {
      this.#opened = undefined;
      throw error;
    }));
  }
  async #open() {
    const { ctx, path, person, context, teardown, end } = this.#args;
    // the person's own context, where the auth Worker writes a block of them
    const ofThePerson = new IterateContextRpcTarget(
      contexts(),
      DurableObjectNameCodec.address(`/users/${person.userId}`),
      teardown,
      (promise) => ctx.waitUntil(promise),
      { principal: null },
    );
    const block = blockWatchOf({
      read: (after) => ofThePerson.invoke(["itx", "builtins", ["readEvents", after, 200]]),
    });
    if (await block.blockedNow()) throw refused(path);
    const { main, share } = await openShare({ ctx, path, person });
    teardown.add("share/main", { dispose: () => disposeRpcStub(main) });
    const { until } = share.created;
    // a timer waits 2^31 − 1 ms at most: a later until is armed again at that end
    const arm = (at: number) => {
      const left = at - Date.now();
      const timer = setTimeout(
        () => (left > MAX_TIMER_MS ? arm(at) : end(1008, "this share's time is over")),
        Math.max(0, Math.min(left, MAX_TIMER_MS)),
      );
      teardown.add("share/until", { dispose: () => clearTimeout(timer) });
    };
    if (until !== null) arm(until);
    // From the log's start: an end that came after the open's read is not missed.
    await context
      .subscribe({
        consumes: [SHARE_ENDED],
        afterOffset: 0,
        target: new RpcStub((events: StreamEvent[]) => {
          if (events.some((event) => event.type === SHARE_ENDED && mintsAShare(event.source)))
            end(1008, "this share has ended");
        }),
      })
      .catch((error: unknown) => {
        teardown.dispose("share/until");
        teardown.dispose("share/main");
        throw error;
      });
    // Only the platform's own fact counts, as `blockWatchOf` reads it; the last one says.
    let blocked = false;
    await ofThePerson
      .subscribe({
        consumes: [PERSON_BLOCKED, PERSON_UNBLOCKED],
        afterOffset: 0,
        target: new RpcStub((events: StreamEvent[]) => {
          for (const { type, source } of events)
            if (source.platform === true) blocked = type === PERSON_BLOCKED;
          if (blocked) end(1008, "your access ended");
          // the cast: a capnweb stub of a callback, as a page's live callback is
        }) as never,
      })
      .catch((error: unknown) => {
        teardown.dispose("share/until");
        teardown.dispose("share/main");
        throw error;
      });
    return main;
  }
}
