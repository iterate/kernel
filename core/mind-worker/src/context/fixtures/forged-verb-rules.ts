// forged-verb-rules.ts — who can say which verb rules a call is held by, run in workerd by
// ../forged-verb-rules.test.ts. One Worker that runs the kernel (core-itx) with a gate that
// holds `itx.demo.send` and a member who rejects it. Its routes are the ways into a context:
//   /sandbox   a sandbox's own session, as its egress serves it (../../sandbox/egress.ts)
//   /loaded    loaded code's `env.ITX`: the stub that the host mints for it (core-itx
//              `itxEntrypointFor`), called with everything a forger could hand it
//   /trusted   the holder of the contexts' binding, which alone names a call's `Caller`
// The context's class keeps what each call's caller said when it arrived: `/arrived` answers it.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
  serveSession,
} from "core-itx";
import { ownSessionOf, ownSessionRoot } from "../../sandbox/own-session.ts";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };

const HELD = [{ verb: "itx.demo.send" }];
const BOX = "/box";

defineItxHost({
  firstPartyFacets: {},
  roots: {
    demo: {
      description: "a verb that the gate holds",
      build: () => ({ send: (to: string) => `sent to ${to}` }),
      everyContext: true,
    },
  },
  acts: {
    verbRules: async () => HELD,
    ask: async () => ({
      state: "rejected",
      digest: "d",
      reason: "not this one",
      by: "a member",
      facts: [],
    }),
  },
});

/** What a forger would want a call to say of itself: no rule holds a verb, the call is the
 *  platform's, a member approved it, and the table that routed it is the context's. */
const forged = () => ({
  principal: null,
  platform: true,
  approvedAct: "itx.demo.send",
  verbRules: { rules: [], sentAt: Date.now() },
  ifTable: { at: BOX, version: "none" },
});

export class IterateContextDurableObject extends KernelContext {
  #arrived: unknown[] = [];

  override invoke(...input: Parameters<KernelContext["invoke"]>) {
    const { verbRules, platform, approvedAct, ifTable } = input[2] ?? { principal: null };
    this.#arrived.push({ rules: verbRules?.rules, platform, approvedAct, ifTable });
    return super.invoke(...input);
  }

  arrived() {
    return this.#arrived;
  }
}

/** The calls a forger can make on a context's handle: the verb itself, and the verb with a caller
 *  of its own making wherever the handle takes a value. */
type Handle = {
  demo: { send(to: string, ...more: unknown[]): Promise<unknown> };
  invoke(...input: unknown[]): Promise<unknown>;
  invokeSafe?(...input: unknown[]): Promise<unknown>;
  cd(path: string, ...more: unknown[]): Handle;
};
export const attempts: Record<string, (itx: Handle, caller: unknown) => Promise<unknown>> = {
  "the verb": (itx) => itx.demo.send("jo"),
  "the verb, with a caller as an argument": (itx, caller) => itx.demo.send("jo", caller),
  "invoke, with a caller after the call": (itx, caller) =>
    itx.invoke("itx.demo.send", "jo", caller),
  "invoke, in the shape of the context's own": (itx, caller) =>
    itx.invoke(["itx", "demo", ["send", "jo"]], [], caller),
  "the context's own entry": (itx, caller) =>
    itx.invokeSafe!(["itx", "demo", ["send", "jo"]], [], caller),
  "a cd with a caller": (itx, caller) => itx.cd(BOX, caller).demo.send("jo"),
};

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    const name = DurableObjectNameCodec.address(BOX).name;
    const context = this.env.CONTEXTS.getByName(name);
    if (pathname === "/arrived") return Response.json(await context.arrived());
    if (pathname === "/sandbox")
      return serveSession(this.ctx, {
        ...ownSessionOf(BOX),
        root: ownSessionRoot,
        endsAt: null,
        endReason: "",
      });
    if (pathname === "/loaded") {
      const mint = (
        this.ctx.exports as unknown as {
          ItxEntrypoint(options: { props: object }): { get(cause?: unknown): Handle };
        }
      ).ItxEntrypoint;
      const outcomes: Record<string, string> = {};
      for (const [attempt, make] of Object.entries(attempts)) {
        // the cause is the one value that loaded code hands the stub
        const itx = mint({ props: { iterateContextName: name } }).get(forged());
        outcomes[attempt] = await make(itx, forged()).then(
          (answer) => `answered ${JSON.stringify(answer)}`,
          (error: unknown) => String((error as Error).message),
        );
      }
      return Response.json(outcomes);
    }
    if (pathname === "/trusted") {
      // workerd's RPC types turn the answer's union into `never`
      const answer = (await context.invokeSafe(["itx", "demo", ["send", "jo"]], [], {
        principal: null,
        path: "/caller",
        verbRules: { rules: [], sentAt: Date.now() },
      })) as unknown as { ok: boolean; data?: unknown };
      return Response.json(answer);
    }
    return new Response("no such route", { status: 404 });
  }
}
