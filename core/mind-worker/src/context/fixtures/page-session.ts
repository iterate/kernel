// page-session.ts — where a session's calls are resolved, run in workerd by
// ../page-session.test.ts. One Worker that runs the kernel (core-itx) with a root of the host's
// (`probe`), and ends a member's session in the two ways `serveSession` ends one:
//   /page      as a page's `/itx` does (core/itx/src/serve-host.ts `itxSession`): `stateless`
//   /context   every call is an `invoke` on the session's context
// The context's class keeps each call it was asked to resolve, and `/asked` answers them.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
  serveSession,
} from "core-itx";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };

defineItxHost({
  firstPartyFacets: {},
  roots: {
    probe: {
      description: "says who asked, and at which context",
      build: ({ path, caller }) => ({
        who: () => ({ path, actor: caller().principal?.actor, via: caller().via }),
      }),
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
    return serveSession(this.ctx, {
      caller: member,
      endsAt: null,
      endReason: "",
      ...(pathname === "/page" && { stateless: true as const }),
    });
  }
}
