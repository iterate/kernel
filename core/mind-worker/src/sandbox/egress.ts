import { WorkerEntrypoint } from "cloudflare:workers";
import {
  contextAt,
  DurableObjectNameCodec,
  encodeFetchExpression,
  ITX_EXPRESSION_FETCH_HEADER,
  serveSession,
  stampCallerHeaders,
} from "core-itx";
import { SANDBOX_SESSION_REFUSED_HEADER } from "iterate/mind-api";
import { mindWorkerConfigOf } from "../config.ts";
import { concatBytes } from "../bytes.ts";
import type { Env } from "../env.ts";
import type { SandboxContainer } from "./container.ts";
import { failedRequestOf } from "./failed-requests.ts";
import {
  asHeaderValue,
  asksForOwnSession,
  egressFilterOf,
  ownSessionOf,
  ownSessionRoot,
  requestFilterOf,
  sessionWatch,
} from "./own-session.ts";

export const CONTAINER_CALLBACK_PREFIX = "/.iterate/container-callback/";

export class SandboxEgress extends WorkerEntrypoint<Env, { iterateContextName: string }> {
  override async fetch(request: Request): Promise<Response> {
    const { path } = DurableObjectNameCodec.parse(this.ctx.props.iterateContextName);
    const { controlPlaneHostname } = mindWorkerConfigOf(this.env);
    if (isContainerCallback(request, controlPlaneHostname))
      return this.#containerCallback(path, request);
    if (!asksForOwnSession(request, controlPlaneHostname)) {
      const answer = await this.#send(request, path).catch((error: unknown) => {
        this.#recordFailed(path, request, { error });
        throw error;
      });
      this.#recordFailed(path, request, answer);
      return answer;
    }
    const filter = await this.#filter(path);
    if (!filter) return this.#session(path);
    console.info({ event: "sandbox.session-refused", path, filter });
    const answer = await this.#send(request, path).catch((error: unknown) => {
      console.warn({ event: "sandbox.session-refused-send-failed", path, error: String(error) });
      return null;
    });
    if (answer && answer.status !== 401) return answer;
    const headers = new Headers(answer?.headers);
    headers.set(SANDBOX_SESSION_REFUSED_HEADER, asHeaderValue(filter));
    return new Response(answer ? answer.body : "This sandbox gets no session with its mind\n", {
      status: 401,
      headers,
    });
  }

  async #containerCallback(path: string, request: Request): Promise<Response> {
    const facet = await this.#container.callbackFacet();
    if (!facet) return new Response("no callback facet configured\n", { status: 404 });
    const answer = await contextAt(path).invoke(
      ["itx", "builtins", "facets", ["get", facet], ["fetch", request]],
      [],
      { principal: null, path },
    );
    return answer instanceof Response ? answer : new Response(null, { status: 204 });
  }

  async #send(request: Request, path: string): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket")
      return this.#upgrade(request, path);
    const answer = await contextAt(path).invoke(["itx", ["fetch", request]], [], {
      principal: null,
      path,
    });
    return withKnownLength(answer as Response, request);
  }

  async #filter(path: string): Promise<string | null> {
    return egressFilterOf(await this.#rules(path));
  }

  #rules(path: string): Promise<unknown> {
    return contextAt(path).invoke(["itx", "builtins", "rewriteRules", ["list"]], [], {
      principal: null,
      path,
    });
  }

  get #container(): DurableObjectStub<SandboxContainer> {
    const { SandboxContainer } = this.ctx.exports as unknown as {
      SandboxContainer: DurableObjectNamespace<SandboxContainer>;
    };
    return SandboxContainer.getByName(this.ctx.props.iterateContextName);
  }

  #recordFailed(path: string, request: Request, answer: Response | { error: unknown }): void {
    const failed = failedRequestOf(request, answer);
    if (!failed) return;
    const record = async () => {
      const filter = requestFilterOf(await this.#rules(path));
      if (!filter || !(await this.#container.firstSuchFailedRequest(failed))) return;
      const payload = { ...failed, filter };
      console.info({ event: "sandbox.request-failed", path, ...payload });
      const event = { type: "events.iterate.com/sandbox/request-failed", payload };
      await contextAt(path).invoke(["itx", "builtins", ["append", event]], [], {
        principal: null,
        path,
      });
    };
    this.ctx.waitUntil(
      record().catch((error: unknown) =>
        console.warn({ event: "sandbox.request-failed-not-recorded", path, error: String(error) }),
      ),
    );
  }

  async #session(path: string): Promise<Response> {
    const container = this.#container;
    const used = () =>
      container.used().catch((error: unknown) => {
        console.warn({ event: "sandbox.session-not-stamped", path, error: String(error) });
      });
    // At the fixed point: the fact is the platform's record, which no row of the sandbox masks.
    const record = (fact: "opened" | "ended", payload: { reason?: string }) => {
      console.info({ event: `sandbox.session-${fact}`, path, ...payload });
      const event = { type: `events.iterate.com/sandbox/session-${fact}`, payload };
      this.ctx.waitUntil(
        contextAt(path)
          .invoke(["itx", "builtins", ["append", event]], [], { principal: null, path })
          .catch((error: unknown) =>
            console.warn({ event: "sandbox.session-not-recorded", path, error: String(error) }),
          ),
      );
    };
    this.ctx.waitUntil(used());
    record("opened", {});
    return serveSession(this.ctx, {
      ...ownSessionOf(path),
      root: ownSessionRoot,
      endsAt: null,
      endReason: "",
      onFrame: sessionWatch({
        now: () => Date.now(),
        used,
        filter: () => this.#filter(path),
        ended: (reason) => record("ended", { reason }),
      }),
    });
  }

  async #upgrade(request: Request, path: string): Promise<Response> {
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()])
      if (/^x-(itx|iterate)-/i.test(name)) headers.delete(name);
    stampCallerHeaders(headers, { principal: null, path });
    headers.set(ITX_EXPRESSION_FETCH_HEADER, encodeFetchExpression(["itx"]));
    const answer = await contextAt(path).fetch(new Request(request, { headers }));
    if (answer.status !== 101 || !answer.webSocket) return answer;
    const answered = new Headers(answer.headers);
    answered.delete("upgrade");
    answered.delete("connection");
    return new Response(null, { status: 101, webSocket: answer.webSocket, headers: answered });
  }
}

