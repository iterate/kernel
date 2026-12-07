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
  jsonEqual,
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
import { refuseNonSessionUpgrade, SessionTeardown, serveSession } from "./session.ts";
import { validateReadOptions } from "./stream/stream.ts";
import { unavailableError } from "./unavailable.ts";

export { pageNameOf };

type ContextReach = Pick<IterateContextRpcTarget, "invoke" | "subscribe"> & {
  provide(
    name: string,
    target: Parameters<IterateContextRpcTarget["provide"]>[1],
    options: { description?: string; onlyFromItself: true },
  ): Promise<unknown>;
};
type CallAsPerson = (
  expression: ItxExpression,
  call?: string,
  personMethod?: true,
) => Promise<unknown>;

export const ADMITS_EVERY_MS = 5_000;
export const ADMITTED_GUEST_SOCKET_MS = 4 * 60 * 60_000;
export const BLOCK_EVERY_MS = 60_000;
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
const SubscribeInput = z
  .object({
    name: z.string().optional(),
    consumes: z.array(z.string()).optional(),
    afterOffset: z.number().int().nonnegative().optional(),
    target: z.unknown(),
  })
  .strict();
const PersonAppend = z.tuple([
  z.strictObject({
    type: z.string().min(1).max(200),
    payload: z.unknown().optional(),
    ephemeral: z.boolean().optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  }),
]);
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

type Reads = (value: unknown) => unknown;

type Admitted = () => Promise<void>;

