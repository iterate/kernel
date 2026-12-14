import { SANDBOX_REQUEST_REFUSED_HEADER } from "iterate/mind-api";
import * as v from "valibot";

export const SandboxRequestFailed = v.object({
  method: v.string(),
  url: v.string(),
  upgrade: v.boolean(),
  status: v.optional(v.pipe(v.number(), v.safeInteger())),
  error: v.optional(v.string()),
  filter: v.string(),
  refused: v.optional(v.string()),
});
export type SandboxRequestFailed = v.InferOutput<typeof SandboxRequestFailed>;

const TEXT_LIMIT = 300;
const cut = (text: string) => (text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text);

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

const textWithoutSecrets = (text: string) =>
  text.replace(/\b(https?|wss?):\/\/[^\s"'<>)]+/g, (address) => {
    try {
      const url = new URL(address);
      return `${url.origin}${pathWithoutSecrets(url.pathname)}`;
    } catch {
      return HIDDEN;
    }
  });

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

export const FAILED_REQUESTS_PER_RUN = 100;

export class FailedRequestsOfARun {
  readonly #recorded = new Set<string>();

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
