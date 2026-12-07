import { errorCode, LOOP_LIMIT_HEADER, reportIssue } from "iterate/lib";
import {
  failureKind,
  isPlatformFailureKind,
  logPlatformFailure,
  RETRY_AFTER_MS,
  unavailableError,
} from "iterate/platform-retry";

export { unavailableError };

export function unavailable(error: unknown): unknown {
  const kind = failureKind(error);
  if (!isPlatformFailureKind(kind) || errorCode(error)) return error;
  return unavailableError(kind, error instanceof Error ? error.message : String(error));
}

function unavailableAnswer(
  error: unknown,
): { status: 502 | 503; headers: Record<string, string> } | undefined {
  if (errorCode(error) === "RPC_STUB_OFFLINE") return { status: 502, headers: {} };
  const kind = failureKind(error);
  if (!isPlatformFailureKind(kind)) return undefined;
  return {
    status: 503,
    headers: { "retry-after": String(RETRY_AFTER_MS[kind] / 1000), "cache-control": "no-store" },
  };
}

export function expressionFetchErrorAnswer(
  error: unknown,
  itxExpression: string,
  path?: string,
): Response {
  const code = errorCode(error);
  const unavailable = unavailableAnswer(error);
  if (code === "LOOP_LIMIT")
    return new Response(`508: ${(error as Error).message}\n`, {
      status: 508,
      headers: { [LOOP_LIMIT_HEADER]: "recorded" },
    });
  const status =
    code === "NO_ITX_EXPRESSION_MATCH"
      ? 404
      : code === "FACET_NO_UPGRADE" || code === "INVALID_INPUT"
        ? 400
        : (unavailable?.status ?? 500);
  if (status === 500)
    reportIssue("iterate-context.expression-fetch", error, {
      itxExpression,
      ...(path && { path }),
    });
  const kind = failureKind(error);
  if (status === 502 || kind === "deploy-reset")
    console.info({
      event: status === 502 ? "expression-fetch.rpc-stub-offline" : "expression-fetch.deploy-reset",
      itxExpression,
      ...(path && { path }),
    });
  else if (isPlatformFailureKind(kind))
    logPlatformFailure("expression-fetch", "answered", kind, {
      name: "expression-fetch",
      itxExpression,
      ...(path && { path }),
      message: String(error),
    });
  return new Response(`expression fetch error: ${messageOf(error)}\n`, {
    status,
    headers: {
      ...unavailable?.headers,
      ...(status === 502 && { "x-iterate-rpc-stub-offline": itxExpression }),
    },
  });
}

export async function failedPageAnswer(
  request: Request,
  answer: Response,
  error: unknown,
): Promise<Response> {
  if (answer.status !== 500 || request.headers.get("sec-fetch-dest") !== "document") return answer;
  await answer.body?.cancel();
  return new Response(
    `This page failed: ${messageOf(error)}\n\nThe mind tries to record this error for its owners.\n`,
    { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } },
  );
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
