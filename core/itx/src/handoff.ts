// handoff.ts — Coherent context handoff across fetch, globalOutbound, Workers RPC, and Cap'n Web.
//
// Three-tier trust model:
//   1. `authority` (capability-bound, unforgeable): minted only from Boundary auth, immutable
//      `ctx.props`, or kernel memory. Never deserialized from untrusted headers or RPC args.
//   2. `flow` (monotonic guard): may cross boundaries, but every ingress clamps/tightens it
//      (depth + 1, min(parent, incoming) deadline) so forging can only restrict the caller.
//   3. `trace` (advisory): validated, length-bounded W3C traceparent/tracestate and remote actor
//      identity. Never used for authorization decisions.
import { AsyncLocalStorage } from "node:async_hooks";
import * as cloudflareWorkers from "cloudflare:workers";
import type { Caller } from "./caller.ts";
import type { Cause } from "./cause.ts";

export type TraceContext = {
  /** Active Cloudflare Workers traceparent (`00-<traceId>-<spanId>-<flags>`), when sampled. */
  readonly traceparent?: string;
  /** Optional W3C tracestate (ASCII, <= 512 bytes). */
  readonly tracestate?: string;
  /** Validated inbound traceparent from an external actor/client (stored as attribute only). */
  readonly remoteTrace?: string;
  /** Name/key of the remote actor being invoked (e.g. `itx.clients.esp32-kitchen`). */
  readonly remoteActor?: string;
};

/** The ONLY subset ever sent to or accepted from untrusted wire callers (Cap'n Web / headers). */
export type WireContext = {
  readonly traceparent?: string;
  readonly tracestate?: string;
  readonly deadlineMs?: number;
};

export type HandoffContext = {
  readonly authority: {
    readonly caller: Caller;
    readonly contextPath: string;
  };
  readonly flow: {
    readonly cause?: Cause;
    readonly deadlineMs?: number;
  };
  readonly trace: TraceContext;
};

/** Clock-skew-free tracing frame reported by any external actor (iframe, browser, ESP32, HA). */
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
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;

export const handoffStorage = new AsyncLocalStorage<HandoffContext>();

export function getHandoff(): HandoffContext | undefined {
  return handoffStorage.getStore();
}

export function withHandoff<T>(context: HandoffContext, fn: () => T): T {
  return handoffStorage.run(context, fn);
}

