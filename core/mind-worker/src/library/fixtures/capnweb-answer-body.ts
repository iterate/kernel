// capnweb-answer-body.ts — a context that holds a capnweb connection whose answers are streamed
// bodies, run in workerd by ../capnweb-answer-body.test.ts. One Worker: the kernel (core-itx), the
// connection of ../capnweb.ts as the root `connectToCapnweb`, and an upstream capnweb server as
// the egress, which answers a Response whose body arrives line by line (as a model's answer does
// through `itx.ai` of a mind that iterate Cloud lends its AI binding to).
import { DurableObject, env } from "cloudflare:workers";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { contextAt, defineItxHost } from "core-itx";
import { connectToCapnweb } from "../capnweb.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = { UPSTREAM: DurableObjectNamespace<Upstream> };

const upstreamOf = () => (env as unknown as Env).UPSTREAM.getByName("upstream");

const encoder = new TextEncoder();

/** What the upstream saw: sockets opened and closed, and bodies whose reader went away. */
const seen = { opened: 0, closed: 0, bodiesCancelled: 0 };

class SlowAnswers extends RpcTarget {
  /** A Response whose body is `lines` lines, one each `everyMs`. */
  answer({ lines, everyMs }: { lines: number; everyMs: number }): Response {
    let line = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (line === lines) return controller.close();
          await scheduler.wait(everyMs);
          controller.enqueue(encoder.encode(`${line++}\n`));
        },
        cancel() {
          seen.bodiesCancelled += 1;
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  }
  /** The same lines as a bare stream, with no Response around it. */
  stream(input: { lines: number; everyMs: number }): ReadableStream<Uint8Array> {
    return this.answer(input).body!;
  }
}

/** The upstream: a capnweb server on each socket. A Durable Object, so one isolate holds `seen`. */
export class Upstream extends DurableObject {
  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/seen") return Response.json(seen);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("capnweb over a WebSocket only\n", { status: 426 });
    const pair = new WebSocketPair();
    const server = pair[1];
    server.accept();
    seen.opened += 1;
    server.addEventListener("close", () => {
      seen.closed += 1;
    });
    newWebSocketRpcSession(server as unknown as WebSocket, new SlowAnswers());
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}

defineItxHost({
  firstPartyFacets: {},
  egress: (request) => upstreamOf().fetch(request),
  roots: {
    connectToCapnweb: {
      description: "the connection of ../capnweb.ts, as the mind Worker's library gives it",
      build: ({ itx, connections }) =>
        connections &&
        ((url: string) =>
          connections.memoized(["capnweb", url], true, () => connectToCapnweb(itx, url))),
    },
  },
});

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname === "/seen") return upstreamOf().fetch("https://upstream.example/seen");
    if (url.pathname !== "/answer" && url.pathname !== "/stream")
      return new Response("Not found\n", { status: 404 });
    // as a member's call: the answer is the upstream's Response, handed on by the root context's
    // object over Workers RPC
    const answer = await contextAt("/").invoke(
      [
        "itx",
        ["connectToCapnweb", "wss://upstream.example/api"],
        [
          url.pathname.slice(1),
          {
            lines: Number(url.searchParams.get("lines")),
            everyMs: Number(url.searchParams.get("everyMs")),
          },
        ],
      ],
      [],
      { principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" } },
    );
    if (answer instanceof Response) return answer;
    if (answer instanceof ReadableStream) return new Response(answer);
    return new Response(`no body: ${JSON.stringify(answer)}\n`, { status: 500 });
  },
} satisfies ExportedHandler;
