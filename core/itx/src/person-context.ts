// person-context.ts — A SIGNED-IN PERSON'S LIVE VIEW OF ONE CONTEXT (iterate/sdk `auth.personItx`):
// the socket a page of the mind's own host opens for someone who need not be a member, rooted at
// the one context the app's answer named. The root is a fixed set of calls, each spelled at the
// platform's fixed point (`itx.builtins`), so no rewrite rule of the context changes what it
// reaches, and it never hands out the context's own `itx`. It is exactly what @iterate-com/ui's
// live chat asks of a context (core/lib/src/client/react.tsx `IterateContextHandle`).
//
// WHO CALLS. The person is no member, so the calls carry no principal: the caller is the kernel's
// own unnamed one, which the platform vouches for here because this class spells every call
// itself. Reads go as that caller. A subscription goes as that caller with the person beside it
// (`onBehalfOf`, no `call` and no `run`): the context stamps the row's event with it, so the
// subscription names who holds the callback (`heldBy`). Its lease is the session's, and ends with
// it. The calls that speak to the context carry the person beside them, as a member's page does:
// a token on the call's cause that names them (on-behalf-of.ts), which every append it makes
// verifies and stamps as `source.onBehalfOf`. Each says who asked or holds, never what they may do.
//
// A PERSON METHOD. A facet may offer a person some methods: those of the object that its
// `forPerson(asked)` answers (iterate/sdk). The view takes one such call as an expression and
// sends it as the person, who is then named twice: on the kernel's own record of the call
// (`Caller.onBehalfOf`), which holds the call to what the facet offers a person and is what the
// facet's `onBehalfOf()` answers (./context/facet-host.ts `handle`); and on the token, for the
// stamp of what the facet appends. A person who is no member is named there by what another
// person's view reads of them (`asAFacetIsTold`), so no address of theirs reaches a facet's code.
// The arguments are JSON within one bound (`PERSON_METHOD_MAX_CHARS`), and functions of the page
// among them, each a live stub that the facet may call and keep (`personArgumentsOf`): a canvas
// pushes to a guest's tab as it does to a member's. What the facet says to such a function is
// the facet's own word, and is not read as the view's answers are (`asAPersonReads`). The answer
// is JSON within the same bound: no stub of the facet crosses to the page. NO COUNT is kept of a
// person's calls since 4 Dec 2026 (Jonas, of guests: "guests should be super privileged"): whom
// the app's answer let onto the context calls as often as a member does. The view decides nothing
// else of such a call: the facet does.
//
// WHO THE PERSON IS, AND WHAT THEY LEND. `whoami()` answers the person as this socket knows them
// (`{ path, principal, pageName }`; a guest is `{ kind: "guest", actor, name }`). `provide` lends a live
// stub of the page to the context, as a member's page lends its tab, so that the context's agent
// reaches the page (@iterate-com/stdlib `startPage`: `itx.page.<person>.<tab>`). Two things hold
// it to what is the person's own. THE NAME is under the person's own page name alone
// (`pageNameOf`): never a name that the context's code calls, where a lent stub would get the
// calls and their arguments, and never another person's page. THE LEND takes the name only from
// itself: its lender is the person (`lenderOf`), so a lend never replaces one that another
// lender holds. It ends with the session, and the view asks whether the person still reaches the
// context before it lends (`admissionOf`).
//
// WHAT THE VIEW APPENDS. What the context's contracts take from a person: one event whose type a
// processor's row of the context lists (`processors.enable(name, { personAppends })`), such as the
// page's presence status, what its person does, or a frame's facts. The kernel keeps no list of
// such types: the contract that reads them names them, and validates their payload. The event is
// rebuilt from its type, its payload (JSON, within `PERSON_METHOD_MAX_CHARS`) and whether it is
// ephemeral, so nothing else the page wrote (a `source`, an idempotency key) lands. The stamp
// says whose it is (no `call`, no `run`, `via.appPage`), and a reader takes the actor from the
// stamp alone, so one that names another person's row or key is nobody's. A durable one waits
// for the admission, as a message does.
// A THREAD'S VIEW takes what a row of the thread or of its context lists, as it has the context's
// admission (THE THREADS UNDER IT): a guest types in a thread with no processor there.
// AND THE STOP OF AN ANSWER, in the platform's words, which no row lists: the page writes none of
// its words, and a row that listed `agent/context-added` would let a person write any words into
// the model's input.
//
// A FIRST WORD to a context with no agent yet starts the mind's agent there, as a member's page
// does with `itx.agents.create(path)`, and is sent again once: a guest's message to the app's own
// context answers NO_FACET no more. The start is the mind's own agents app (core/lib agents
// collection.ts `create`), as the kernel's unnamed caller, so its facts are the config's and keyed:
// a second start writes nothing, and a context where another kind of agent runs refuses. A thread's
// view starts none: its first reply is the context's own facet's (THE THREADS UNDER IT).
//
// WHOM THE PERSON MAY RING. `ringable()` on the view of the app's own context answers every member
// of the mind, as a person reads people: `{ actor, name }` (Jonas, 4 Dec 2026: "guests should be
// super privileged"). The ring itself is the context's contract's, appended as any other fact.
//
// WHAT THE PERSON READS OF OTHER PEOPLE. A person who is no member (a guest among them) reads
// other people by what a page draws them with, and by nothing that is theirs alone
// (`asAPersonReads`): an id to group by, a name, whether they are a guest. Every answer of the
// view and every batch its live callback gets is read that way. A member who opens the view reads
// what a member reads anywhere. It covers what the platform stamps and the states made from it,
// not words: an address that somebody wrote into a message stays in the message.
//
// WHAT THE CHAT'S VIEW IS DRAWN WITH. The UI library's feed of an agent (/repos/stdlib
// ui/react/agent-kind-view/kinds.ts) finds the view of the agent's kind by three reads, and the view
// answers those three and no other, each by the name that a member's `itx` has for it, so a page
// hands that feed the socket as it is:
// - `kv.get("agent-kinds")`: which file each kind has, the one key of the mind's that the view reads.
// - `repos.get("/repos/config").readFile(<a file that this table names>)`: a kind's file.
// - `repos.get("/repos/<repo>").readFile(<path>.view.ts)`: a view module that one of those kinds'
//   files imports (`@repos/<repo>/<path>.view.ts`), and no other file of any repo.
// And `facets.get(name).snapshot()` is the read that `invoke` takes as text, by a member's name.
//
// WHAT A FRAME DRAWS. A guest's frame draws a widget whose `src` is a file of a repo, by the frame
// facet's `bodyOf` (/repos/stdlib frame-facet.ts), and reads it again at each commit that touches
// it. So `cd("/repos/<name>")` answers one call, `subscribe({ consumes: [commit-completed], target
// })`: that repo's commit facts, live from the log's head, and no read of its log and no write. It
// is taken while the context's frame draws a file of that repo (`frameDrawsRepo`): a widget in the
// frame facet's state whose shown fact names it as `src` and was not written through a person's
// view, which is the fact that `bodyOf` serves. The check is at the subscribe: a widget closed later
// ends no follow, which ends with the session (Jonas, 5 Dec 2026: "Share link guests must see all!!!").
//
// THE THREADS UNDER IT, when the app's answer says `threads`. A thread is the conversation under
// one message: the context `<path>/t/<offset>` (a mind's threads.ts). `cd` of such a path answers
// THIS SAME VIEW of the thread, on the same socket: the same fixed calls, the same person beside
// each, read the same way. So a thread's pane needs no page and no socket of its own.
// - WHICH PATHS: `<path>/t/<n>` alone, `n` a message's offset, one level deep. `<path>/t` is no
//   thread, and no other path under the context is reached: a context's other children are other
//   things (another agent, a widget's log). A view of a thread has no threads.
// - WHO ADMITS: ONE ADMISSION FOR THE CONTEXT AND ITS THREADS (Jonas, 4 Dec 2026). The app said
//   `threads` when the socket opened, and that is the whole admission: a thread's view has the
//   context's own gate before its writes, and the context's own `onFrame`, whose no ends the
//   socket and every thread's view with it. No facet is asked about one thread.
// - NO READ GIVES BIRTH TO A THREAD. Any call but a read, a wait or a follow into a context that
//   has no log yet makes it (./stream/stream.ts, the birth record), so before each call into a
//   thread's context the view asks the mind's catalog whether the thread is born (`threadBornOf`),
//   and refuses one that is not (`NOT_CREATED`). So A FIRST REPLY is not the view's: the thread is born as it is today,
//   by a person method of the context's own facet (a call's `threadReply`), which knows what a
//   thread may hang on. Each later reply is `agents.get(thread).message`, by the thread's view.
// - WHAT A GUEST READS OF OTHER PEOPLE THERE: what they read of them in the context itself
//   (`asAPersonReads`). The thread's view is this class with the same reading, so no call of it
//   can leave the reading out.
import { RpcTarget } from "capnweb";
import type { ContextListing, ContextListOptions, ReadEventsOptions } from "iterate/api";
import { type ItxExpression, parseItxExpressionPrefix } from "iterate/expression";
import { codedError, errorCode, releaseRpcSessions, resolveContextPath } from "iterate/lib";
import {
  asAPersonReads,
  isJsonObject,
  nameInEmail,
  stampedCallerOf,
  stampedExpiryOf,
  stampedPersonOf,
  type Person,
  type Principal,
} from "iterate/principal";
import { z } from "zod";
import type { Caller, PersonOfRequest } from "./caller.ts";
import { newChain } from "./cause.ts";
import { AWAKE_CONTEXT_PATH } from "./context/awake.ts";
import { PERSON_METHOD_MAX_CHARS } from "./context/facet-public-methods.ts";
import { DurableObjectNameCodec } from "./context/paths.ts";
import { stampCallerHeaders } from "./context/rpc-stubs.ts";
import { contexts, itxHost } from "./host.ts";
import { IterateContextRpcTarget } from "./iterate-context.ts";
import { mintOnBehalfOf } from "./on-behalf-of.ts";
import { pageNameOf } from "./page-name.ts";
import { SessionTeardown, serveSession } from "./session.ts";
import { validateReadOptions } from "./stream/stream.ts";
import { unavailableError } from "./unavailable.ts";

