// page-session.ts — where a session's calls are resolved, run in workerd by
// ../page-session.test.ts. One Worker that runs the kernel (core-itx) with a root of the host's
// (`probe`), and ends a member's session in the two ways `serveSession` ends one:
//   /page      as a page's `/itx` does (core/itx/src/serve-host.ts `itxSession`): `stateless`
//   /context   every call is an `invoke` on the session's context
//   /api       as the API's does: the session ends in another invocation, which holds the mind's
//              part of it over Workers RPC (`sessionContext`, through the boundary's `SessionMind`)
// The context's class keeps each call it was asked to resolve, and `/asked` answers them.
import { WorkerEntrypoint } from "cloudflare:workers";
import { newWebSocketRpcSession } from "capnweb";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
  serveSession,
  sessionContext,
} from "core-itx";
import { SessionMind, type MindApiStub } from "../../../../boundary-worker/src/session-mind.ts";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>; MIND: Service<Mind> };

defineItxHost({
  firstPartyFacets: {},
  roots: {
    probe: {
      description: "says who asked, and at which context",
      build: ({ path, caller }) => ({
        who: () => ({ path, actor: caller().principal?.actor, via: caller().via }),
      }),
    },
    // a root of every context, as the mind's `url` is
    everywhere: {
      description: "says at which context it was asked",
      build: ({ path }) => ({ at: () => path }),
      everyContext: true,
    },
  },
});

const member = {
  principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" },
  via: { appPage: "mind.example" },
};

export class IterateContextDurableObject extends KernelContext {
  #asked: string[] = [];

  override invoke(...input: Parameters<KernelContext["invoke"]>) {
    this.#asked.push(JSON.stringify(input[0]));
    return super.invoke(...input);
  }

  asked() {
    return this.#asked;
  }
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/asked")
      return Response.json(
        await this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/").name).asked(),
      );
    if (pathname === "/api") {
      const stub = (await this.env.MIND.api()) as unknown as MindApiStub;
      const pair = new WebSocketPair();
      pair[1].accept();
      newWebSocketRpcSession(
        pair[1] as unknown as WebSocket,
        new SessionMind(stub, (dial) => this.env.MIND.fetch(dial), false),
      );
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return serveSession(this.ctx, {
      caller: member,
      endsAt: null,
      endReason: "",
      ...(pathname === "/page" && { stateless: true as const }),
    });
  }

  api() {
    return sessionContext(this.ctx, { principal: member.principal });
  }
}
