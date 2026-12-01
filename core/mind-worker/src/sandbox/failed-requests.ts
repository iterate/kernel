// A REQUEST THAT A FILTERED SANDBOX GOT NO GOOD ANSWER TO leaves a fact on the sandbox's log
// (`events.iterate.com/sandbox/request-failed`). The tool in the container prints a filter's 403
// as the remote site's, and the log held nothing of it, so an agent blamed the service and never
// looked at its own filter. The egress (./egress.ts) sees an answer and not who made it: the
// rule's module is another context's code, and what it passes on goes out from there. So the
// fact is certain only when the filter says so itself, with `SANDBOX_REQUEST_REFUSED_HEADER` on
// its answer (`refused`). Without that word the fact says what is known: the request went
// through the rule that it names, and the filter or the service answered it.
import { SANDBOX_REQUEST_REFUSED_HEADER } from "iterate/mind-api";
import { z } from "zod";

/** The address has no query, and no path segment that could be a secret: either may hold a token,
 *  and the log keeps what it is given. */
export const SandboxRequestFailed = z.object({
  method: z.string(),
  url: z.string(),
  /** A WebSocket's handshake: it reaches a filter as a `GET` with `upgrade: websocket`. */
  upgrade: z.boolean(),
  status: z.number().int().optional(),
  /** No answer at all: what the call of `itx.fetch` threw (a masked `itx.fetch`, a module that
   *  fails). */
  error: z.string().optional(),
  /** Which rule the sandbox's requests go through (./own-session.ts `requestFilterOf`). */
  filter: z.string(),
  /** The filter's own word that it refused the request: its answer's header, kept as the filter
   *  wrote it. */
  refused: z.string().optional(),
});
export type SandboxRequestFailed = z.infer<typeof SandboxRequestFailed>;

const TEXT_LIMIT = 300;
const cut = (text: string) => (text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text);

/** A token in a path (`/bot<token>/sendMessage`) must not land on the log either. No rule knows a
 *  secret from an id, so a segment that could be one is not kept: 20 characters or more with a run
 *  of 16 letters, digits, `_` and `-` that holds both a letter and a digit. */
const HIDDEN = "<hidden>";
const couldBeASecret = (segment: string) =>
  segment.length >= 20 &&
  (segment.match(/[A-Za-z0-9_-]{16,}/g) ?? []).some(
    (run) => /[A-Za-z]/.test(run) && /[0-9]/.test(run),
  );
const pathWithoutSecrets = (pathname: string) =>
  pathname
    .split("/")
    .map((segment) => (couldBeASecret(segment) ? HIDDEN : segment))
    .join("/");

/** What a call threw may quote an address whole, with its query: each address in the text is kept
 *  as the fact's own is, with no query and no segment that could be a secret. */
const textWithoutSecrets = (text: string) =>
  text.replace(/\b(https?|wss?):\/\/[^\s"'<>)]+/g, (address) => {
    try {
      const url = new URL(address);
      return `${url.origin}${pathWithoutSecrets(url.pathname)}`;
    } catch {
      return HIDDEN;
    }
  });

/** What the fact holds of a request and its answer, or null for an answer that is no failure: a
 *  status under 400 that no filter marked. `answer` is the Response, or what the call threw. */
export function failedRequestOf(
  request: Request,
  answer: Response | { error: unknown },
): Omit<SandboxRequestFailed, "filter"> | null {
  const url = new URL(request.url);
  const asked = {
    method: request.method,
    url: cut(`${url.origin}${pathWithoutSecrets(url.pathname)}`),
    upgrade: request.headers.get("upgrade")?.toLowerCase() === "websocket",
  };
  if (!(answer instanceof Response)) return { ...asked, error: cut(textWithoutSecrets(String(answer.error))) };
  const refused = answer.headers.get(SANDBOX_REQUEST_REFUSED_HEADER);
  if (refused === null && answer.status < 400) return null;
  return {
    ...asked,
    status: answer.status,
    ...(refused === null ? {} : { refused: cut(refused) }),
  };
}

/** A tool that tries again must not fill the log: more distinct requests than this are not
 *  recorded. */
export const FAILED_REQUESTS_PER_RUN = 100;

/** ONE FACT FOR EACH DISTINCT REQUEST OF A RUN: the container's object holds one of these and
 *  empties it when a container starts or stops (./container.ts). An object that is evicted while
 *  its container runs forgets, and such a request is then recorded once more. */
export class FailedRequestsOfARun {
  readonly #recorded = new Set<string>();

  /** Whether this request is to be recorded: true once for each, up to the limit. */
  first(failed: Omit<SandboxRequestFailed, "filter">): boolean {
    const key = JSON.stringify([
      failed.method,
      failed.url,
      failed.upgrade,
      failed.status ?? failed.error,
      failed.refused !== undefined,
    ]);
    if (this.#recorded.has(key) || this.#recorded.size >= FAILED_REQUESTS_PER_RUN) return false;
    this.#recorded.add(key);
    return true;
  }

  clear(): void {
    this.#recorded.clear();
  }
}
