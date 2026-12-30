import { RpcTarget as CapnwebRpcTarget } from "capnweb";
import * as cloudflareWorkers from "cloudflare:workers";
import * as v from "valibot";
import { codedError } from "iterate/lib";
import {
  RUN_DEADLINE_MS,
  RunFailure,
  RunRequested,
  type RunOrigin,
  type RunSettlement,
} from "iterate/stream/run";
import type { Caller } from "../caller.ts";
import { causeOfDelivery, newChain, refuseActPastLimit, type Cause } from "../cause.ts";
import { itxHost, itxLoader, type LibraryItx } from "../host.ts";
import { metrics } from "../metrics.ts";
import {
  isSessionOf,
  mintOnBehalfOf,
  SESSION_HEAD_EVENTS,
  turnProblem,
  verifyOnBehalfOf,
  type OnBehalfOf,
} from "../on-behalf-of.ts";
import type { ReachableContext } from "../stream/stream.ts";
import { DurableObjectNameCodec } from "./paths.ts";

export type RunRequester = Pick<OnBehalfOf, "principal" | "grant" | "via" | "turn" | "session">;

const RUN_DEADLINE_MESSAGE = `itx.run: the script did not finish within ${RUN_DEADLINE_MS / 60_000} minutes; it may have partly run, and it is not run again`;

function failureKind(error: unknown) {
  const detail = error && typeof error === "object" && "data" in error ? error.data : error;
  const failure = v.safeParse(RunFailure, detail);
  return failure.success ? failure.output.failureKind : "runtime";
}

// A timeout ends our wait. A late RPC answer still belongs to us and must be released.
async function withinDeadline(execution: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      execution,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void execution.then(disposeRunValue, () => {});
          reject(Object.assign(new Error(RUN_DEADLINE_MESSAGE), { failureKind: "deadline" }));
        }, RUN_DEADLINE_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Pure worker source for a raw script. Origin travels as the RPC argument, never embedded in code. */
export function runScriptModule(script: string) {
  return {
    "package.json": '{"main":"worker.js"}',
    "worker.js": [
      "export default ({ getItx }) => ({ run: (origin) => run(getItx, origin) });",
      `const script =\n${script}\n;`,
      "async function run(getItx, origin) {",
      "  let deadline;",
      "  try {",
      "    using itx = getItx();",
      "    return await Promise.race([",
      "      origin === undefined ? script(itx) : script(itx, origin),",
      "      new Promise((_, reject) => {",
      `        deadline = setTimeout(() => reject(Object.assign(new Error(${JSON.stringify(RUN_DEADLINE_MESSAGE)}), { data: { failureKind: "deadline" } })), ${RUN_DEADLINE_MS});`,
      "      }),",
      "    ]);",
      "  } finally {",
      "    clearTimeout(deadline);",
      "  }",
      "}",
      "",
    ].join("\n"),
  };
}

type Workers = { get(spec: { source: ReturnType<typeof runScriptModule> }): unknown };

async function executeScriptOnWorkers(
  workers: Workers,
  code: string,
  origin?: RunOrigin,
): Promise<unknown> {
  const worker = (await workers.get({ source: runScriptModule(code) })) as {
    run(origin?: RunOrigin): Promise<unknown>;
  };
  return origin === undefined ? worker.run() : worker.run(origin);
}

export function executeScript(
  itx: LibraryItx,
  code: string,
  origin?: RunOrigin,
): Promise<unknown> {
  return executeScriptOnWorkers(itx.builtins.workers, code, origin);
}

export function parseRunInput(script: unknown, options?: unknown): RunRequested {
  if (typeof script !== "string" || !script.trim())
    throw new Error("itx.run(script): script is the text of a function, `async (itx) => { … }`");
  if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options)))
    throw codedError("INVALID_INPUT", "itx.run: expected an options object");
  const asked = v.safeParse(RunRequested, { ...options, code: script });
  if (!asked.success)
    throw codedError(
      "INVALID_INPUT",
      'itx.run: turn names one event ("<path>@<offset>"), session a context, origin a record with a positive offset and environment a nonnegative offset',
    );
  return asked.output;
}

export async function turnOfRun(
  claimed: string | undefined,
  requester: RunRequester | undefined,
  readContext: (path: string) => Pick<ReachableContext, "read">,
): Promise<string | undefined> {
  if (!claimed) return requester?.turn;
  const refusal = (why: string) =>
    new Error(`itx.run: the turn ${claimed} is not the caller's own event: ${why}`);
  if (!requester) throw refusal("no person asked for this run");
  const at = claimed.lastIndexOf("@");
  const offset = Number(claimed.slice(at + 1));
  const { path } = DurableObjectNameCodec.address(claimed.slice(0, at));
  const { events } = await readContext(path).read(offset - 1, 1, { allVersions: true });
  const why = turnProblem(
    events.find((event) => event.offset === offset),
    requester.principal,
  );
  if (why) throw refusal(why);
  return `${path}@${offset}`;
}