export function isContainerCallback(request: Request, controlPlaneHostname: string): boolean {
  const url = new URL(request.url);
  return (
    url.hostname === controlPlaneHostname && url.pathname.startsWith(CONTAINER_CALLBACK_PREFIX)
  );
}

const BUFFER_UP_TO_BYTES = 32 * 1024 * 1024;

async function withKnownLength(response: Response, request: Request): Promise<Response> {
  const { status, headers, body } = response;
  const bodiless =
    !body || request.method === "HEAD" || status === 101 || status === 204 || status === 304;
  if (bodiless) return response;
  const decoded = /^(gzip|br)$/i.test(headers.get("content-encoding") ?? "");
  const answer = (bytes: BodyInit) => {
    const plain = new Response(bytes, response);
    if (decoded) {
      plain.headers.delete("content-encoding");
      plain.headers.delete("content-length");
    }
    return plain;
  };
  const declared = Number(headers.get("content-length"));
  if (
    !decoded &&
    headers.has("content-length") &&
    Number.isSafeInteger(declared) &&
    declared >= 0
  ) {
    const { readable, writable } = new FixedLengthStream(declared);
    void body.pipeTo(writable).catch(() => undefined);
    return new Response(readable, response);
  }
  if (headers.get("content-type")?.startsWith("text/event-stream")) return response;
  const reader = body.getReader();
  const held: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const known = answer(concatBytes(held));
      known.headers.set("content-length", String(size));
      return known;
    }
    held.push(value);
    size += value.byteLength;
    if (size > BUFFER_UP_TO_BYTES) {
      const rest = new ReadableStream<Uint8Array>({
        start: (controller) => {
          for (const chunk of held) controller.enqueue(chunk);
        },
        pull: async (controller) => {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: () => reader.cancel(),
      });
      return answer(rest);
    }
  }
}
