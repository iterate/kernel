type ErrorCode =
  | "SCHEDULE_LIMIT"
  | "INVALID_INPUT"
  | "IDENTITY_CONFLICT"
  | "GRANT_NOT_FOUND"
  | "SECRET_NOT_SET"
  | "NOT_CREATED"
  | "NO_ITX_EXPRESSION_MATCH"
  | "IDEMPOTENCY_CONFLICT"
  | "OFFSET_CONFLICT"
  | "EVENT_TOO_LARGE"
  | "EVENT_UNREADABLE"
  | "STREAM_PAUSED"
  | "INVALID_CONTEXT"
  | "EXPRESSION_TOO_LONG"
  | "FACET_SOURCE_TOO_LARGE"
  | "INVALID_CREDENTIALS"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "MIND_NAME_TAKEN"
  | "RPC_STUB_OFFLINE"
  | "NOT_A_METHOD"
  | "NO_SERVICE"
  | "NO_SANDBOXES_YET"
  | "NO_FACET"
  | "FACET_ABORTED"
  | "FACET_RESTARTED"
  | "FACET_NO_UPGRADE"
  | "WAIT_TIMEOUT"
  | "NOT_FAST_FORWARD"
  | "TIMEOUT"
  | "GONE"
  | "CALL_SESSION_ENDED"
  | "LOOP_LIMIT"
  | "UNAVAILABLE"
  | "NOT_FORWARDABLE"
  | "FORWARDED_BEFORE"
  | "REFUSED"
  | "EXPIRED"
  | "PERMANENT_FAILURE";

export function codedError(code: ErrorCode, message: string, data?: unknown): Error {
  return Object.assign(new Error(message), data === undefined ? { code } : { code, data });
}

export function errorCode(error: unknown): ErrorCode | undefined {
  return typeof error === "object" && error && "code" in error
    ? ((error as { code: unknown }).code as ErrorCode)
    : undefined;
}

export const ITERATE_CAUSE_HEADER = "X-Iterate-Cause";
export const LOOP_LIMIT_HEADER = "iterate-loop-limit";

export async function loopLimitOf(answer: Response): Promise<Error | undefined> {
  if (answer.status !== 508 || !answer.headers.has(LOOP_LIMIT_HEADER)) return undefined;
  return codedError("LOOP_LIMIT", (await answer.text()).trim(), { recorded: true });
}

const MAX = { message: 1024, stack: 16_384, string: 256, attributeKeys: 32 } as const;
type Scalar = string | number | boolean | null;

export type Issue = {
  failureSite: string;
  caught: unknown;
  attributes: Record<string, Scalar>;
};
let forwardIssue: ((issue: Issue) => void) | undefined;

export function forwardIssues(forward: (issue: Issue) => void): void {
  forwardIssue = forward;
}

export function reportIssue(
  failureSite: string,
  caught: unknown,
  attributes?: Record<string, Scalar | undefined>,
): void {
  try {
    const bounded: Record<string, Scalar> = {};
    for (const [key, value] of Object.entries(attributes || {}).slice(0, MAX.attributeKeys)) {
      if (value === undefined) continue;
      bounded[key.slice(0, MAX.string)] =
        typeof value === "string" ? value.slice(0, MAX.string) : value;
    }
    const code = errorCode(caught);
    const error =
      caught instanceof Error
        ? {
            type: (caught.name || "Error").slice(0, MAX.string),
            message: caught.message.slice(0, MAX.message),
            ...(caught.stack && { stack: caught.stack.slice(0, MAX.stack) }),
          }
        : typeof caught === "object" && caught
          ? { type: "ObjectThrown" }
          : { type: `${typeof caught}Thrown`, message: String(caught).slice(0, MAX.message) };
    console.error({
      ...bounded,
      event: "issue",
      failureSite: failureSite.slice(0, MAX.string),
      code,
      error,
    });
    forwardIssue?.({ failureSite, caught, attributes: bounded });
  } catch {
  }
}

export function releaseRpcSessions(rpcSessions: readonly unknown[]): void {
  for (const rpcSession of [...rpcSessions].reverse())
    try {
      (rpcSession as Partial<Disposable> | undefined)?.[Symbol.dispose]?.();
    } catch (error) {
      reportIssue("itx-expression.release-rpc-session", error);
    }
}

const THROWN_KEY = "$iterateThrown";
const BUILTIN_ERRORS: Record<string, ErrorConstructor> = {
  Error,
  TypeError,
  RangeError,
  SyntaxError,
  ReferenceError,
  URIError,
  EvalError,
};
type SerializedThrown =
  | {
      error: true;
      name: string;
      message: string;
      stack?: string;
      code?: unknown;
      data?: unknown;
      retryable?: true;
      overloaded?: true;
    }
  | { error: false; value: unknown };

function cloneable(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
}

export function thrownAsAnswer(caught: unknown): Record<string, unknown> {
  try {
    if (caught instanceof Error) {
      const { code, data, retryable, overloaded } = caught as {
        code?: unknown;
        data?: unknown;
        retryable?: unknown;
        overloaded?: unknown;
      };
      const clonedCode = code !== undefined ? cloneable(code) : undefined;
      const clonedData = data !== undefined ? cloneable(data) : undefined;
      return {
        [THROWN_KEY]: {
          error: true,
          name: String(caught.name || "Error"),
          message: String(caught.message),
          ...(typeof caught.stack === "string" && { stack: caught.stack }),
          ...(clonedCode !== undefined && { code: clonedCode }),
          ...(clonedData !== undefined && { data: clonedData }),
          ...(retryable === true && { retryable: true }),
          ...(overloaded === true && { overloaded: true }),
        } satisfies SerializedThrown,
      };
    }
    try {
      return { [THROWN_KEY]: { error: false, value: structuredClone(caught) } satisfies SerializedThrown };
    } catch {
      return { [THROWN_KEY]: { error: false, value: String(caught) } satisfies SerializedThrown };
    }
  } catch {
    return {
      [THROWN_KEY]: { error: true, name: "Error", message: "loaded worker threw an unreadable error" } satisfies SerializedThrown,
    };
  }
}

export function unwrapThrownAnswer(answer: unknown): { error: unknown } | undefined {
  if (
    !answer ||
    typeof answer !== "object" ||
    Object.getPrototypeOf(answer) !== Object.prototype ||
    !Object.hasOwn(answer, THROWN_KEY)
  )
    return undefined;
  const payload = (answer as Record<string, unknown>)[THROWN_KEY];
  if (!payload || typeof payload !== "object" || !("error" in payload)) return undefined;
  const thrown = payload as SerializedThrown;
  if (!thrown.error) return { error: cloneable(thrown.value) };
  const Ctor = Object.hasOwn(BUILTIN_ERRORS, thrown.name) ? BUILTIN_ERRORS[thrown.name]! : Error;
  const err = new Ctor(thrown.message);
  if (thrown.name && err.name !== thrown.name) err.name = thrown.name;
  if (thrown.stack !== undefined) err.stack = thrown.stack;
  const code = thrown.code !== undefined ? cloneable(thrown.code) : undefined;
  const data = thrown.data !== undefined ? cloneable(thrown.data) : undefined;
  return {
    error: Object.assign(err, {
      remote: true,
      ...(code !== undefined && { code }),
      ...(data !== undefined && { data }),
      ...(thrown.retryable && { retryable: true }),
      ...(thrown.overloaded && { overloaded: true }),
    }),
  };
}