export async function sessionOfRun(
  claimed: string | undefined,
  requester: RunRequester | undefined,
  readContext: (path: string) => Pick<ReachableContext, "read">,
): Promise<string | undefined> {
  if (!claimed || !requester) return requester?.session;
  const { path } = DurableObjectNameCodec.address(claimed);
  const { events } = await readContext(path).read(0, SESSION_HEAD_EVENTS);
  return isSessionOf(events, requester.principal) ? path : undefined;
}

async function requesterOfCaller(caller: Caller, secret: string | undefined, now: number): Promise<OnBehalfOf | undefined> {
  const { principal, grant, via, onBehalfOf, cause } = caller;
  if (principal) return { principal, grant, via };
  if (onBehalfOf) return onBehalfOf;
  if (cause?.onBehalfOf && secret) return verifyOnBehalfOf(cause.onBehalfOf, secret, now);
}

function disposeRunValue(value: unknown): void {
  try {
    if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) {
      void value.cancel().catch(() => undefined);
    } else if (typeof Response !== "undefined" && value instanceof Response && value.body) {
      void value.body.cancel().catch(() => undefined);
    }
  } catch {
    // already locked or closed
  }
  try {
    (value as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
  } catch {
    // already released or not ours
  }
}

export async function runLiveScript(args: {
  path: string;
  caller: Caller;
  script: unknown;
  options?: unknown;
  readContext: (path: string) => Pick<ReachableContext, "read">;
  workers: (scriptCaller: Caller) => Workers;
}): Promise<unknown> {
  itxLoader("itx.run");
  const { code, turn: claimedTurn, session: claimedSession, origin } = parseRunInput(
    args.script,
    args.options,
  );
  const startedAt = Date.now();
  const baseCause = args.caller.cause || newChain("itx.run");
  const stepped = causeOfDelivery([{ source: { cause: baseCause } }]);
  refuseActPastLimit(stepped, "itx.run");

  const { signingSecret } = itxHost();
  const secret = await signingSecret?.();
  const requester = await requesterOfCaller(args.caller, secret, startedAt);
  const [turn, session] = await Promise.all([
    turnOfRun(claimedTurn, requester, args.readContext),
    sessionOfRun(claimedSession, requester, args.readContext),
  ]);

  const inherited = !claimedTurn && !claimedSession && requester?.run;
  const run = inherited || `${args.path}#run:${crypto.randomUUID()}`;
  let onBehalfOfToken: string | undefined;
  if (requester && secret) {
    const { principal, grant, via } = requester;
    onBehalfOfToken = inherited && args.caller.cause?.onBehalfOf
      ? args.caller.cause.onBehalfOf
      : await mintOnBehalfOf({ principal, grant, via, run, turn, session }, secret, startedAt);
  }

  const scriptCause: Cause = {
    ...stepped,
    parent: stepped.parent ?? run,
    ...(onBehalfOfToken && { onBehalfOf: onBehalfOfToken }),
  };
  // Narrow caller authority: confined script runs as loaded code of args.path without member/config/platform privileges.
  const scriptCaller: Caller = { principal: null, cause: scriptCause };
  const record = metrics(itxHost().metrics, args.path);
  let outcome: "ok" | "deadline" | "error" = "ok";
  try {
    return await withinDeadline(executeScriptOnWorkers(args.workers(scriptCaller), code, origin));
  } catch (error) {
    outcome = failureKind(error) === "deadline" ? "deadline" : "error";
    throw error;
  } finally {
    record("run.live_ms", [Date.now() - startedAt, code.length], outcome);
  }
}

// Only durable settlements have a JSON boundary. Fail instead of recording a stream as {}.
function durableField(_key: string, value: unknown) {
  if (value == null || Array.isArray(value) || ["boolean", "string", "number"].includes(typeof value)) return value;
  const proto = Object.getPrototypeOf(value);
  if (typeof value === "object" && (proto === Object.prototype || proto === null)) return value;
  const kind = typeof value === "function" ? "function or RPC stub"
    : value instanceof CapnwebRpcTarget || value instanceof cloudflareWorkers.RpcTarget ? "RpcTarget"
    : value.constructor?.name ?? typeof value;
  throw new Error(`itx/run-requested: durable run results must be JSON-persistable (got ${kind}). Use live itx.run or itx.files.`);
}

export async function runSettlementOf(execution: Promise<unknown>): Promise<RunSettlement> {
  try {
    const value = await withinDeadline(execution);
    try {
      const json = JSON.stringify(value, durableField);
      return { status: "succeeded", result: json === undefined ? undefined : JSON.parse(json) };
    } finally {
      disposeRunValue(value);
    }
  } catch (error) {
    const kind = failureKind(error);
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "failed",
      error: kind === "deadline" ? RUN_DEADLINE_MESSAGE : message.slice(0, 8_000),
      failureKind: kind,
    };
  }
}
