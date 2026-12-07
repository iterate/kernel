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
import { awaitLoadedCall, isLoadedWorkerPlatformFailure } from "./context/worker-loader.ts";
import { contextAt, contexts, itxEntrypointFor, itxLoader, shareSessionEntrypoint } from "./host.ts";
import { disposeRpcStub } from "./context/rpc-stubs.ts";
import { IterateContextRpcTarget } from "./iterate-context.ts";
import {
  ADMITTED_GUEST_SOCKET_MS,
  blockWatchOf,
  PERSON_BLOCKED,
  PERSON_UNBLOCKED,
  principalOf,
} from "./person-context.ts";
import { MAX_TIMER_MS, refuseNonSessionUpgrade, SessionTeardown, serveSession } from "./session.ts";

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

const refused = (path: string) =>
  codedError("FORBIDDEN", `${path}: there is no share of yours here, or it has ended`);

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
    const main = await awaitLoadedCall(
      thing.callWithCause(cause, [["openShare", opened, { signed: share.signed }]]),
      { steps: "openShare", callerPath: path, where: "a share", loaderId: prepared.loaderId },
    );
    if (main == null)
      throw codedError("NOT_A_METHOD", `${path}: ${repo}'s ${className}.open() answered no target`);
    return { main, share };
  } catch (error) {
    if (isLoadedWorkerPlatformFailure(error)) prepared.retire();
    throw error;
  }
}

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
  const nonUpgrade = refuseNonSessionUpgrade(request, url.origin, "a share's socket");
  if (nonUpgrade) return nonUpgrade;
  if (shareProblem(path)) return new Response(`${shareProblem(path)}\n`, { status: 404 });
  return serveSession(ctx, {
    caller: { principal: null },
    endsAt:
      person.method === "guest" ? Math.max(endsAt, Date.now() + ADMITTED_GUEST_SOCKET_MS) : endsAt,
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
    return (this.#opened ??= this.#open().catch((error: unknown) => {
      this.#opened = undefined;
      throw error;
    }));
  }
  async #open() {
    const { ctx, path, person, context, teardown, end } = this.#args;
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
    let blocked = false;
    await ofThePerson
      .subscribe({
        consumes: [PERSON_BLOCKED, PERSON_UNBLOCKED],
        afterOffset: 0,
        target: new RpcStub((events: StreamEvent[]) => {
          for (const { type, source } of events)
            if (source.platform === true) blocked = type === PERSON_BLOCKED;
          if (blocked) end(1008, "your access ended");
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
