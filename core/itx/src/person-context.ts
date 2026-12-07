// person-context.ts — A SIGNED-IN PERSON'S LIVE VIEW OF ONE CONTEXT (iterate/sdk `auth.personItx`):
// the socket a page of the mind's own host opens for someone who need not be a member, rooted at
// the one context the app's answer named. The root is a fixed set of calls, each spelled at the
// platform's fixed point (`itx.builtins`), so no rewrite rule of the context changes what it
// reaches, and it never hands out the context's own `itx`.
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
// among them, each a live stub that the facet may call and keep (`personArgumentsOf`). What the
// facet says to such a function is the facet's own word, and is not read as the view's answers
// are (`asAPersonReads`). The answer is JSON within the same bound: no stub of the facet crosses
// to the page.
//
// WHO THE PERSON IS, AND WHAT THEY LEND. `whoami()` answers the person as this socket knows them
// (`{ path, principal, pageName }`; a guest is `{ kind: "guest", actor, name }`). `provide` lends a live
// stub of the page to the context, as a member's page lends its tab (`itx.page.<person>.<tab>`).
//
// WHAT THE VIEW APPENDS. One event whose type a processor's row of the context lists
// (`processors.enable(name, { personAppends })`), or the stop of an answer. A thread's view takes
// what a row of the thread or of its context lists.
//
// WHAT THE VIEW READS OF KV AND REPOS. Userspace declares which KV keys and repo files a person's
// view may read in the mind's KV under `person/reads` (`{ kv: string[], repos: Record<string, string[]> }`).
// `cd("/repos/<name>").subscribe({ consumes: ["events.iterate.com/repo/commit-completed"], target })`
// follows live commit notifications of any repo from its log's head.
//
// THE THREADS UNDER IT, when the app's answer says `threads`: `<path>/t/<offset>`, one level deep.
// No read gives birth to a thread (`threadBornOf`).
import { RpcTarget } from "capnweb";
import type { ContextListing, ContextListOptions, ReadEventsOptions } from "iterate/api";
import {
  type ItxExpression,
  type ItxExpressionInput,
  normalizedItxExpression,
  parseItxExpressionPrefix,
} from "iterate/expression";
import {
  codedError,
  errorCode,
  PERSON_METHOD_MAX_CHARS,
  releaseRpcSessions,
  resolveContextPath,
} from "iterate/lib";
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
export const PERSON_READS_KEY = "person/reads";
const FACET_NAME = /^[A-Za-z0-9_.-]+$/;
const COMMIT_COMPLETED = "events.iterate.com/repo/commit-completed";
const REPO_PATH = /^\/repos\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/;
const PersonReads = z.object({
  kv: z.array(z.string()).default([]),
  repos: z.record(z.string(), z.array(z.string())).default({}),
});
const FacetCall = z.tuple([
  z.literal("itx"),
  z.literal("facets"),
  z.tuple([z.literal("get"), z.string().regex(FACET_NAME)]),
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
    idempotencyKey: z.string().min(1).max(200).optional(),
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

  cd(path: `/repos/${string}`): RepoCommitsRpcTarget;
  cd(path: unknown): PersonContextRpcTarget;
  cd(path: unknown): PersonContextRpcTarget | RepoCommitsRpcTarget {
    if (typeof path === "string" && REPO_PATH.test(path) && this.#followRepo)
      return new RepoCommitsRpcTarget((input) => this.#followCommits(path, input));
    return this.#viewAt(path, "cd");
  }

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

  get facets(): FacetsRpcTarget {
    return new FacetsRpcTarget((name, method, args) => {
      if (typeof name !== "string" || !FACET_NAME.test(name))
        throw codedError(
          "INVALID_INPUT",
          "facets.get(name) on a person's view takes a facet's name (letters, digits, _ . -)",
        );
      if (method === "liveChangesSince") {
        const [rev] = args;
        if (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0)
          throw codedError("INVALID_INPUT", "liveChangesSince(rev) takes a non-negative integer");
        return this.#context.invoke(["itx", "builtins", "facets", ["get", name], [method, rev]]);
      }
      return this.#context.invoke(["itx", "builtins", "facets", ["get", name], [method]]);
    });
  }

  get kv(): KvRpcTarget {
    return new KvRpcTarget(async (key) => {
      if (typeof key === "string") {
        const allowed = await this.#personReads();
        if (allowed.kv.includes(key))
          return await this.#context.invoke(["itx", "builtins", "kv", ["get", key]]);
      }
      throw codedError(
        "FORBIDDEN",
        `kv on a person's view reads keys listed in ${JSON.stringify(PERSON_READS_KEY)} alone, not ${JSON.stringify(key)}`,
      );
    });
  }

  get repos(): ReposRpcTarget {
    return new ReposRpcTarget(async (repo, path) => {
      if (typeof repo === "string" && typeof path === "string") {
        const allowed = await this.#personReads();
        if (Object.hasOwn(allowed.repos, repo) && allowed.repos[repo]!.includes(path))
          return await this.#context.invoke([
            "itx",
            "builtins",
            "repos",
            ["get", repo],
            ["readFile", path],
          ]);
      }
      throw codedError(
        "FORBIDDEN",
        `repos on a person's view read files listed in ${JSON.stringify(PERSON_READS_KEY)} alone, not ${JSON.stringify(path)} of ${JSON.stringify(repo)}`,
      );
    });
  }

  async #personReads(): Promise<{ kv: string[]; repos: Record<string, string[]> }> {
    const text = await this.#context.invoke(["itx", "builtins", "kv", ["get", PERSON_READS_KEY]]);
    try {
      const parsed = PersonReads.safeParse(JSON.parse(typeof text === "string" ? text : "{}"));
      return parsed.success ? parsed.data : { kv: [], repos: {} };
    } catch {
      return { kv: [], repos: {} };
    }
  }

  invoke(call: unknown, ...args: unknown[]): Promise<unknown> {
    if (args.length === 0 && typeof call === "string") {
      let expr: ItxExpression | undefined;
      try {
        expr = normalizedItxExpression(call as ItxExpressionInput);
      } catch {}
      const parsed = expr && FacetCall.safeParse(expr);
      if (parsed?.success) {
        const [, , [, facet], [method, ...methodArgs]] = parsed.data;
        if ((method === "snapshot" || method === "liveSnapshot") && methodArgs.length === 0)
          return this.#context.invoke(["itx", "builtins", "facets", ["get", facet], [method]]);
        if (
          method === "liveChangesSince" &&
          methodArgs.length === 1 &&
          typeof methodArgs[0] === "number" &&
          Number.isSafeInteger(methodArgs[0]) &&
          methodArgs[0] >= 0
        )
          return this.#context.invoke([
            "itx",
            "builtins",
            "facets",
            ["get", facet],
            [method, methodArgs[0]],
          ]);
      }
    }
    const personMethod = args.length === 0 ? FacetCall.safeParse(call) : undefined;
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
        "append on a person's view takes one event alone, { type, payload?, ephemeral?, idempotencyKey? }: one whose type a processor's row of the context lets a person append (processors.enable(name, { personAppends })), or the chat's stop of an answer (an events.iterate.com/agent/context-added with llmRequestPolicy.behaviour interrupt-current-request)",
      );
    const [{ type, payload, ephemeral, idempotencyKey }] = parsed.data;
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
      ...(idempotencyKey && { idempotencyKey }),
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
      // The facet named `agent` of this context takes the words: `message(input, from, options)`.
      // The sender is a person, as on a member's page: `/`. A key makes a retry land once.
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

