import { errorCode } from "../lib.ts";
import type { StreamEventInput } from "../stream/processor.ts";
import { cut, pathOf } from "./cut.ts";

export type CodeFailedWhere = "fetch" | "waitUntil";

let sent = { minute: -1, kinds: new Set<string>() };

export function codeFailedFact(
  where: CodeFailedWhere,
  caught: unknown,
  request?: Request,
): StreamEventInput | undefined {
  if (isLoopLimit(caught)) return undefined;
  const minute = Math.floor(Date.now() / 60_000);
  if (sent.minute !== minute) sent = { minute, kinds: new Set() };
  const error = boundedError(caught);
  const kind = fingerprintOf(`${where}\n${error.name}\n${error.message.split("\n")[0]}`);
  if (sent.kinds.has(kind) || sent.kinds.size >= 30) return undefined;
  sent.kinds.add(kind);
  return {
    type: "events.iterate.com/mind/code-failed",
    idempotencyKey: `code-failed:${kind}:${minute}`,
    payload: {
      where,
      ...(request && {
        method: request.method.slice(0, 20),
        path: pathOf(new URL(request.url).pathname),
      }),
      error,
    },
  };
}

function boundedError(caught: unknown): { name: string; message: string; stack?: string } {
  try {
    if (caught instanceof Error)
      return {
        name: scrubbed(String(caught.name || "Error"), 100),
        message: scrubbed(String(caught.message), 1_024),
        ...(caught.stack && { stack: scrubbed(String(caught.stack), 4_000) }),
      };
    if (typeof caught === "object" && caught) return { name: "ObjectThrown", message: "" };
    return { name: `${typeof caught}Thrown`, message: scrubbed(String(caught), 1_024) };
  } catch {
    return { name: "UnreadableThrown", message: "" };
  }
}

export function scrubbedError(caught: unknown): Error {
  const { name, message, stack } = boundedError(caught);
  return Object.assign(new Error(message), { name, stack: stack || `${name}: ${message}` });
}

function isLoopLimit(caught: unknown): boolean {
  try {
    return errorCode(caught) === "LOOP_LIMIT";
  } catch {
    return false;
  }
}

function scrubbed(text: string, max: number): string {
  return cut(text.slice(0, 2 * max))
    .replace(/\b(bearer|basic)\s+[^\s"',;)]+/gi, "$1 [cut]")
    .replace(/\b((?:set-)?cookie)(["']?\s*[:=]\s*["']?)[^\n"']*/gi, "$1$2[cut]")
    .replace(
      /\b(token|key|secret|password|authorization|cookie)(["']?\s*[:=]\s*["']?)(?!bearer\b|basic\b)[^\s"',;)]+/gi,
      "$1$2[cut]",
    )
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, "[cut]")
    .slice(0, max);
}

function fingerprintOf(text: string): string {
  let hash = 0x811c9dc5;
  for (let at = 0; at < text.length; at++)
    hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193) >>> 0;
  return hash.toString(36);
}
