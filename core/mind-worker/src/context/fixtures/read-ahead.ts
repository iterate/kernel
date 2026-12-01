// read-ahead.ts — what a context reads before the call that waits for it, run in workerd by
// ../read-ahead.test.ts. One Worker that runs the kernel (core-itx) with a gate whose verb rules
// take `GATE_MS` to read, and a loader that loads nothing: a call of a named worker resolves its
// name, which is all that this fixture asks of it. Each context's class counts the reads of its
// table, and the Worker's routes drive a context as a caller does: its table's read, then a call.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
} from "core-itx";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };

const GATE_MS = 300;
let gateReads = 0;

defineItxHost({
  firstPartyFacets: {},
  roots: {
    probe: {
      description: "answers where it was asked",
      build: ({ path }) => ({ at: () => path }),
      everyContext: true,
    },
  },
  loader: {
    prepareConfinedWorker: async () => {
      throw new Error("this fixture loads no code");
    },
  } as never,
  acts: {
    verbRules: async () => {
      gateReads += 1;
      await new Promise((resolve) => setTimeout(resolve, GATE_MS));
      return [];
    },
    ask: async () => {
      throw new Error("no verb is held here");
    },
  },
});

export class IterateContextDurableObject extends KernelContext {
  #tableReads = 0;

  override rulesSnapshot(...input: Parameters<KernelContext["rulesSnapshot"]>) {
    this.#tableReads += 1;
    return super.rulesSnapshot(...input);
  }

  // the gate's reads are counted in this isolate, where every context of the fixture runs
  counts() {
    return { gateReads, tableReads: this.#tableReads };
  }
}

const rule = "events.iterate.com/itx/rewrite-rule-configured";
const worker = { source: ["itx", ["cd", "/"], "code"], mainModule: "main.js" };

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const at = (path: string) =>
      this.env.CONTEXTS.getByName(DurableObjectNameCodec.address(path).name);
    const context = at(searchParams.get("at") ?? "/quiet");
    if (pathname === "/counts") return Response.json(await context.counts());
    // as a caller reads a context's table before it calls the context
    if (pathname === "/table") {
      await context.rulesSnapshot();
      return new Response("read");
    }
    if (pathname === "/call") {
      const answer = await context.invokeSafe(["itx", "probe", ["at"]], [], { principal: null });
      return Response.json(answer);
    }
    // the root names a worker, and the context calls it by that name: the name resolves through
    // the root's table, and the load fails
    if (pathname === "/name-a-worker") {
      await at("/").append({
        type: rule,
        payload: {
          match: "itx.code",
          target: ["itx", "builtins", "workers", ["get", { source: "s", cacheKey: "k" }]],
        },
      });
      try {
        await context.invokeSafe(["itx", "workers", ["get", worker], ["run"]], [], {
          principal: null,
        });
        return Response.json({ loaded: "loaded" });
      } catch (error) {
        return Response.json({ loaded: String((error as Error).message) });
      }
    }
    return new Response("no such route", { status: 404 });
  }
}
