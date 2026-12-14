import * as v from "valibot";
import type { WaitForEventFilter } from "iterate/api";
import { codedError, errorCode, releaseRpcSessions, withTimeout } from "iterate/lib";
import type { StreamEvent } from "iterate/stream/processor";
import {
  RUN_DEADLINE_MS,
  RunFailure,
  RunRequested,
  type RunOrigin,
  type RunSettled,
  type RunSettlement,
} from "iterate/stream/run";
import type { LibraryItx } from "../host.ts";

export type WaitForEventAt = (
  path: string,
  filter: WaitForEventFilter,
  givenUp: AbortSignal,
) => Promise<StreamEvent>;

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
      "    const value = await Promise.race([",
      "      origin === undefined ? script(itx) : script(itx, origin),",
      "      new Promise((_, reject) => {",
      `        deadline = setTimeout(() => reject(new Error("itx.run: the script did not finish within ${RUN_DEADLINE_MS / 60_000} minutes")), ${RUN_DEADLINE_MS});`,
      "      }),",
      "    ]);",
      "    const json = JSON.stringify(value);",
      "    return json === undefined ? undefined : JSON.parse(json);",
      "  } finally {",
      "    clearTimeout(deadline);",
      "  }",
      "}",
      "",
    ].join("\n"),
  };
}

export async function executeScript(itx: LibraryItx, code: string, origin?: RunOrigin): Promise<unknown> {
  const worker = (await itx.builtins.workers.get({ source: runScriptModule(code) })) as unknown as {
    run(origin?: RunOrigin): Promise<unknown>;
  };
  return worker.run(origin);
}

export async function runSettlementOf(execution: Promise<unknown>): Promise<RunSettlement> {
  const startedAt = Date.now();
  try {
    const json = await withTimeout(
      execution.then((value) => {
        try {
          return JSON.stringify(value);
        } finally {
          try {
            (value as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();
          } catch {
            // already released or not ours
          }
        }
      }),
      RUN_DEADLINE_MS,
      "itx.run",
    );
    return { status: "succeeded", result: json ? JSON.parse(json) : undefined };
  } catch (error) {
    if (Date.now() - startedAt >= RUN_DEADLINE_MS)
      return {
        status: "failed",
        error: `itx.run: the script did not finish within ${RUN_DEADLINE_MS / 60_000} minutes; it may have partly run, and it is not run again`,
        failureKind: "deadline",
      };
    const redirected = v.safeParse(RunFailure, error);
    return {
      status: "failed",
      error: String(error instanceof Error ? error.message : error).slice(0, 8_000),
      failureKind: redirected.success ? redirected.output.failureKind : "runtime",
    };
  }
}

const SCRIPT_RUN_WAIT_SLICE_MS = 5_000;
const SCRIPT_RUN_SLICE_ANSWER_MS = 4 * SCRIPT_RUN_WAIT_SLICE_MS;

const ScriptRunRequested = v.object({
  $itxScriptRunRequested: v.object({
    path: v.pipe(v.string(), v.startsWith("/")),
    requestOffset: v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
  }),
});
type ScriptRunRequested = v.InferOutput<typeof ScriptRunRequested>;

export async function requestScriptRun(
  itx: LibraryItx,
  path: string,
  script: unknown,
  options?: unknown,
): Promise<ScriptRunRequested> {
  if (typeof script !== "string" || !script.trim())
    throw new Error("itx.run(script): script is the text of a function, `async (itx) => { … }`");
  const asked = v.safeParse(RunRequested, { ...(typeof options === "object" && options), code: script });
  if (!asked.success)
    throw codedError(
      "INVALID_INPUT",
      'itx.run: turn names one event ("<path>@<offset>"), session a context, origin a record with a positive offset and environment a nonnegative offset',
    );
  const [requested] = await itx.builtins.append({
    type: "events.iterate.com/itx/run-requested",
    payload: asked.output,
  });
  return { $itxScriptRunRequested: { path, requestOffset: requested!.offset } };
}

async function settlementOfScriptRun(
  requested: ScriptRunRequested,
  waitForEventAt: WaitForEventAt,
): Promise<unknown> {
  const { path, requestOffset } = requested.$itxScriptRunRequested;
  const waitUntil = Date.now() + RUN_DEADLINE_MS + 60_000;
  let afterOffset = requestOffset;
  for (;;) {
    const remainingMs = waitUntil - Date.now();
    if (remainingMs <= 0)
      throw codedError(
        "WAIT_TIMEOUT",
        `itx.run: no settlement of run ${requestOffset} within ${(RUN_DEADLINE_MS + 60_000) / 60_000} minutes`,
      );
    let settled: StreamEvent;
    const sliceGivenUp = new AbortController();
    try {
      settled = await withTimeout(
        waitForEventAt(
          path,
          {
            type: "events.iterate.com/itx/run-settled",
            afterOffset,
            timeoutMs: Math.min(SCRIPT_RUN_WAIT_SLICE_MS, remainingMs),
          },
          sliceGivenUp.signal,
        ),
        SCRIPT_RUN_SLICE_ANSWER_MS,
        `itx.run: the wait for run ${requestOffset} on ${path}`,
      );
    } catch (error) {
      if (errorCode(error) === "WAIT_TIMEOUT") continue;
      if (errorCode(error) !== "TIMEOUT") throw error;
      sliceGivenUp.abort();
      console.warn({
        event: "itx-run.platform-failure-wait-unanswered",
        kind: "disconnected",
        message: "a wait for a run's settlement got no answer: asked again on a fresh stub",
        name: "waitForEvent",
        path,
        requestOffset,
      });
      continue;
    }
    afterOffset = settled.offset;
    const { requestOffset: settledOffset, settlement } = settled.payload as RunSettled;
    if (settledOffset !== requestOffset) continue;
    if (settlement.status === "succeeded") return settlement.result;
    throw Object.assign(new Error(settlement.error), { failureKind: settlement.failureKind });
  }
}

export function settlementOfRun(
  answer: unknown,
  waitForEventAt: WaitForEventAt,
): Promise<unknown> | undefined {
  const requested = v.safeParse(ScriptRunRequested, answer);
  if (!requested.success) return undefined;
  releaseRpcSessions([answer]); // parsed into a copy of its own
  return settlementOfScriptRun(requested.output, waitForEventAt);
}
