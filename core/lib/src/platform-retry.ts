import { codedError } from "./lib.ts";

export type FailureKind = "refused" | PlatformFailureKind | "failed";

export type PlatformFailureKind = "deploy-reset" | "disconnected" | "overloaded";

export const RETRY_AFTER_MS: Record<PlatformFailureKind, number> = {
  "deploy-reset": 1_000,
  disconnected: 1_000,
  overloaded: 10_000,
};

export const unavailableError = (kind: PlatformFailureKind, message: string) =>
  codedError("UNAVAILABLE", message, { kind, retryAfterMs: RETRY_AFTER_MS[kind] });

export function failureKind(error: unknown): FailureKind {
  if (!(error instanceof Object)) return "failed";
  const stamped = error as {
    code?: unknown;
    data?: { kind?: unknown };
    retryable?: unknown;
    overloaded?: unknown;
  };
  if (stamped.code === "UNAVAILABLE")
    return isPlatformFailureKind(stamped.data?.kind) ? stamped.data.kind : "failed";
  if (typeof stamped.code === "string") return "refused";
  const text = messagesOf(error);
  if (/reset because its code was updated/.test(text) || ASKED_RESET_MESSAGE.test(text))
    return "deploy-reset";
  if (stamped.overloaded === true || OVERLOADED_MESSAGE.test(text)) return "overloaded";
  if (stamped.retryable === true || DISCONNECTED_MESSAGE.test(text)) return "disconnected";
  return "failed";
}

const ASKED_RESET_MESSAGE =
  /^itx\.(abort\(\) reset the context|newVersion\(\) started a new version of) /m;
const OVERLOADED_MESSAGE =
  /is overloaded|exceeded timeout which caused object to be reset|exceeded its (memory|CPU time) limit and was reset|KV [A-Z]+ failed: (429|408)\b/;
const DISCONNECTED_MESSAGE =
  /Network connection lost|storage\b.*\bcaused object to be reset|this Durable Object instance is no longer active|Replica disconnected|transient issue on remote node|client disconnected|KV [A-Z]+ failed: 5\d\d\b/;

function messagesOf(error: unknown): string {
  const messages: string[] = [];
  for (let cause = error, depth = 0; cause instanceof Error && depth < 3; depth++) {
    messages.push(cause.message);
    cause = cause.cause;
  }
  return messages.join("\n");
}

export const isPlatformFailureKind = (kind: unknown): kind is PlatformFailureKind =>
  kind === "deploy-reset" || kind === "disconnected" || kind === "overloaded";

export class HttpAnswerError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(message: string, answer: Pick<Response, "status" | "headers">) {
    super(message);
    this.status = answer.status;
    this.retryAfterMs = retryAfterMs(answer.headers.get("retry-after"));
  }
}

export function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const untilMs = Date.parse(header) - Date.now();
  return Number.isFinite(untilMs) ? Math.max(untilMs, 0) : undefined;
}

export function httpFailureKind(answer: unknown): FailureKind {
  const status =
    answer instanceof Response || answer instanceof HttpAnswerError ? answer.status : undefined;
  if (status === 429 || status === 408) return "overloaded";
  if (status !== undefined) return status >= 500 ? "disconnected" : "refused";
  if (answer instanceof TypeError) return "disconnected";
  return failureKind(answer);
}

export type Schedule = { delaysMs: readonly number[]; repeatsOverload: boolean };

export const ONCE_NOW: Schedule = { delaysMs: [0], repeatsOverload: false };
export const UPSTREAM_ONCE: Schedule = { delaysMs: [1_000], repeatsOverload: false };
export const RELAY_BURST: Schedule = { delaysMs: [0, 1_000, 3_000], repeatsOverload: false };

export const durableLadderDelayMs = (attempt: number, capMs = 30 * 60_000) =>
  Math.round(Math.min(1_000 * 2 ** (attempt - 1), capMs) * (0.8 + Math.random() * 0.4));

export async function retryPlatformFailures<T>(
  attempt: () => Promise<T>,
  options: {
    area: string;
    schedule: Schedule;
    idempotent: boolean | ((error: unknown) => boolean);
    kind: (error: unknown) => FailureKind;
    describe: (error: unknown) => Record<string, unknown>;
    signal?: AbortSignal;
  },
): Promise<T> {
  const { schedule, signal } = options;
  for (let attempts = 1; ; attempts++) {
    try {
      return await attempt();
    } catch (error) {
      const kind = options.kind(error);
      const idempotent =
        typeof options.idempotent === "function" ? options.idempotent(error) : options.idempotent;
      if (!isPlatformFailureKind(kind)) throw error;
      const fields = { message: String(error), ...options.describe(error) };
      if (!idempotent) {
        logPlatformFailure(options.area, "not-repeated", kind, fields);
        throw error;
      }
      const delayMs = schedule.delaysMs[attempts - 1];
      const repeats =
        delayMs !== undefined &&
        (kind !== "overloaded" || schedule.repeatsOverload) &&
        !signal?.aborted;
      if (repeats) {
        const askedMs = error instanceof HttpAnswerError ? (error.retryAfterMs ?? 0) : 0;
        const retryInMs = Math.max(
          jitteredMs(delayMs),
          Math.min(askedMs, Math.max(...schedule.delaysMs)),
        );
        logPlatformFailure(options.area, "retry", kind, {
          ...fields,
          attempt: attempts,
          retryInMs,
        });
        await pause(retryInMs, signal);
        if (!signal?.aborted) continue;
      }
      logPlatformFailure(options.area, "gave-up", kind, { ...fields, attempts });
      throw error;
    }
  }
}

export const jitteredMs = (delayMs: number) =>
  Math.round(delayMs / 2 + (Math.random() * delayMs) / 2);

function pause(ms: number, signal: AbortSignal | undefined) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function logPlatformFailure(
  area: string,
  action: string,
  kind: PlatformFailureKind,
  fields: Record<string, unknown>,
): void {
  if (kind === "deploy-reset")
    console.info({ event: `${area}.deploy-reset-${action}`, kind, ...fields });
  else console.warn({ event: `${area}.platform-failure-${action}`, kind, ...fields });
}