export { pageNameOf };

/** What the view reaches of its context: reads as the session's caller, which names nobody, a
 *  subscription as that caller with the person beside it (WHO CALLS, above), and a lend whose
 *  lender is the person (`lenderOf`). */
type ContextReach = Pick<IterateContextRpcTarget, "invoke" | "subscribe"> & {
  provide(
    name: string,
    target: Parameters<IterateContextRpcTarget["provide"]>[1],
    options: { description?: string; onlyFromItself: true },
  ): Promise<unknown>;
};
/** One call at the context that names the person as who asked; `call` names a facet call.
 *  `personMethod`: the call is one of a facet's person methods (A PERSON METHOD, above). */
type CallAsPerson = (
  expression: ItxExpression,
  call?: string,
  personMethod?: true,
) => Promise<unknown>;

/** How often a person's socket asks the named facet whether the person still reaches the
 *  context, at most (`admissionOf`). */
export const ADMITS_EVERY_MS = 5_000;
/** How long a guest's socket lasts at most, when a facet is asked whether the guest still
 *  reaches the context (`socketEndOf`). */
export const ADMITTED_GUEST_SOCKET_MS = 4 * 60 * 60_000;
/** How often such a socket reads whether an owner blocked its guest, at most (`blockWatchOf`). */
export const BLOCK_EVERY_MS = 60_000;
/** How long a socket waits at most before it asks the facet again after asks that failed: the
 *  wait doubles from `ADMITS_EVERY_MS` with each failure in a row (`admissionOf`). */