type Under = {
  entered?: Admitted;
  thread?: (anchor: number) => PersonContextRpcTarget;
  contextRows?: () => Promise<unknown>;
  ringable?: () => Promise<{ actor: string; name: string }[]>;
  startAgent?: () => Promise<unknown>;
  followRepo?: (repo: string, input: { consumes: string[]; target: unknown }) => Promise<unknown>;
};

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
    const { entered } = under;
    this.#context = {
      invoke: async (call, ...args) => {
        await entered?.();
        return reads(await context.invoke(call, ...args));
      },
      provide: entered
        ? async (...lend) => {
            await entered();
            return await context.provide(...lend);
          }
        : (...lend) => context.provide(...lend),
      subscribe: (input) => {
        const lent = {
          ...input,
          target: readingCallback(input.target as LiveCallback, reads),
        };
        return entered ? entered().then(() => context.subscribe(lent)) : context.subscribe(lent);
      },
    };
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

  ringable(): Promise<{ actor: string; name: string }[]> {
    if (!this.#ringable)
      throw codedError("FORBIDDEN", "ringable() is a call of the view of the app's own context");
    return this.#ringable();
  }

  whoami(): { path: string; principal: Principal; pageName: string } {
    return { path: this.#path, principal: this.#who, pageName: pageNameOf(this.#who) };
  }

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
    const isLiveStub = !!target && typeof target !== "string" && !Array.isArray(target);
    if (!isLiveStub)
      throw codedError("FORBIDDEN", "provide on a person's view lends a live stub alone");
    return this.#admitted().then(() =>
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

  subscribe(input: unknown) {
    const { consumes, afterOffset, target } = wireInput(
      SubscribeInput,
      input,
      "subscribe({ consumes?, afterOffset?, target })",
    );
    if (!isLiveCallbackOf(target))
      throw codedError("FORBIDDEN", "subscribe on a person's view takes a live callback alone");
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

  append(...events: unknown[]): Promise<unknown> {
    const parsed = PersonAppend.safeParse(events);
    if (!parsed.success)
      throw codedError(
        "FORBIDDEN",
        "append on a person's view takes one event alone, { type, payload?, ephemeral?, idempotencyKey? }: one matching a processor's row of the context (processors.enable(name, { personAppends }))",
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
      if (!rows.some((each) => personMayAppend(each, type, json))) {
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
      const at = this.#viewAt(path, "agents.get");
      if (at !== this) return at.agents.get(at.#path).message(input, options);
      const words = wireInput(MessageInput, input, "agents.get(path).message(input, { key? })");
      const { key } =
        wireInput(MessageOptions, options, "agents.get(path).message(input, { key? })") ?? {};
      const message: [string, ...unknown[]] = key
        ? ["message", words, "/", { key }]
        : ["message", words, "/"];
      const send = () =>
        this.#asPerson(
          ["itx", "builtins", "facets", ["get", "agent"], message],
          `${this.#path}#agent.message`,
        );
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
  message(input: unknown, options?: unknown): Promise<unknown> {
    return this.#message(input, options);
  }
}

export async function personItxSession(args: {
  ctx: ExecutionContext;
  request: Request;
  path: string | null;
  admits?: string | null;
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
  const nonUpgrade = refuseNonSessionUpgrade(request, url.origin, "the page's view of one context");
  if (nonUpgrade) return nonUpgrade;
  const path = canonicalPathOf(args.path);
  if (!path)
    return new Response(
      `The app's answer named no context, or no canonical path: ${JSON.stringify(args.path)}\n`,
      { status: 500 },
    );
  const { admits, threads } = args;
  const parts = personViewParts({ ctx, request, person, path, admits, threads });
  const { guest, admittedGuest, admission, block } = parts;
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
  const threads = args.threads ? threadsOf(path) : undefined;
  const listed = (options: ContextListOptions) =>
    contexts()
      .getByName(DurableObjectNameCodec.stringify(AWAKE_CONTEXT_PATH))
      .listContexts(options) as Promise<ContextListing[]>;
  const admittedGuest = person.method === "guest" && !!admission.onFrame;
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

function personViewsOf(
  parts: PersonViewParts,
  context: IterateContextRpcTarget,
  teardown: SessionTeardown,
  { live, entered }: { live: boolean; entered?: Admitted },
): PersonContextRpcTarget {
  const { ctx, path, onBehalfOf, asPersonAt, asThePersonReads, admission, threads, listed } = parts;
  const viewOf = (at: string, ends: SessionTeardown, under?: Under) => {
    const reads = context.cd(at);
    const holder = new IterateContextRpcTarget(
      contexts(),
      DurableObjectNameCodec.address(at),
      ends,
      (promise) => ctx.waitUntil(promise),
      { principal: null, onBehalfOf },
    );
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
  const startAgent = () => context.invoke(["itx", "agents", ["create", path]]);
  if (!threads) return viewOf(path, teardown, { entered, ringable, startAgent });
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

function threadsOf(root: string): { pathOf(anchor: number): string } | undefined {
  const [anchor, t] = root.split("/").reverse();
  if (t === "t" && THREAD_ANCHOR.test(anchor || "")) return undefined;
  return { pathOf: (anchor) => `${root === "/" ? "" : root}/t/${anchor}` };
}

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

export function guestOnFrame(args: {
  guest: boolean;
  admission?: () => Promise<string | void>;
  block: () => Promise<string | void>;
}): (() => Promise<string | void>) | undefined {
  const { guest, admission, block } = args;
  if (!guest) return admission;
  return async () => (await admission?.()) || (await block());
}

export function socketEndOf(args: {
  signInEndsAt: number;
  admittedGuest: boolean;
  now: number;
}): number {
  return args.admittedGuest ? args.now + ADMITTED_GUEST_SOCKET_MS : args.signInEndsAt;
}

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
    for (let pages = 0; pages < 10; pages += 1) {
      const page = Page.safeParse(await args.read(after).catch(() => null));
      if (!page.success) return;
      for (const event of page.data.events) {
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

export function admissionOf(args: {
  facet: string | null | undefined;
  member: boolean;
  ask: (facet: string) => Promise<unknown>;
  now?: () => number;
}) {
  const now = args.now || Date.now;
  const named = !args.member && !!args.facet;
  const facet = named && FACET_NAME.test(args.facet!) ? args.facet! : null;
  let refused = named && !facet;
  let askedAt = now();
  let saidYes = false;
  let failures = 0;
  const admitted = async (): Promise<boolean | undefined> => {
    if (refused) return false;
    if (!facet) return true;
    const asked = await args.ask(facet).then(
      (answer) => ({ answer }),
      (error: unknown) => (errorCode(error) === "FORBIDDEN" ? { answer: false } : undefined),
    );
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

export function readsOf(request: Request, person: Person): Reads {
  return stampedCallerOf(request).principal
    ? (value) => value
    : (value) => asAPersonReads(value, person.userId);
}

export function asAFacetIsTold(
  request: Request,
  person: Person,
): { principal: Principal; member?: true } {
  const principal = principalOf(person);
  if (stampedCallerOf(request).principal) return { principal, member: true };
  return { principal: asAPersonReads(principal, "") as Principal };
}

function isJsonNode(value: unknown): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
    case "undefined":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      return !value || Array.isArray(value) || isJsonObject(value);
    default:
      return false;
  }
}

function jsonOf(value: unknown): string {
  try {
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (!isJsonNode(item)) throw new TypeError("not JSON");
      return item;
    });
    return json || "";
  } catch {
    return "";
  }
}

class FunctionOfThePage {
  readonly sent: unknown;
  constructor(sent: unknown) {
    this.sent = sent;
  }
}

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
  const withFunctions = (value: unknown): unknown => {
    if (value instanceof FunctionOfThePage) return value.sent;
    if (Array.isArray(value)) return value.map(withFunctions);
    if (!isJsonObject(value)) return value;
    for (const [key, field] of Object.entries(value)) value[key] = withFunctions(field);
    return value;
  };
  try {
    const copy = copyOf(methodArgs, true) as unknown[];
    const json = JSON.stringify(copy, (_key, item: unknown) =>
      item instanceof FunctionOfThePage ? null : item,
    );
    if (!functions) return { args: JSON.parse(json), chars: json.length, functions };
    return { args: copy.map(withFunctions), chars: json.length, functions };
  } catch {
    return undefined;
  }
}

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
  throw new Error(refusal);
}

export function ringableOf(members: unknown): { actor: string; name: string }[] {
  return Array.isArray(members)
    ? (members as { userId?: unknown; email?: unknown }[]).flatMap(({ userId, email }) =>
        typeof userId === "string" && typeof email === "string"
          ? [{ actor: userId, name: nameInEmail(email) }]
          : [],
      )
    : [];
}

function personMayAppend(rows: unknown, type: string, payload: unknown): boolean {
  if (!Array.isArray(rows)) return false;
  for (const row of rows as { personAppends?: unknown }[]) {
    if (!Array.isArray(row?.personAppends)) continue;
    for (const rule of row.personAppends) {
      if (typeof rule === "string" && rule === type) return true;
      if (
        isJsonObject(rule) &&
        rule.type === type &&
        isJsonObject(rule.payload) &&
        isJsonObject(payload) &&
        jsonEqual(payload, rule.payload)
      )
        return true;
    }
  }
  return false;
}

export function isLiveCallbackOf(target: unknown): boolean {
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

export function lenderOf(onBehalfOf: { principal: Principal; via: { appPage: string } }): Caller {
  return { principal: null, grant: `person:${onBehalfOf.principal.actor}`, onBehalfOf };
}

function nameUnder(name: unknown, own: string): string | undefined {
  if (typeof name !== "string" && !Array.isArray(name)) return undefined;
  try {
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

export function principalOf(person: Person): Principal {
  if (person.method === "guest") return { actor: person.userId, name: person.name, kind: "guest" };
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
