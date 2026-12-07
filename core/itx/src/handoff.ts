import * as cloudflareWorkers from "cloudflare:workers";
import type { Caller } from "./caller.ts";
import { newChain, type Cause } from "./cause.ts";

export type RemoteFrame = {
  readonly name: string;
  readonly startOffsetMs: number;
  readonly durationMs: number;
  readonly attrs?: Readonly<Record<string, string | number | boolean>>;
  readonly error?: string;
};

export type SanitizedRemoteFrames = {
  readonly frames: readonly RemoteFrame[];
  readonly dropped: number;
  readonly busyMs: number;
};

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseTraceparent(
  raw: unknown,
): { traceparent: string; traceId: string; spanId: string; traceFlags: string } | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return undefined;
  const [, traceId, spanId, traceFlags] = match;
  if (traceId === "00000000000000000000000000000000" || spanId === "0000000000000000") {
    return undefined;
  }
  return { traceparent: trimmed, traceId: traceId!, spanId: spanId!, traceFlags: traceFlags! };
}

export function formatTraceparent(
  spanContext: { traceId?: string; spanId?: string; traceFlags?: number } | null | undefined,
): string | undefined {
  if (!spanContext?.traceId || !spanContext?.spanId) return undefined;
  const flags = ((spanContext.traceFlags ?? 0) & 0xff).toString(16).padStart(2, "0");
  return parseTraceparent(`00-${spanContext.traceId}-${spanContext.spanId}-${flags}`)?.traceparent;
}

export function activeTraceparent(): string | undefined {
  try {
    const span = cloudflareWorkers.tracing?.getActiveSpan?.();
    return formatTraceparent(span?.spanContext?.());
  } catch {
    return undefined;
  }
}

export function withRequestTrace(cause: Cause | undefined, origin = "a request"): Cause {
  const begun = cause ?? newChain(origin);
  const trace = activeTraceparent()?.split("-")[1];
  return trace ? { ...begun, trace } : begun;
}

export function sanitizeRemoteFrames(raw: unknown): SanitizedRemoteFrames {
  if (!Array.isArray(raw)) return { frames: [], dropped: 0, busyMs: 0 };
  const frames: RemoteFrame[] = [];
  let dropped = 0;
  let busyMs = 0;

  for (const item of raw) {
    if (frames.length >= 64 || !isPlainRecord(item) || typeof item.name !== "string" || !item.name.trim()) {
      dropped += 1;
      continue;
    }
    const startOffsetMs =
      typeof item.startOffsetMs === "number" && Number.isFinite(item.startOffsetMs) && item.startOffsetMs >= 0
        ? Math.round(item.startOffsetMs * 1000) / 1000
        : 0;
    const durationMs =
      typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0
        ? Math.round(item.durationMs * 1000) / 1000
        : 0;
    const name = item.name.trim().slice(0, 64);
    const error = typeof item.error === "string" ? item.error.slice(0, 512) : undefined;

    let attrs: Record<string, string | number | boolean> | undefined;
    if (isPlainRecord(item.attrs)) {
      const out: Record<string, string | number | boolean> = {};
      let count = 0;
      for (const [k, v] of Object.entries(item.attrs)) {
        if (count >= 16) break;
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
        if (typeof v === "number" && !Number.isFinite(v)) continue;
        const key = k.startsWith("remote.") ? k.slice(0, 64) : `remote.${k.slice(0, 57)}`;
        out[key] = typeof v === "string" ? v.slice(0, 256) : v;
        count += 1;
      }
      if (count > 0) attrs = out;
    }

    const frame: RemoteFrame = { name, startOffsetMs, durationMs, attrs, error };
    if (JSON.stringify(frame).length > 4096) {
      dropped += 1;
      continue;
    }
    frames.push(frame);
    busyMs += durationMs;
  }

  return { frames, dropped, busyMs: Math.round(busyMs * 1000) / 1000 };
}

export function unwrapRemoteFrames(
  raw: unknown,
): { frames: unknown[]; result: unknown } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if (Object.getPrototypeOf(raw) !== Object.prototype) return undefined;
  if (!Object.hasOwn(raw, "__iterateRemoteFrames")) return undefined;
  const envelope = raw as { __iterateRemoteFrames?: unknown; result?: unknown };
  if (!Array.isArray(envelope.__iterateRemoteFrames)) return undefined;
  return { frames: envelope.__iterateRemoteFrames, result: envelope.result };
}

export function requestWithTraceparent(request: Request, traceparent: string | undefined): Request {
  if (!traceparent || request.headers.has("traceparent") || request.headers.has("upgrade")) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("traceparent", traceparent);
  return new Request(request, { headers });
}

export function stampActiveSpan(path: string, caller?: Caller): void {
  try {
    const span = cloudflareWorkers.tracing?.getActiveSpan?.();
    if (!span) return;
    const attrs: Record<string, string | number | boolean> = { "iterate.path": path };
    if (caller) {
      attrs["iterate.caller_kind"] = caller.platform
        ? "platform"
        : caller.config
          ? "config"
          : caller.app
            ? "app"
            : caller.principal
              ? "member"
              : caller.mind
                ? "mind"
                : "anonymous";
      if (caller.cause?.chain) attrs["iterate.cause_chain"] = caller.cause.chain.slice(0, 128);
      if (caller.cause?.depth !== undefined) attrs["iterate.cause_depth"] = caller.cause.depth;
      if (caller.cause?.trace) attrs["iterate.request_trace"] = caller.cause.trace;
    }
    span.setAttributes(attrs);
  } catch {
  }
}