type FacetRead = (
  name: unknown,
  method: "snapshot" | "liveSnapshot" | "liveChangesSince",
  args: unknown[],
) => Promise<unknown>;

class FacetsRpcTarget extends RpcTarget {
  readonly #read: FacetRead;
  constructor(read: FacetRead) {
    super();
    this.#read = read;
  }
  get(name: unknown): FacetSnapshotRpcTarget {
    return new FacetSnapshotRpcTarget((method, args) => this.#read(name, method, args));
  }
}

class FacetSnapshotRpcTarget extends RpcTarget {
  readonly #read: (
    method: "snapshot" | "liveSnapshot" | "liveChangesSince",
    args: unknown[],
  ) => Promise<unknown>;
  constructor(
    read: (
      method: "snapshot" | "liveSnapshot" | "liveChangesSince",
      args: unknown[],
    ) => Promise<unknown>,
  ) {
    super();
    this.#read = read;
  }
  async snapshot(): Promise<unknown> {
    return await this.#read("snapshot", []);
  }
  async liveSnapshot(): Promise<unknown> {
    return await this.#read("liveSnapshot", []);
  }
  async liveChangesSince(rev: unknown): Promise<unknown> {
    return await this.#read("liveChangesSince", [rev]);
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
    ): Promise<unknown> =>
      await new IterateContextRpcTarget(
        contexts(),
        DurableObjectNameCodec.address(repo),
        ends,
        (promise) => ctx.waitUntil(promise),
        { principal: null, onBehalfOf },
      ).subscribe(input as Parameters<IterateContextRpcTarget["subscribe"]>[0]);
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