/** Validates a W3C `traceparent` string, rejecting malformed or all-zero trace/span IDs. */
export function parseTraceparent(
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

/** Formats a Cloudflare Workers `SpanContext` into a valid W3C `traceparent`, or undefined if unsampled/zero. */
export function formatTraceparent(
  spanContext: { traceId?: string; spanId?: string; traceFlags?: number } | null | undefined,
): string | undefined {
  if (!spanContext?.traceId || !spanContext?.spanId) return undefined;
  const flags = ((spanContext.traceFlags ?? 0) & 0xff).toString(16).padStart(2, "0");
  return parseTraceparent(`00-${spanContext.traceId}-${spanContext.spanId}-${flags}`)?.traceparent;
}

/** Reads the active Cloudflare Workers span context as a W3C `traceparent`, when available. */
export function activeTraceparent(): string | undefined {
  try {
    const span = cloudflareWorkers.tracing?.getActiveSpan?.();
    return formatTraceparent(span?.spanContext?.());
  } catch {
    return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Extracts ONLY the safe, bounded wire subset (`traceparent`, `tracestate`, `deadlineMs`).
 *  Any forged authority fields (`principal`, `platform`, `config`, `app`, etc.) are ignored. */
export function sanitizeWireContext(input: unknown): WireContext {
  if (!isPlainRecord(input)) return {};
  const parsed = parseTraceparent(input.traceparent);
  const tracestate =
    typeof input.tracestate === "string" &&
    input.tracestate.length > 0 &&
    input.tracestate.length <= 512 &&
    PRINTABLE_ASCII_RE.test(input.tracestate)
      ? input.tracestate
      : undefined;
  const deadlineMs =
    typeof input.deadlineMs === "number" &&
    Number.isFinite(input.deadlineMs) &&
    input.deadlineMs > 0
      ? Math.floor(input.deadlineMs)
      : undefined;
  return {
    traceparent: parsed?.traceparent,
    tracestate,
    deadlineMs,
  };
}

/** Monotonically tightens a deadline: incoming wire context can only make a deadline earlier. */
export function clampDeadlineMs(
  existing: number | undefined,
  incoming: number | undefined,
): number | undefined {
  if (existing === undefined) return incoming;
  if (incoming === undefined) return existing;
  return Math.min(existing, incoming);
}

/** Merges an untrusted `WireContext` into a `Caller` without ever touching authority fields. */
export function mergeWireContextIntoCaller(caller: Caller, input: unknown): Caller {
  const wire = sanitizeWireContext(input);
  const deadlineMs = clampDeadlineMs(caller.deadlineMs, wire.deadlineMs);
  const trace: TraceContext | undefined =
    wire.traceparent || wire.tracestate || caller.trace
      ? {
          ...caller.trace,
          remoteTrace: wire.traceparent || caller.trace?.remoteTrace,
          tracestate: wire.tracestate || caller.trace?.tracestate,
        }
      : undefined;
  if (deadlineMs === caller.deadlineMs && !trace) return caller;
  return {
    ...caller,
    deadlineMs,
    trace,
  };
}

/** Bounds and prefixes untrusted tracing frames from any external actor (iframe, ESP32, HA, CLI). */
export function sanitizeRemoteFrames(raw: unknown): SanitizedRemoteFrames {
  if (!Array.isArray(raw)) return { frames: [], dropped: 0, busyMs: 0 };
  const frames: RemoteFrame[] = [];
  let dropped = 0;
  let busyMs = 0;

  for (const item of raw) {
    if (frames.length >= 64 || !isPlainRecord(item)) {
      dropped += 1;
      continue;
    }
    if (typeof item.name !== "string" || !item.name.trim()) {
      dropped += 1;
      continue;
    }
    const startOffsetMs =
      typeof item.startOffsetMs === "number" &&
      Number.isFinite(item.startOffsetMs) &&
      item.startOffsetMs >= 0
        ? Math.round(item.startOffsetMs * 1000) / 1000
        : 0;
    const durationMs =
      typeof item.durationMs === "number" &&
      Number.isFinite(item.durationMs) &&
      item.durationMs >= 0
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

    const frame: RemoteFrame = {
      name,
      startOffsetMs,
      durationMs,
      attrs,
      error,
    };
    if (JSON.stringify(frame).length > 4096) {
      dropped += 1;
      continue;
    }
    frames.push(frame);
    busyMs += durationMs;
  }

  return { frames, dropped, busyMs: Math.round(busyMs * 1000) / 1000 };
}

/** Unwraps `{ __iterateRemoteFrames, result }` ONLY from plain JSON objects.
 *  Never triggers Proxy traps (`in` / `get`) on Cap'n Web stubs, Workers RPC stubs, or host objects. */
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

/** Attaches W3C `traceparent` to an outbound Request unless already set or a WebSocket upgrade. */
export function requestWithTraceparent(request: Request, traceparent: string | undefined): Request {
  if (!traceparent || request.headers.has("traceparent") || request.headers.has("upgrade")) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("traceparent", traceparent);
  return new Request(request, { headers });
}

/** Stamps non-PII handoff metadata onto the currently active Cloudflare Workers span. */
export function stampActiveSpan(path: string, caller?: Caller): void {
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
    if (caller.deadlineMs !== undefined) attrs["iterate.deadline_ms"] = caller.deadlineMs;
    if (caller.trace?.remoteTrace) attrs["iterate.remote_trace"] = caller.trace.remoteTrace;
    if (caller.trace?.remoteActor) attrs["iterate.remote_actor"] = caller.trace.remoteActor;
  }
  span.setAttributes(attrs);
}
