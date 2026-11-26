// catalog-watch.ts — a watch of the mind's catalog (`itx.contexts.watch`) from a client's callback
// to the object that owns the rows and back, run in workerd by ../catalog-watch.test.ts. Two
// Workers of one bundle, as a stack has them: "mind" runs the kernel (core-itx), and "boundary"
// ends a client's capnweb session and holds the mind's part of it through core/boundary-worker's
// own `SessionMind`. A client reaches the mind in the two ways a session ends:
//   /page   the session ends in the mind's own Worker, as a page's `/itx` does (`serveSession`)
//   /       the session ends in the boundary, as the API's does (`sessionContext` over Workers RPC)
import { WorkerEntrypoint } from "cloudflare:workers";
import { newWebSocketRpcSession } from "capnweb";
import { defineItxHost, serveSession, sessionContext } from "core-itx";
import { SessionMind, type MindApiStub } from "../../../../boundary-worker/src/session-mind.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = { MIND: Service<Mind> };

defineItxHost({ firstPartyFacets: {} });

const member = { principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" } };

export class Mind extends WorkerEntrypoint<Env> {
  override fetch() {
    return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
  }

  api() {
    return sessionContext((promise) => this.ctx.waitUntil(promise), member);
  }
}

export default {
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === "/page") return env.MIND.fetch(request);
    // the boundary: the client's session, whose `mind` is the mind's own part of it
    // (core/boundary-worker/src/control-plane-api.ts `#watchedMind`)
    const stub = (await env.MIND.api()) as unknown as MindApiStub;
    const pair = new WebSocketPair();
    pair[1].accept();
    newWebSocketRpcSession(
      pair[1] as unknown as WebSocket,
      new SessionMind(stub, (dial) => env.MIND.fetch(dial), false),
    );
    return new Response(null, { status: 101, webSocket: pair[0] });
  },
} satisfies ExportedHandler<Env>;