export const ADMITS_RETRY_MAX_MS = 60_000;
export const PERSON_BLOCKED = "events.iterate.com/account/person-blocked";
export const PERSON_UNBLOCKED = "events.iterate.com/account/person-unblocked";
const ACCESS_ENDED = "your access to this context ended";
const FACET_NAME = /^[A-Za-z0-9_.-]+$/;
const COMMIT_COMPLETED = "events.iterate.com/repo/commit-completed";
const REPO_PATH = /^\/repos\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/;
// /repos/stdlib ui/frame/facts.js, whose names and matcher these are.
const FRAME_FACET = "frame";
const WIDGET_SHOWN = "events.iterate.com/agent-ui/widget-shown";
const REPO_FILE =
  /^\/repos\/([a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*?)\/((?:[^/]+\/)*[^/]+\.html)$/;
// The only `invoke` texts: the seed of a live state, what changed in it since a revision, and a
// facet's state, for the chat's views.
const SNAPSHOT_TEXT =
  /^itx\.facets\.get\('([A-Za-z0-9_.-]+)'\)\.(?:(liveSnapshot|snapshot)\(\)|(liveChangesSince)\((\d{1,16})\))$/;
// The mind's key that says which file each kind has, and the repo that holds those files
// (iterate/agents kinds.ts, which writes the key at every publish).
const KINDS_KEY = "agent-kinds";
const CONFIG_REPO = "/repos/config";
// A kind file's import of a view module: `@repos/<repo>/<path>.view.ts`, of the mind's
// `/repos/<repo>`; not `import type`, which leaves no import (/repos/stdlib ui/react/agent-kind-view/view-modules.ts,
// whose matcher this is).
const VIEW_IMPORT =
  /^[ \t]*import\s+(?!type\s)[^"';]*?\bfrom\s*["']@repos\/([\w-]+)\/((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.view\.ts)["']/gm;
// The only `invoke` expression: one call of one method of a facet of this context. Whether the
// facet offers the method to a person is the kernel's to say.
const PersonMethodCall = z.tuple([
  z.literal("itx"),
  z.literal("facets"),
  z.tuple([z.literal("get"), z.string().regex(/^[A-Za-z0-9_.-]+$/)]),
  z.tuple([z.string().min(1).max(100)], z.unknown()),
]);

// A lend's options on a person's view. `onlyFromItself` is how every lend of the view is made:
// a page may say it, and cannot unsay it.
const ProvideOptions = z
  .object({
    onlyFromItself: z.literal(true).optional(),
    description: z.string().max(500).optional(),
  })
  .strict()
  .optional();

const ReadEventsArgs = z.tuple([
  z.number().optional(),
  z.number().int().nonnegative().optional(),
  z
    .object({
      includeEphemeral: z.boolean().optional(),
      types: z.unknown().optional(),
      before: z.unknown().optional(),
    })
    .strict()
    .optional(),
]);
// The page's own `name` is not taken: a name the context's processors hold would be replaced.
const SubscribeInput = z
  .object({
    name: z.string().optional(),
    consumes: z.array(z.string()).optional(),
    // where the page's read ended: the callback gets what came after it (a snapshot's offset, a
    // reconnect's cursor). No new reach: `readEvents` gives the person the same offsets.
    afterOffset: z.number().int().nonnegative().optional(),
    target: z.unknown(),
  })
  .strict();
const StopOfAnAnswer = z.tuple([
  z.object({
    type: z.literal("events.iterate.com/agent/context-added"),
    payload: z.looseObject({
      llmRequestPolicy: z.looseObject({ behaviour: z.literal("interrupt-current-request") }),
    }),
  }),
]);
// One event of a contract: its type a row lists, its payload the contract's to read.
const PersonAppend = z.tuple([
  z.strictObject({
    type: z.string().min(1).max(200),
    payload: z.unknown().optional(),
    ephemeral: z.boolean().optional(),
  }),
]);
// A message's options on a person's view: its idempotency key alone (iterate/agents `AgentMessageOptions`).
const MessageOptions = z
  .object({ key: z.string().min(1).max(200).optional() })
  .strict()
  .optional();
const MessageInput = z.union([
  z.string(),
  z
    .object({
      message: z.string(),
      files: z
        .array(
          z.object({ contentType: z.string(), filename: z.string(), data: z.unknown() }).strict(),
        )
        .optional(),
    })
    .strict(),
]);

/** The chat's stop of an answer, in the platform's own words (WHAT THE VIEW APPENDS, above). */
const STOP_OF_AN_ANSWER = {
  type: "events.iterate.com/agent/context-added",
  payload: {
    role: "developer",
    content: "The user interrupted the in-progress response from the web chat.",
    actor: { type: "user" },
    llmRequestPolicy: { behaviour: "interrupt-current-request" },
  },
};

/** A value as the view's person reads it: `asAPersonReads` for them, or as it is for a member. */
type Reads = (value: unknown) => unknown;

/** Before the view's own writes (a message to the agent, the stop of an answer, a lend): throws
 *  when the person no longer reaches the context (`admissionOf`). A facet's person method
 *  is the facet's own to refuse, and an ephemeral append writes nothing to the log. */
type Admitted = () => Promise<void>;

/** What a view of a thread adds to a view of the app's own context, and what the latter has of
 *  its threads (THE THREADS UNDER IT, above).
 *  `entered`: before EVERY call of a thread's view into the thread's context, a read among them:
 *  throws while the thread is not born (`threadBornOf`). The view of the app's own context has
 *  none: the app named a context that is.
 *  `thread`: the view of the thread on the message at that offset.
 *  `contextRows`: a thread's: the processors' rows of the context it hangs on (WHAT THE VIEW
 *  APPENDS, above).
 *  `ringable`: the app's own context's: the mind's members (WHOM THE PERSON MAY RING, above).
 *  `startAgent`: the app's own context's: starts the mind's agent there (A FIRST WORD, above). */
type Under = {
  entered?: Admitted;
  thread?: (anchor: number) => PersonContextRpcTarget;
  contextRows?: () => Promise<unknown>;
  ringable?: () => Promise<{ actor: string; name: string }[]>;
  startAgent?: () => Promise<unknown>;
  followRepo?: (repo: string, input: { consumes: string[]; target: unknown }) => Promise<unknown>;
};

/** A page's live callback as capnweb hands it over: a callable stub (context/rpc-stub-relay.ts
 *  `ClientRpcStub`). */
type LiveCallback = ((events: unknown, range: unknown) => unknown) & {
  dup(): LiveCallback;
  itxLivenessProbe(): unknown;
  onRpcBroken?(broken: () => void): void;
  [Symbol.dispose]?(): void;
};

export class PersonContextRpcTarget extends RpcTarget {
  readonly #path: string;
  readonly #who: Principal;
  readonly #context: ContextReach;
  readonly #asPerson: CallAsPerson;
  readonly #admitted: Admitted;
  readonly #thread: Under["thread"];
  readonly #contextRows: Under["contextRows"];
  readonly #ringable: Under["ringable"];
  readonly #startAgent: Under["startAgent"];
  readonly #followRepo: Under["followRepo"];
  readonly #reads: Reads;
  readonly #entered: Admitted | undefined;
  /** The view modules that the kinds' files which this view has read import: `<repo>\n<path>`. */
  readonly #viewModules = new Set<string>();
  /** The one read of every kind's file, which each ask for a view module not yet seen awaits. */
  #kindFilesRead: Promise<void> | undefined;

  /** `who`: the person, as `whoami()` answers them and as their page name is made.
   *  `reads`: how the person reads each answer and each batch of events (WHAT THE PERSON READS
   *  OF OTHER PEOPLE, above). It wraps each call into the context here, so no method below
   *  can leave it out. */
  constructor(
    path: string,
    who: Principal,
    context: ContextReach,
    asPerson: CallAsPerson,
    reads: Reads,
    admitted: Admitted = async () => {},
    under: Under = {},
  ) {
    super();
    this.#path = path;
    this.#who = who;
    this.#admitted = admitted;
    this.#thread = under.thread;
    this.#contextRows = under.contextRows;
    this.#ringable = under.ringable;
    this.#startAgent = under.startAgent;
    this.#followRepo = under.followRepo;
    this.#reads = reads;
    this.#entered = under.entered;
    // Before each call into the context, here, so no method below can leave it out.
    const { entered } = under;
    this.#context = {
      invoke: async (call, ...args) => {
        await entered?.();
        return reads(await context.invoke(call, ...args));
      },
      // what the context's callers say to the page's stub is theirs to say, as to a member's page
      provide: entered
        ? async (...lend) => {
            await entered();
            return await context.provide(...lend);
          }
        : (...lend) => context.provide(...lend),
      subscribe: (input) => {
        const lent = {
          ...input,
          // the view's own `subscribe` lets a live callback alone through
          target: readingCallback(input.target as LiveCallback, reads),
        };
        return entered ? entered().then(() => context.subscribe(lent)) : context.subscribe(lent);
      },
    };
    // A person method's answer is made JSON first (`jsonAnswerOf`), so the reading walks plain data.
    this.#asPerson = async (...call) => {
      const [, name, personMethod] = call;
      await entered?.();
      const answer = await asPerson(...call);
      return reads(personMethod ? jsonAnswerOf(answer, name || "a person method") : answer);
    };
  }

  /** Itself, for its own path; the view of a thread of its context, when the app's answer said
   *  `threads` (THE THREADS UNDER IT, above); on a socket, a repo's commit facts (WHAT A FRAME
   *  DRAWS, above); any other path is refused. */
  cd(path: `/repos/${string}`): RepoCommitsRpcTarget;
  cd(path: unknown): PersonContextRpcTarget;
  cd(path: unknown): PersonContextRpcTarget | RepoCommitsRpcTarget {
    if (typeof path === "string" && REPO_PATH.test(path) && this.#followRepo)
      return new RepoCommitsRpcTarget((input) => this.#followCommits(path, input));
    return this.#viewAt(path, "cd");
  }

  /** WHAT A FRAME DRAWS, above. */
  #followCommits(repo: string, input: unknown): Promise<unknown> {
    const { consumes, target } = wireInput(
      SubscribeInput,
      input,
      "cd(repo).subscribe({ consumes, afterOffset?, target })",
    );
    if (consumes?.length !== 1 || consumes[0] !== COMMIT_COMPLETED)
      throw codedError(
        "FORBIDDEN",
        `a person's view follows ${JSON.stringify(COMMIT_COMPLETED)} of a repo alone: subscribe({ consumes: [${JSON.stringify(COMMIT_COMPLETED)}], target })`,
      );
    if (!isLiveCallbackOf(target))
      throw codedError("FORBIDDEN", "subscribe on a person's view takes a live callback alone");
    const follow = this.#followRepo!;
    const lent = {
      consumes: [COMMIT_COMPLETED],
      target: readingCallback(target as LiveCallback, this.#reads),
    };
    return (async () => {
      await this.#entered?.();
      return await follow(repo, lent);
    })();
  }

  /** The mind's members, as a person reads people (WHOM THE PERSON MAY RING, above). */
  ringable(): Promise<{ actor: string; name: string }[]> {
    if (!this.#ringable)
      throw codedError("FORBIDDEN", "ringable() is a call of the view of the app's own context");
    return this.#ringable();
  }

  /** Who this socket's person is, the one context it reaches, and the name under which they lend
   *  (WHO THE PERSON IS, above). `pageName` is the one source of that name: a page lends under
   *  what it reads here, so no copy of `pageNameOf` in a page's code can come to disagree with
   *  it and have every lend refused. */
  whoami(): { path: string; principal: Principal; pageName: string } {
    return { path: this.#path, principal: this.#who, pageName: pageNameOf(this.#who) };
  }

  /** Lends a live stub of the page under the person's own page name
   *  (`itx.page.<person>.<tab>`, `pageNameOf`), until the handle is disposed of or the session
   *  ends. The lend takes the name only from itself, said or not (WHAT THEY LEND, above). */
  provide(name: unknown, target: unknown, options?: unknown): Promise<unknown> {
    const { description } =
      wireInput(
        ProvideOptions,
        options,
        "provide(name, target, { onlyFromItself?, description? })",
      ) ?? {};
    const own = pageNameOf(this.#who);
    const lent = nameUnder(name, own);
    if (!lent)
      throw codedError(
        "FORBIDDEN",
        `provide on a person's view lends under the person's own page name alone: ${own}.<tab>`,
      );
    // a row (an expression, or the null that removes one) is the context's own to write
    const isLiveStub = !!target && typeof target !== "string" && !Array.isArray(target);
    if (!isLiveStub)
      throw codedError("FORBIDDEN", "provide on a person's view lends a live stub alone");
    return this.#admitted().then(() =>
      // The cast: the check above left an object or a function, which is what capnweb hands
      // over for a stub, and the kernel's lend refuses anything else.
      this.#context.provide(lent, target as Parameters<ContextReach["provide"]>[1], {
        ...(description && { description }),
        onlyFromItself: true,
      }),
    );
  }

  readEvents(...args: unknown[]): Promise<unknown> {
    const parsed = wireInput(ReadEventsArgs, args, "readEvents(afterOffset?, limit?, options?)");
    if (parsed[2]) validateReadOptions(parsed[2] as ReadEventsOptions);
    while (parsed.length > 0 && parsed.at(-1) === undefined) parsed.pop();
    return this.#context.invoke(["itx", "builtins", ["readEvents", ...parsed]]);
  }

  /** A live callback alone, under a name the kernel mints, from `afterOffset` on when the page
   *  names one (else from the log's end, as the kernel's own `subscribe` has it). */
  subscribe(input: unknown) {
    const { consumes, afterOffset, target } = wireInput(
      SubscribeInput,
      input,
      "subscribe({ consumes?, afterOffset?, target })",
    );
    if (!isLiveCallbackOf(target))
      throw codedError("FORBIDDEN", "subscribe on a person's view takes a live callback alone");
    // The cast: the check above left an object or a function, which is what capnweb hands over for
    // a stub, and the kernel's lend refuses anything else.
    return this.#context.subscribe({
      consumes,
      ...(afterOffset !== undefined && { afterOffset }),
      target: target as (events: unknown[], range: unknown) => void,
    });
  }

  get subscriptions(): ListRpcTarget {
    return new ListRpcTarget(() =>
      this.#context.invoke(["itx", "builtins", "subscriptions", ["list"]]),
    );
  }

  get rpcStubs(): ListRpcTarget {
    return new ListRpcTarget(() => this.#context.invoke(["itx", "builtins", "rpcStubs", ["list"]]));
  }

  /** `facets.get(name).snapshot()`: a facet's state, as `invoke` reads it by its text. */
  get facets(): FacetsRpcTarget {
    return new FacetsRpcTarget((name) => {
      if (typeof name !== "string" || !FACET_NAME.test(name))
        throw codedError(
          "INVALID_INPUT",
          "facets.get(name) on a person's view takes a facet's name (letters, digits, _ . -), and reads its snapshot() alone",
        );
      return this.#context.invoke(["itx", "builtins", "facets", ["get", name], ["snapshot"]]);
    });
  }

  /** `kv.get("agent-kinds")` alone (WHAT THE CHAT'S VIEW IS DRAWN WITH, above). */
  get kv(): KvRpcTarget {
    return new KvRpcTarget((key) => {
      if (key !== KINDS_KEY)
        throw codedError(
          "FORBIDDEN",
          `kv on a person's view reads ${JSON.stringify(KINDS_KEY)} alone (which file each kind of agent has), not ${JSON.stringify(key)}`,
        );
      return this.#context.invoke(["itx", "builtins", "kv", ["get", KINDS_KEY]]);
    });
  }

  /** `repos.get(repo).readFile(path)` of a kind's file, and of a view module that a kind's file
   *  imports (WHAT THE CHAT'S VIEW IS DRAWN WITH, above). */
  get repos(): ReposRpcTarget {
    return new ReposRpcTarget(async (repo, path) => {
      const read = () =>
        this.#context.invoke(["itx", "builtins", "repos", ["get", repo], ["readFile", path]]);
      if (typeof repo === "string" && typeof path === "string") {
        if (this.#viewModules.has(`${repo}\n${path}`)) return await read();
        const kindFiles = await this.#kindFiles();
        if (repo === CONFIG_REPO && kindFiles.includes(path)) return this.#kindFile(path);
        // A socket that opened after the page read the kind's file (a reconnect) has not seen
        // its imports: it reads the kinds' files itself, once, before it refuses a view module.
        // Every such ask awaits the same read. A read that fails is the caller's to hear, in
        // its own words, and the next ask reads again.
        if (path.endsWith(".view.ts")) {
          this.#kindFilesRead ??= Promise.all(kindFiles.map((file) => this.#kindFile(file))).then(
            () => {},
            (error: unknown) => {
              this.#kindFilesRead = undefined;
              throw error;
            },
          );
          await this.#kindFilesRead;
          if (this.#viewModules.has(`${repo}\n${path}`)) return await read();
        }
      }
      throw codedError(
        "FORBIDDEN",
        `repos on a person's view read a kind's file (one that the mind's ${JSON.stringify(KINDS_KEY)} names, in ${CONFIG_REPO}) and a view module that such a file imports (@repos/<repo>/<path>.view.ts), not ${JSON.stringify(path)} of ${JSON.stringify(repo)}`,
      );
    });
  }

  /** A kind's file, whose imports of view modules this view may read from then on. */
  async #kindFile(path: string): Promise<unknown> {
    const text = await this.#context.invoke([
      "itx",
      "builtins",
      "repos",
      ["get", CONFIG_REPO],
      ["readFile", path],
    ]);
    if (typeof text === "string")
      for (const [, repo, module] of text.matchAll(VIEW_IMPORT))
        this.#viewModules.add(`/repos/${repo}\n${module}`);
    return text;
  }

  /** The files that the mind's kinds have. No key, or one that is no JSON record: none. */
  async #kindFiles(): Promise<string[]> {
    const text = await this.#context.invoke(["itx", "builtins", "kv", ["get", KINDS_KEY]]);
    try {
      const kinds: unknown = JSON.parse(typeof text === "string" ? text : "{}");
      return isJsonObject(kinds)
        ? Object.values(kinds).filter((file) => typeof file === "string")
        : [];
    } catch {
      return [];
    }
  }

  /** `itx.facets.get('<name>').liveSnapshot()`, `….liveChangesSince(<rev>)` or `….snapshot()`, as
   *  that exact text; or one
   *  person method of a facet, as `["itx", "facets", ["get", name], [method, ...args]]`, whose
   *  arguments are JSON and functions of the page (A PERSON METHOD, above). */
  invoke(call: unknown, ...args: unknown[]): Promise<unknown> {
    const match = typeof call === "string" && args.length === 0 && SNAPSHOT_TEXT.exec(call);
    if (match) {
      const [, facet, read, changes, rev] = match;
      return this.#context.invoke([
        "itx",
        "builtins",
        "facets",
        ["get", facet],
        changes ? [changes, Number(rev)] : [read],
      ]);
    }
    const personMethod = args.length === 0 ? PersonMethodCall.safeParse(call) : undefined;
    if (!personMethod?.success)
      throw codedError(
        "FORBIDDEN",
        'invoke on a person\'s view takes `itx.facets.get(\'<name>\').liveSnapshot()`, `….liveChangesSince(<rev>)` or `….snapshot()` as text, or one method that a facet offers a person, as ["itx", "facets", ["get", name], [method, ...args]]',
      );
    const [, , [, facet], [method, ...methodArgs]] = personMethod.data;
    const sent = personArgumentsOf(methodArgs);
    if (!sent || sent.chars > PERSON_METHOD_MAX_CHARS)
      throw codedError(
        "INVALID_INPUT",
        sent
          ? `the arguments of ${facet}.${method} are ${sent.chars} characters of JSON, over the ${PERSON_METHOD_MAX_CHARS} that a person's call may carry`
          : `the arguments of ${facet}.${method} are not JSON and functions: a person's call carries plain data and the page's own functions, never bytes, a stream or another object`,
      );
    return this.#asPerson(
      // the view's own copy of the arguments: what was measured is what the facet gets
      ["itx", "builtins", "facets", ["get", facet], [method, ...sent.args]],
      `${this.#path}#${facet}.${method}`,
      true,
    );
  }

  /** WHAT THE VIEW APPENDS, above. */
  append(...events: unknown[]): Promise<unknown> {
    if (StopOfAnAnswer.safeParse(events).success)
      return this.#admitted().then(() =>
        this.#asPerson(["itx", "builtins", ["append", STOP_OF_AN_ANSWER]]),
      );
    const parsed = PersonAppend.safeParse(events);
    if (!parsed.success)
      throw codedError(
        "FORBIDDEN",
        "append on a person's view takes one event alone, { type, payload?, ephemeral? }: one whose type a processor's row of the context lets a person append (processors.enable(name, { personAppends })), or the chat's stop of an answer (an events.iterate.com/agent/context-added with llmRequestPolicy.behaviour interrupt-current-request)",
      );
    const [{ type, payload, ephemeral }] = parsed.data;
    const sent = personArgumentsOf([payload]);
    if (!sent || sent.functions || sent.chars > PERSON_METHOD_MAX_CHARS)
      throw codedError(
        "INVALID_INPUT",
        sent && !sent.functions
          ? `the payload of ${type} is ${sent.chars} characters of JSON, over the ${PERSON_METHOD_MAX_CHARS} that a person's append may carry`
          : `the payload of ${type} is not JSON: a person's append carries plain data`,
      );
    const [json] = sent.args;
    const event = {
      type,
      ...(ephemeral && { ephemeral }),
      ...(json !== null && { payload: json }),
    };
    return (async () => {
      const rows = await Promise.all([
        this.#context.invoke(["itx", "builtins", "processors", ["list"]]),
        this.#contextRows?.(),
      ]);
      if (!rows.some((each) => personAppendsOf(each).has(type))) {
        console.warn({
          event: "person-append.refused",
          namespace: "person-context",
          message: `no processor's row lets a person append ${type}`,
          type,
          path: this.#path,
        });
        throw codedError(
          "FORBIDDEN",
          `no processor's row of ${this.#path} lets a person append ${type}: a row says so with processors.enable(name, { personAppends: [${JSON.stringify(type)}] })`,
        );
      }
      if (!ephemeral) await this.#admitted();
      return await this.#asPerson(["itx", "builtins", ["append", event]]);
    })();
  }

  get files(): FilesRpcTarget {
    return new FilesRpcTarget((file) => {
      if (
        typeof file !== "string" ||
        !file.startsWith(this.#path === "/" ? "/" : `${this.#path}/`) ||
        resolveContextPath("/", file) !== file
      )
        throw codedError(
          "FORBIDDEN",
          `files on a person's view reach a file under ${JSON.stringify(this.#path)} alone, by its plain path`,
        );
      return new FileUrlRpcTarget(() =>
        this.#context.invoke(["itx", "builtins", "files", ["get", file], ["url"]]),
      );
    });
  }

  get agents(): AgentsRpcTarget {
    return new AgentsRpcTarget((path, input, options) => {
      // a thread's agent takes words by the thread's own view
      const at = this.#viewAt(path, "agents.get");
      if (at !== this) return at.agents.get(at.#path).message(input, options);
      const words = wireInput(MessageInput, input, "agents.get(path).message(input, { key? })");
      const { key } =
        wireInput(MessageOptions, options, "agents.get(path).message(input, { key? })") ?? {};
      // The facet named `agent` of this context takes the words: the mind's own agent offers
      // `message(input, from, options)` (core/configs/default/agent/facet.ts). The sender is a
      // person, as on a member's page: `/`. A key makes a retry land once.
      const message: [string, ...unknown[]] = key
        ? ["message", words, "/", { key }]
        : ["message", words, "/"];
      const send = () =>
        this.#asPerson(
          ["itx", "builtins", "facets", ["get", "agent"], message],
          `${this.#path}#agent.message`,
        );
      // the checks above throw at once; the question to the facet comes after them
      return this.#admitted().then(() =>
        send().catch(async (error: unknown) => {
          if (errorCode(error) !== "NO_FACET" || !this.#startAgent) throw error;
          await this.#startAgent();
          return await send();
        }),
      );
    });
  }

  #viewAt(path: unknown, verb: string): PersonContextRpcTarget {
    const anchor = threadUnder(this.#path, path);
    if (this.#thread && anchor) return this.#thread(anchor);
    if (anchor)
      throw codedError(
        "FORBIDDEN",
        `${verb} on this view reaches ${JSON.stringify(this.#path)} alone, not its thread ${JSON.stringify(path)}: the app's answer did not say that this socket reaches threads (iterate/sdk auth.personItx, { threads: true })`,
      );
    if (typeof path !== "string" || resolveContextPath(this.#path, path) !== this.#path)
      throw codedError(
        "FORBIDDEN",
        `${verb} on a person's view reaches ${JSON.stringify(this.#path)}${this.#thread ? " and its threads (<path>/t/<a message's offset>)" : ""} alone, not ${JSON.stringify(path)}`,
      );
    return this;
  }
}

// capnweb exposes prototype members only, so each nested name is a class of its own.
class RepoCommitsRpcTarget extends RpcTarget {
  readonly #subscribe: (input: unknown) => Promise<unknown>;
  constructor(subscribe: (input: unknown) => Promise<unknown>) {
    super();
    this.#subscribe = subscribe;
  }
  subscribe(input: unknown): Promise<unknown> {
    return this.#subscribe(input);
  }
}

class ListRpcTarget extends RpcTarget {
  readonly #list: () => Promise<unknown>;
  constructor(list: () => Promise<unknown>) {
    super();
    this.#list = list;
  }
  list(): Promise<unknown> {
    return this.#list();
  }
}

class FacetsRpcTarget extends RpcTarget {
  readonly #snapshot: (name: unknown) => Promise<unknown>;
  constructor(snapshot: (name: unknown) => Promise<unknown>) {
    super();
    this.#snapshot = snapshot;
  }
  get(name: unknown): FacetSnapshotRpcTarget {
    return new FacetSnapshotRpcTarget(() => this.#snapshot(name));
  }
}

class FacetSnapshotRpcTarget extends RpcTarget {
  readonly #snapshot: () => Promise<unknown>;
  constructor(snapshot: () => Promise<unknown>) {
    super();
    this.#snapshot = snapshot;
  }
  /** `{ offset, state }`, as the facet's own `snapshot()` answers a member. */
  async snapshot(): Promise<unknown> {
    return await this.#snapshot();
  }
}

class KvRpcTarget extends RpcTarget {
  readonly #get: (key: unknown) => Promise<unknown>;
  constructor(get: (key: unknown) => Promise<unknown>) {
    super();
    this.#get = get;
  }
  /** The key's text, or null while the mind has none. */
  async get(key: unknown): Promise<unknown> {
    return await this.#get(key);
  }
}

class ReposRpcTarget extends RpcTarget {
  readonly #readFile: (repo: unknown, path: unknown) => Promise<unknown>;
  constructor(readFile: (repo: unknown, path: unknown) => Promise<unknown>) {
    super();
    this.#readFile = readFile;
  }
  get(repo: unknown): RepoRpcTarget {
    return new RepoRpcTarget((path) => this.#readFile(repo, path));
  }
}

class RepoRpcTarget extends RpcTarget {
  readonly #readFile: (path: unknown) => Promise<unknown>;
  constructor(readFile: (path: unknown) => Promise<unknown>) {
    super();
    this.#readFile = readFile;
  }
  /** The file's text, or null for a file that the repo does not have. */
  readFile(path: unknown): Promise<unknown> {
    return this.#readFile(path);
  }
}

class FilesRpcTarget extends RpcTarget {
  readonly #get: (file: unknown) => FileUrlRpcTarget;
  constructor(get: (file: unknown) => FileUrlRpcTarget) {
    super();
    this.#get = get;
  }
  /** Refused here, for a file outside the view. */
  get(file: unknown): FileUrlRpcTarget {
    return this.#get(file);
  }
}

class FileUrlRpcTarget extends RpcTarget {
  readonly #url: () => Promise<unknown>;
  constructor(url: () => Promise<unknown>) {
    super();
    this.#url = url;
  }
  /** A signed download URL, with its default lifetime. */
  url(): Promise<unknown> {
    return this.#url();
  }
}

class AgentsRpcTarget extends RpcTarget {
  readonly #message: (path: unknown, input: unknown, options: unknown) => Promise<unknown>;
  constructor(message: (path: unknown, input: unknown, options: unknown) => Promise<unknown>) {
    super();
    this.#message = message;
  }
  get(path: unknown): AgentRpcTarget {
    return new AgentRpcTarget((input, options) => this.#message(path, input, options));
  }
}

class AgentRpcTarget extends RpcTarget {
  readonly #message: (input: unknown, options: unknown) => Promise<unknown>;
  constructor(message: (input: unknown, options: unknown) => Promise<unknown>) {
    super();
    this.#message = message;
  }
  /** `options`: `{ key }` alone, which makes a retry land once (iterate/agents `AgentMessageOptions`). */
  message(input: unknown, options?: unknown): Promise<unknown> {
    return this.#message(input, options);
  }
}

/** A PERSON'S SOCKET (iterate/sdk `auth.personItx`). The config worker's answer asked for it and
 *  named the context; it named no caller and handed over no Request. The person is the one the
 *  boundary stamped on the Request this invocation was given, so nothing user code built or
 *  altered is read. As a member's socket (serve-host.ts `itxSession`): a WebSocket upgrade from
 *  this origin alone, ended when the person's sign-in ends; a guest's whose reach a facet is
 *  asked about lasts longer (`socketEndOf`). */
export async function personItxSession(args: {
  ctx: ExecutionContext;
  request: Request;
  path: string | null;
  /** The facet the answer named to ask `admits()` (`admissionOf`), or none. */
  admits?: string | null;
  /** The answer said that the socket also reaches the context's threads (THE THREADS UNDER IT). */
  threads?: boolean;
}): Promise<Response> {
  const { ctx, request } = args;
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
    return new Response("Open this path as a WebSocket: it is the page's view of one context.\n", {
      status: 426,
      headers: { upgrade: "websocket" },
    });
  if (request.headers.get("origin") !== url.origin)
    return new Response("This socket opens from a page of this host alone\n", { status: 403 });
  const path = canonicalPathOf(args.path);
  if (!path)
    return new Response(
      `The app's answer named no context, or no canonical path: ${JSON.stringify(args.path)}\n`,
      { status: 500 },
    );
  const { admits, threads } = args;
  const parts = personViewParts({ ctx, request, person, path, admits, threads });
  // EVERY GUEST'S SOCKET READS WHETHER AN OWNER BLOCKED THE GUEST, with a facet named or with
  // none. A guest's sign-in lasts 4 hours since 1 Dec 2026 (core/auth-worker oauth.ts), and an
  // open socket asks the auth Worker nothing: without this, a socket with no facet named would
  // outlive a block by up to 4 hours (it was 15 minutes).
  const { guest, admittedGuest, admission, block } = parts;
  // a guest who is blocked gets no socket, whatever the upgrade's stamp says
  if (guest && (await block.blockedNow()))
    return new Response("Your access ended\n", { status: 403 });
  return serveSession(ctx, {
    caller: { principal: null },
    endsAt: socketEndOf({ signInEndsAt: endsAt, admittedGuest, now: Date.now() }),
    endReason: admittedGuest
      ? "this socket was open for 4 hours: open the page again"
      : "the sign-in for this session ended: sign in again",
    onFrame: guestOnFrame({ guest, admission: admission.onFrame, block: block.onFrame }),
    root: (context, teardown) => personViewsOf(parts, context, teardown, { live: true }),
  });
}

/** A PERSON'S VIEW OF ONE CONTEXT FOR ONE REQUEST of theirs that loaded code serves (iterate/sdk
 *  `getPersonItx`): the socket's view (`personItxSession`), but for the length of a request. It
 *  reads, and calls what a facet offers a person, as the socket does; it subscribes to nothing
 *  and lends nothing, which an open socket alone holds. `admits` is asked once, before its first
 *  call, and a guest whom an owner blocked gets no view. `path`, `admits` and `threads` are the
 *  app's word, as in its answer of `auth.personItx`: the app decides that this person may have
 *  that context. */
export async function personViewOfRequest(args: {
  ctx: ExecutionContext;
  visitor: PersonOfRequest;
  path: unknown;
  options?: unknown;
}): Promise<PersonContextRpcTarget> {
  const { ctx, visitor } = args;
  if (Date.now() >= visitor.endsAt)
    throw codedError(
      "FORBIDDEN",
      "this person's view was for one request of theirs, and has ended: call getPersonItx() in the request that you serve",
    );
  const path = canonicalPathOf(typeof args.path === "string" ? args.path : null);
  if (!path)
    throw codedError(
      "INVALID_INPUT",
      `getPersonItx(path): no canonical path: ${JSON.stringify(args.path)}`,
    );
  const { admits, threads } = wireInput(
    PersonViewOptions,
    args.options ?? {},
    "getPersonItx(path, { admits?, threads? })",
  );
  const headers = new Headers();
  const { principal, grant, person } = visitor;
  stampCallerHeaders(headers, { principal, grant, person });
  const request = new Request(`https://${visitor.appPage}/`, { headers });
  const parts = personViewParts({ ctx, request, person, path, admits, threads });
  if (parts.guest && (await parts.block.blockedNow())) throw codedError("FORBIDDEN", ACCESS_ENDED);
  let admitted: Promise<void> | undefined;
  const teardown = new SessionTeardown();
  return personViewsOf(
    parts,
    new IterateContextRpcTarget(
      contexts(),
      DurableObjectNameCodec.address("/"),
      teardown,
      (promise) => ctx.waitUntil(promise),
      { principal: null },
    ),
    teardown,
    { live: false, entered: () => (admitted ??= parts.admission.gate()) },
  );
}

const PersonViewOptions = z
  .object({ admits: z.string().max(100).optional(), threads: z.boolean().optional() })
  .strict();

const noLiveView = () =>
  codedError(
    "NOT_A_METHOD",
    "a person's view for one request subscribes to nothing and lends nothing: open the page's socket for that (auth.personItx)",
  );

type PersonViewParts = ReturnType<typeof personViewParts>;

/** WHAT A PERSON'S VIEW OF `path` IS MADE OF, for the visitor that `request` stamps: who they are
 *  to the context and to a facet, how they read, the admission that `admits` names, and the
 *  threads. The socket's (`personItxSession`) and a request's (`personViewOfRequest`) alike. */
function personViewParts(args: {
  ctx: ExecutionContext;
  request: Request;
  person: Person;
  path: string;
  admits?: string | null;
  threads?: boolean;
}) {
  const { ctx, request, person, path } = args;
  const url = new URL(request.url);
  const onBehalfOf = { principal: principalOf(person), via: { appPage: url.hostname } };
  const { member, ...toAFacet } = { ...onBehalfOf, ...asAFacetIsTold(request, person) };
  const asThePersonReads = readsOf(request, person);
  /** A call as the person at `at`: the context, or a thread of it. */
  const asPersonAt =
    (at: string): CallAsPerson =>
    async (expression, call, personMethod) => {
      const { signingSecret } = itxHost();
      if (!signingSecret)
        throw new Error("this host signs no token that names a person: it sends nothing as one");
      const asked = { ...(personMethod ? toAFacet : onBehalfOf), call };
      const token = await mintOnBehalfOf(asked, await signingSecret(), Date.now());
      const caller: Caller = {
        principal: null,
        cause: { ...newChain("a person's page"), onBehalfOf: token },
        // The kernel's own record that a person asks, and whether they are a member: it holds the
        // call to person methods. The mark is here alone, never on the token.
        ...(personMethod && { onBehalfOf: { ...asked, member } }),
      };
      return new IterateContextRpcTarget(
        contexts(),
        DurableObjectNameCodec.address(at),
        new SessionTeardown(),
        (promise) => ctx.waitUntil(promise),
        caller,
      ).invoke(expression);
    };
  const asPerson = asPersonAt(path);
  const admission = admissionOf({
    facet: args.admits,
    member: !!member,
    ask: (facet) =>
      asPerson(
        ["itx", "builtins", "facets", ["get", facet], ["admits"]],
        `${path}#${facet}.admits`,
        true,
      ),
  });
  // the app's word is the whole admission to the threads: no facet is asked about one
  const threads = args.threads ? threadsOf(path) : undefined;
  /** The mind's catalog, asked as `itx.contexts.list` asks it: by a method that records no wake
   *  (./context/awake.ts), and of no thread's own context. */
  const listed = (options: ContextListOptions) =>
    contexts()
      .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
      .listContexts(options) as Promise<ContextListing[]>;
  const admittedGuest = person.method === "guest" && !!admission.onFrame;
  // the guest's own context, where the auth Worker writes a block of them
  const ofThePerson = new IterateContextRpcTarget(
    contexts(),
    DurableObjectNameCodec.address(`/users/${person.userId}`),
    new SessionTeardown(),
    (promise) => ctx.waitUntil(promise),
    { principal: null },
  );
  const block = blockWatchOf({
    read: (afterOffset) =>
      ofThePerson.invoke(["itx", "builtins", ["readEvents", afterOffset, 200]]),
  });
  return {
    ctx,
    path,
    onBehalfOf,
    asPersonAt,
    asThePersonReads,
    admission,
    threads,
    listed,
    block,
    guest: person.method === "guest",
    admittedGuest,
  };
}

/** The view of the context that `parts` names, at the top of `context`, which reads as nobody.
 *  `live`: a socket's, whose lends and subscriptions end with `teardown`; a request's has none.
 *  `entered`: before each call of every view into its context. */
function personViewsOf(
  parts: PersonViewParts,
  context: IterateContextRpcTarget,
  teardown: SessionTeardown,
  { live, entered }: { live: boolean; entered?: Admitted },
): PersonContextRpcTarget {
  const { ctx, path, onBehalfOf, asPersonAt, asThePersonReads, admission, threads, listed } = parts;
  /** The view of the context at `at`, whose subscriptions and lends end with `ends`. */
  const viewOf = (at: string, ends: SessionTeardown, under?: Under) => {
    const reads = context.cd(at);
    // The kernel's own code names the person here, so no signed token is needed, and a redial
    // hours later stamps the same holder.
    const holder = new IterateContextRpcTarget(
      contexts(),
      DurableObjectNameCodec.address(at),
      ends,
      (promise) => ctx.waitUntil(promise),
      { principal: null, onBehalfOf },
    );
    // the person's lends: who lends is the person, and a lend ends with this session
    const lender = new IterateContextRpcTarget(
      contexts(),
      DurableObjectNameCodec.address(at),
      ends,
      (promise) => ctx.waitUntil(promise),
      lenderOf(onBehalfOf),
    );
    const followRepo = async (
      repo: string,
      input: { consumes: string[]; target: unknown },
    ): Promise<unknown> => {
      if (!(await frameDrawsRepo((expression) => reads.invoke(expression), repo)))
        throw codedError(
          "FORBIDDEN",
          `a person's view follows the commits of a repo whose file the frame of ${JSON.stringify(at)} draws, and it draws none of ${JSON.stringify(repo)}`,
        );
      return await new IterateContextRpcTarget(
        contexts(),
        DurableObjectNameCodec.address(repo),
        ends,
        (promise) => ctx.waitUntil(promise),
        { principal: null, onBehalfOf },
      ).subscribe(input as Parameters<IterateContextRpcTarget["subscribe"]>[0]);
    };
    return new PersonContextRpcTarget(
      at,
      onBehalfOf.principal,
      {
        invoke: (call, ...callArgs) => reads.invoke(call, ...callArgs),
        subscribe: live ? (input) => holder.subscribe(input) : () => Promise.reject(noLiveView()),
        provide: live
          ? (name, target, options) => lender.provide(name, target, options)
          : () => Promise.reject(noLiveView()),
      },
      asPersonAt(at),
      asThePersonReads,
      admission.gate,
      live ? { ...under, followRepo } : under,
    );
  };
  const ringable = async () => {
    await entered?.();
    return ringableOf(await context.cd(path).invoke(["itx", "builtins", "members", ["list"]]));
  };
  // the mind's agents app is the root's row `itx.agents`, not a built-in (A FIRST WORD, above)
  const startAgent = () => context.invoke(["itx", "agents", ["create", path]]);
  if (!threads) return viewOf(path, teardown, { entered, ringable, startAgent });
  // One view for a thread, made at its first `cd`. Its subscriptions and lends are its own
  // and end with the session, as the context's do.
  const open = new Map<number, PersonContextRpcTarget>();
  return viewOf(path, teardown, {
    entered,
    ringable,
    startAgent,
    thread: (anchor) => {
      const held = open.get(anchor);
      if (held) return held;
      const at = threads.pathOf(anchor);
      const ends = new SessionTeardown();
      // the thread's lends are the same socket's: a call on one reads the same peer
      ends.peer = teardown.peer;
      teardown.add(`thread:${anchor}`, { dispose: () => ends.disposeAll() });
      const born = threadBornOf(at, listed);
      const view = viewOf(at, ends, {
        entered: entered
          ? async () => {
              await entered();
              await born();
            }
          : born,
        contextRows: () => context.cd(path).invoke(["itx", "builtins", "processors", ["list"]]),
      });
      open.set(anchor, view);
      return view;
    },
  });
}

const THREAD_ANCHOR = /^[1-9]\d{0,15}$/;

/** THE THREADS OF THE CONTEXT AT `root`: how a thread's path is made from a message's offset, or
 *  nothing when `root` is itself a thread, which has none (one level). */
function threadsOf(root: string): { pathOf(anchor: number): string } | undefined {
  const [anchor, t] = root.split("/").reverse();
  if (t === "t" && THREAD_ANCHOR.test(anchor || "")) return undefined;
  return { pathOf: (anchor) => `${root === "/" ? "" : root}/t/${anchor}` };
}

/** The offset of the message that the thread at `path` hangs on, when `path` is a thread of the
 *  context at `root`: `<root>/t/<n>` exactly, by its plain path or one relative to `root`. */
export function threadUnder(root: string, path: unknown): number | undefined {
  const threads = threadsOf(root);
  if (!threads || typeof path !== "string") return undefined;
  let at: string;
  try {
    at = resolveContextPath(root, path);
  } catch {
    return undefined;
  }
  const anchor = at.slice(at.lastIndexOf("/") + 1);
  if (!THREAD_ANCHOR.test(anchor) || at !== threads.pathOf(Number(anchor))) return undefined;
  return Number(anchor);
}

/** WHETHER THE THREAD AT `path` IS BORN, asked before each call into its context (NO READ GIVES
 *  BIRTH TO A THREAD, above): it throws `NOT_CREATED` while the thread is not. `list` is the
 *  mind's catalog, which answers from its own rows and wakes no context. A thread is born when
 *  its row holds an event that is not the kernel's own (`lastActivityAt`): a context that a
 *  read once made holds its birth record alone, and is no thread. A yes stands for
 *  the socket; a no is asked again at the next call, once for the calls that wait together.
 *  THE CATALOG IS BEHIND A CONTEXT'S LOG by up to about a second (./context/awake.ts): a page
 *  that opens a thread right after its first reply may get one `NOT_CREATED`, and asks again.
 *  The row is looked for among the 1,000 most recently active contexts at and under the thread. */
export function threadBornOf(
  path: string,
  list: (options: ContextListOptions) => Promise<ContextListing[]>,
): Admitted {
  let born = false;
  let asking: Promise<boolean> | undefined;
  return async () => {
    if (born) return;
    asking ??= list({ under: path, limit: 1_000 })
      .then((rows) => rows.some((row) => row.path === path && !!row.lastActivityAt))
      .finally(() => (asking = undefined));
    if (await asking) born = true;
    else
      throw codedError(
        "NOT_CREATED",
        `no such thread: ${path} has no reply yet (a first reply is the app's own to send), or its first reply is under a second old: ask again`,
        { path },
      );
  };
}

/** WHAT A PERSON'S SOCKET ASKS AT ITS FRAMES: the facet's word when one is named (`admissionOf`),
 *  and for a guest, with a facet or with none, whether an owner blocked them (`blockWatchOf`).
 *  A reason it answers ends the socket. None for a person who is no guest and names no facet. */
export function guestOnFrame(args: {
  guest: boolean;
  admission?: () => Promise<string | void>;
  block: () => Promise<string | void>;
}): (() => Promise<string | void>) | undefined {
  const { guest, admission, block } = args;
  if (!guest) return admission;
  return async () => (await admission?.()) || (await block());
}

/** WHEN A PERSON'S SOCKET ENDS AT THE LATEST. A sign-in's end ends the socket. One case differs:
 *  a GUEST whose reach a facet is asked about (`admissionOf`: the app's answer named `admits`).
 *  A guest's sign-in on an app's host is renewed only by a page load
 *  (core/auth-worker/src/guest-sign-in.ts). It lasted 15 minutes until 1 Dec 2026, so its end
 *  cut every guest out of a call four times an hour, while the call's own check said that the
 *  guest was still in; it lasts 4 hours now, and this rule still holds a socket that was opened
 *  late in a sign-in. For such a socket the
 *  facet's answer is what ends it (asked on the socket's traffic at most every `ADMITS_EVERY_MS`,
 *  and a session with no traffic is probed, which is traffic): a link that ends, ends the socket.
 *  The sign-in's renewal is not asked while the socket is open, so the socket itself reads
 *  whether an owner blocked the guest (`blockWatchOf`): a block ends it about a minute and a
 *  half later, at the latest. The bound is 4 hours, as long as a member's relay credentials
 *  last in a call.
 *  A member, a person who proved an address, and a guest's socket with no facet named end with
 *  the sign-in, as before; such a guest's socket reads the block too (`guestOnFrame`). */
export function socketEndOf(args: {
  signInEndsAt: number;
  admittedGuest: boolean;
  now: number;
}): number {
  return args.admittedGuest ? args.now + ADMITTED_GUEST_SOCKET_MS : args.signInEndsAt;
}

/** A BLOCK ENDS A GUEST'S OPEN SOCKET. An owner's block ends the guest's tokens at once, and a
 *  socket that outlives the sign-in asks for no token again. The auth Worker writes a block, and
 *  its end, on the guest's own context (`/users/<id>`, core/auth-worker/src/members.ts), and
 *  `read` reads that log from an offset on. Whether the guest is blocked is what the log says
 *  last: no clock is compared. ONLY THE PLATFORM'S OWN FACT COUNTS (`source.platform`, which the
 *  mind Worker stamps on what the auth Worker's answer carries and on nothing else): anyone who
 *  can append to the mind can write an event of these types on that context, and such an event
 *  neither ends a guest's socket nor hides an owner's block from it.
 *  - `blockedNow` reads the log at the open: a guest who is blocked gets no socket, also when the
 *    upgrade was stamped a moment before the block.
 *  - `onFrame` reads on the socket's traffic, at most every `BLOCK_EVERY_MS`. A socket has a frame
 *    every 30 to 40 s or is ended (./end-when-silent.ts), so a block ends the session about a
 *    minute and a half after it is in the log, at the latest. It is final.
 *  - A READ THAT FAILS SAYS NOTHING, however many fail in a row: a mind that is overloaded puts
 *    no guest out of a call. The block alone ends the session, at the first read that answers.
 *  What this cannot see: a block whose fact never reached the mind (the auth Worker's facts are
 *  delivered best effort, iterate/facts), and a block while no read answers. Such a guest's
 *  socket ends by the facet's no or the socket's own bound (`socketEndOf`), and they come in
 *  nowhere again. */
export function blockWatchOf(args: {
  read: (afterOffset: number) => Promise<unknown>;
  now?: () => number;
}) {
  const now = args.now || Date.now;
  const Page = z.object({
    events: z.array(
      z
        .object({
          type: z.string(),
          source: z.object({ platform: z.unknown().optional() }).loose().optional(),
        })
        .loose(),
    ),
    scannedThroughOffset: z.number(),
    atHead: z.boolean(),
  });
  let after = 0;
  let askedAt = 0;
  let blocked = false;
  let ended = false;
  const look = async () => {
    askedAt = now();
    // at most 10 pages a look: a log longer than that is read on at the next one
    for (let pages = 0; pages < 10; pages += 1) {
      const page = Page.safeParse(await args.read(after).catch(() => null));
      // a read that failed: what was read before stands, and the next look reads from there
      if (!page.success) return;
      for (const event of page.data.events) {
        // the platform's own append alone (core/itx/src/caller.ts stamps it, and nobody else
        // can): a fact of these types that a member or loaded code wrote says nothing here
        if (event.source?.platform !== true) continue;
        if (event.type === PERSON_BLOCKED) blocked = true;
        else if (event.type === PERSON_UNBLOCKED) blocked = false;
      }
      after = Math.max(after, page.data.scannedThroughOffset);
      if (page.data.atHead) return;
    }
  };
  return {
    blockedNow: async () => {
      await look();
      return blocked;
    },
    onFrame: async () => {
      if (!ended && now() - askedAt >= BLOCK_EVERY_MS) {
        await look();
        ended = blocked;
      }
      if (ended) return ACCESS_ENDED;
    },
  };
}

/** ADMITS: whether a person who is no member still reaches the context, by the facet the app's
 *  answer named (iterate/sdk `auth.personItx`, `admits`). `ask` calls that facet's person method
 *  `admits()` as the person. `gate` asks before each of the view's own writes and refuses on a no;
 *  `onFrame` asks on the socket's traffic at most every `ADMITS_EVERY_MS` and ends the session on a
 *  no. A NO IS AN ANSWER: any answer but `true`. It is final, and so is a name that is no facet's
 *  name. AN ASK THAT FAILS (a throw: an overload, a timeout, a lost connection) IS NO ANSWER, once
 *  the facet has said yes on this socket: it ends nothing, however many fail in a row, and the
 *  socket asks again after a wait that doubles up to `ADMITS_RETRY_MAX_MS`. The write that asked
 *  is refused as `UNAVAILABLE`, to be sent again: no write goes through without a yes. What then
 *  ends the socket of a guest whose facet cannot be asked is an owner's block (`blockWatchOf`) or
 *  the socket's own bound (`socketEndOf`). BEFORE THE FIRST YES A THROW IS A NO: a facet that is
 *  not there, or has no `admits()`, never leaves a socket open. A member, or an answer that named
 *  no facet, is never asked: then there is no `onFrame`, and the gate lets every write through. */
export function admissionOf(args: {
  facet: string | null | undefined;
  member: boolean;
  ask: (facet: string) => Promise<unknown>;
  now?: () => number;
}) {
  const now = args.now || Date.now;
  const named = !args.member && !!args.facet;
  const facet = named && FACET_NAME.test(args.facet!) ? args.facet! : null;
  // a name that is no facet's name is a no: a typo in an app never leaves the socket open
  let refused = named && !facet;
  let askedAt = now();
  let saidYes = false;
  let failures = 0;
  /** `true`, `false` (a no, final), or nothing: the ask failed after a yes, and says nothing. */
  const admitted = async (): Promise<boolean | undefined> => {
    if (refused) return false;
    if (!facet) return true;
    const asked = await args.ask(facet).then(
      (answer) => ({ answer }),
      (error: unknown) => (errorCode(error) === "FORBIDDEN" ? { answer: false } : undefined),
    );
    // a no only ever sets it: an answer that comes later, from a check that started earlier,
    // never clears it
    if (refused) return false;
    if (asked?.answer === true) {
      saidYes = true;
      failures = 0;
      return true;
    }
    if (asked || !saidYes) {
      refused = true;
      return false;
    }
    failures += 1;
  };
  return {
    gate: async () => {
      const answer = await admitted();
      if (answer === false) throw codedError("FORBIDDEN", ACCESS_ENDED);
      if (!answer)
        throw unavailableError(
          "overloaded",
          "whether you still reach this context could not be asked: send it again",
        );
    },
    onFrame: named
      ? async () => {
          const wait = Math.min(ADMITS_EVERY_MS * 2 ** failures, ADMITS_RETRY_MAX_MS);
          if (!refused && now() - askedAt < wait) return;
          askedAt = now();
          if ((await admitted()) === false) return ACCESS_ENDED;
        }
      : undefined,
  };
}

/** HOW THE VIEW'S PERSON READS. The boundary stamps a principal beside the person for a member
 *  alone (core/boundary-worker/src/stamp.ts): a member reads here what they read in their own
 *  session. Anyone else, a guest among them, reads as `asAPersonReads` says. */
export function readsOf(request: Request, person: Person): Reads {
  return stampedCallerOf(request).principal
    ? (value) => value
    : (value) => asAPersonReads(value, person.userId);
}

/** WHO A FACET IS TOLD ASKED, for a person method. A member is told whole, as in their own
 *  session, and marked a member: the boundary stamps a principal beside the person for a member
 *  alone (`readsOf`). Anyone else is told as another person's view reads them (`asAPersonReads`):
 *  their id, their name, and whether they are a guest. The token of such a call holds the same
 *  principal, because loaded code can read the token on its cause, and never the mark. */
export function asAFacetIsTold(
  request: Request,
  person: Person,
): { principal: Principal; member?: true } {
  const principal = principalOf(person);
  if (stampedCallerOf(request).principal) return { principal, member: true };
  // No viewer is "": the person is read as someone else reads them. The cast: `asAPersonReads`
  // answers `unknown`, and of a principal it keeps `actor` and drops or adds only optional fields.
  return { principal: asAPersonReads(principal, "") as Principal };
}

/** ONE VALUE OF A JSON WALK: a leaf that JSON holds (text, a finite number, a boolean, null), an
 *  absent value, which JSON leaves out, or an array or a plain object, whose members the walk
 *  visits next. A guard and no schema: it runs for every value of up to 8 MiB that a person sent. */
function isJsonNode(value: unknown): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
    case "undefined":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      // null, an array, or a plain object; never an instance of a class (bytes, a stream, a date
      // that has no text)
      return !value || Array.isArray(value) || isJsonObject(value);
    default:
      return false;
  }
}

/** A value's JSON text, or "" when it is not what JSON holds: text, finite numbers, booleans,
 *  null, and arrays and plain objects of these, with no cycle and no depth that the runtime cannot
 *  walk. As JSON has it, an absent value is left out of an object and is null in an array, and a
 *  date is its text. */
function jsonOf(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (!isJsonNode(item)) throw new TypeError("not JSON");
      return item;
    });
    return json || "";
  } catch {
    // the replacer's refusal, or the runtime's own of a cycle or of too deep a value
    return "";
  }
}

/** A function among a person method's arguments, while the rest is measured as JSON. */
class FunctionOfThePage {
  readonly sent: unknown;
  constructor(sent: unknown) {
    this.sent = sent;
  }
}

/** A PERSON METHOD'S ARGUMENTS, AS THE FACET GETS THEM: the view's own copy of what JSON holds
 *  (`isJsonNode`), with each function of the page in its place, and the characters of its JSON,
 *  in which a function counts as a null. Nothing when a value is anything else (bytes, a stream,
 *  an instance of a class), or has a cycle or a depth that the runtime cannot walk. As JSON has
 *  it, an absent value is left out of an object and is null in an array.
 *  A function is what capnweb hands over for a callback or a target of the page: a callable stub.
 *  It is never read here, not even by `JSON.stringify`, which asks every object for a `toJSON`
 *  and so would call the page. It goes to the facet as a member's goes, and lasts as long: the
 *  session lets it go when the call returns, unless the facet kept it (`dup()`). */
function personArgumentsOf(
  methodArgs: unknown[],
): { args: unknown[]; chars: number; functions: number } | undefined {
  const above = new Set<unknown>();
  let functions = 0;
  const copyOf = (value: unknown, inArray: boolean): unknown => {
    if (typeof value === "function") {
      functions += 1;
      return new FunctionOfThePage(value);
    }
    if (!isJsonNode(value)) throw new TypeError("not JSON");
    if (value === undefined) return inArray ? null : undefined;
    if (typeof value !== "object" || !value) return value;
    if (above.has(value)) throw new TypeError("a cycle");
    above.add(value);
    const copy = Array.isArray(value)
      ? Array.from(value, (item) => copyOf(item, true))
      : Object.fromEntries(
          Object.entries(value)
            .map(([key, field]) => [key, copyOf(field, false)])
            .filter(([, field]) => field !== undefined),
        );
    above.delete(value);
    return copy;
  };
  /** Each function back in its place, in the copy itself. */
  const withFunctions = (value: unknown): unknown => {
    if (value instanceof FunctionOfThePage) return value.sent;
    if (Array.isArray(value)) return value.map(withFunctions);
    if (!isJsonObject(value)) return value;
    for (const [key, field] of Object.entries(value)) value[key] = withFunctions(field);
    return value;
  };
  try {
    // the cast: `copyOf` of an array answers an array
    const copy = copyOf(methodArgs, true) as unknown[];
    const json = JSON.stringify(copy, (_key, item: unknown) =>
      item instanceof FunctionOfThePage ? null : item,
    );
    // With no function, the arguments as their JSON says them, as before functions crossed.
    if (!functions) return { args: JSON.parse(json), chars: json.length, functions };
    return { args: copy.map(withFunctions), chars: json.length, functions };
  } catch {
    // not what a person's call carries, a cycle, or too deep a value for the runtime's stack
    return undefined;
  }
}

/** A PERSON METHOD'S ANSWER, AS THE PAGE GETS IT: the JSON it is, within the bound of the
 *  arguments. Anything else (a stub, a stream, a function, a cycle) is refused in words and logged
 *  for the facet's author, who alone can change it: a stub would be a reach into the facet that
 *  its class did not list. `call` is `<path>#<facet>.<method>`. */
function jsonAnswerOf(answer: unknown, call: string): unknown {
  if (answer === undefined) return undefined;
  const json = jsonOf(answer);
  if (json && json.length <= PERSON_METHOD_MAX_CHARS) return JSON.parse(json);
  releaseRpcSessions([answer]);
  const refusal = json
    ? `the answer of ${call} is ${json.length} characters of JSON, over the ${PERSON_METHOD_MAX_CHARS} that a person's call may answer`
    : `the answer of ${call} is not JSON: a person method answers plain data, never a stub, a stream or a function`;
  console.warn({
    event: "person-method.answer-refused",
    namespace: "person-context",
    message: refusal,
    call,
  });
  // a plain error: the fault is the facet's, not the page's input
  throw new Error(refusal);
}

/** The mind's members (`members.list()`) as a person reads people: an id and a name. */
export function ringableOf(members: unknown): { actor: string; name: string }[] {
  return Array.isArray(members)
    ? (members as { userId?: unknown; email?: unknown }[]).flatMap(({ userId, email }) =>
        typeof userId === "string" && typeof email === "string"
          ? [{ actor: userId, name: nameInEmail(email) }]
          : [],
      )
    : [];
}

/** The types that the processors' rows of a context let a person append, from `processors.list()`. */
function personAppendsOf(rows: unknown): Set<string> {
  const types = new Set<string>();
  if (Array.isArray(rows))
    for (const row of rows as { personAppends?: unknown }[])
      if (Array.isArray(row?.personAppends))
        for (const type of row.personAppends) if (typeof type === "string") types.add(type);
  return types;
}

/** THE PAGE'S LIVE CALLBACK, which gets each batch of events as the person reads it. The kernel's
 *  lend dups the stub, probes it, hears it break and disposes of it
 *  (context/rpc-stub-relay.ts): each of these goes to the page's own stub. */
/** As the kernel's own `subscribe` tells a live callback: reading `path` on a stub gives a stub. */
function isLiveCallbackOf(target: unknown): boolean {
  return (
    !!target &&
    typeof target !== "string" &&
    !Array.isArray(target) &&
    typeof (target as { path?: unknown }).path !== "string"
  );
}

/** Whether the frame of the context that `invoke` reads draws a file of `repo` (WHAT A FRAME
 *  DRAWS, above). `invoke` reads as the kernel, so each fact keeps its whole stamp. No frame
 *  facet, or a fact that is not there: no. */
export async function frameDrawsRepo(
  invoke: (expression: ItxExpression) => Promise<unknown>,
  repo: string,
): Promise<boolean> {
  const snapshot = await invoke([
    "itx",
    "builtins",
    "facets",
    ["get", FRAME_FACET],
    ["snapshot"],
  ]).catch((error: unknown) => {
    if (errorCode(error) === "NO_FACET") return undefined;
    throw error;
  });
  const widgets = isJsonObject(snapshot) && isJsonObject(snapshot.state) && snapshot.state.widgets;
  if (!isJsonObject(widgets)) return false;
  const offsets = Object.values(widgets)
    .map((widget) => (isJsonObject(widget) ? widget.shown : undefined))
    .filter((at): at is number => Number.isSafeInteger(at) && (at as number) > 0)
    .sort((a, b) => b - a);
  for (const at of offsets) {
    const page = await invoke(["itx", "builtins", ["readEvents", at - 1, 1]]);
    const events = isJsonObject(page) && Array.isArray(page.events) ? page.events : [];
    const fact: unknown = events.find((event) => isJsonObject(event) && event.offset === at);
    if (!isJsonObject(fact) || fact.type !== WIDGET_SHOWN || cameThroughPersonView(fact)) continue;
    const src = isJsonObject(fact.payload) ? fact.payload.src : undefined;
    const file = typeof src === "string" ? REPO_FILE.exec(src) : null;
    if (file && `/repos/${file[1]}` === repo) return true;
  }
  return false;
}

/** /repos/stdlib ui/frame/facts.js `cameThroughPersonView`, whose facts' `src` the frame never
 *  serves: no principal, a person beside the call, no run, and no member's grant. */
function cameThroughPersonView(fact: Record<string, unknown>): boolean {
  const source = isJsonObject(fact.source) ? fact.source : {};
  const asked = isJsonObject(source.onBehalfOf) ? source.onBehalfOf : undefined;
  if (source.principal || !asked || asked.run) return false;
  const { grant } = asked;
  return !(typeof grant === "string" && grant !== "" && !/^(?:share|person):/.test(grant));
}

function readingCallback(callback: LiveCallback, reads: Reads): LiveCallback {
  return Object.assign((events: unknown, range: unknown) => callback(reads(events), range), {
    dup: () => readingCallback(callback.dup(), reads),
    itxLivenessProbe: () => callback.itxLivenessProbe(),
    onRpcBroken: (broken: () => void) => callback.onRpcBroken?.(broken),
    [Symbol.dispose]: () => callback[Symbol.dispose]?.(),
  });
}

function canonicalPathOf(path: string | null): string | null {
  if (!path) return null;
  try {
    return DurableObjectNameCodec.parse(path).path;
  } catch {
    return null;
  }
}

/** WHO LENDS WHAT A PERSON'S VIEW LENDS: nobody the context knows as a member (no principal), the
 *  person beside it, and a lender's id that is the person's, where a member's lend has their
 *  OAuth grant and a key's its key. The id is what the rule's `lentBy` holds, and what a lend
 *  that takes its name only from itself is compared by (./context/rpc-stubs.ts
 *  `appendAtAttach`): the same person lends again from a new socket, and nobody else takes the
 *  name while that lend holds. It stamps nothing: a grant is stamped beside a principal alone
 *  (./caller.ts `stampCaller`). */
export function lenderOf(onBehalfOf: { principal: Principal; via: { appPage: string } }): Caller {
  return { principal: null, grant: `person:${onBehalfOf.principal.actor}`, onBehalfOf };
}

/** `name`, given as text or as steps, as one dotted name when it is under `own` (`<own>.<a
 *  name>`, and any names after it); else nothing. A step that is a call (`get('x')`) is no name. */
function nameUnder(name: unknown, own: string): string | undefined {
  if (typeof name !== "string" && !Array.isArray(name)) return undefined;
  try {
    // the cast: the parse throws for what is no expression
    const steps = parseItxExpressionPrefix(name as ItxExpression);
    const ownSteps = own.split(".");
    const under =
      steps.length > ownSteps.length &&
      steps.every((step) => typeof step === "string") &&
      ownSteps.every((step, index) => steps[index] === step);
    return under ? steps.join(".") : undefined;
  } catch {
    return undefined;
  }
}

/** The person as `onBehalfOf` names who asked: the auth Worker's user id is a principal's actor.
 *  Their name goes with them, as text to show beside what they did. A guest has no address, and
 *  is marked as one: the name is all that says who they are, and it is their own claim. */
export function principalOf(person: Person): Principal {
  if (person.method === "guest") return { actor: person.userId, name: person.name, kind: "guest" };
  // a member of another mind has no address here: their name is that mind's hostname
  if (person.method === "mind") return { actor: person.userId, name: person.name };
  return {
    actor: person.userId,
    email: person.email,
    name: person.name,
    impersonatedBy: person.impersonatedBy,
  };
}

function wireInput<T>(schema: z.ZodType<T>, value: unknown, shape: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw codedError("INVALID_INPUT", `${shape}: ${z.prettifyError(parsed.error)}`);
}
