// owed-wake.ts — a context's first call after a wake, run in workerd by ../owed-wake.test.ts. One
// Worker that runs the kernel (core-itx). Its context's class reads the log's rows from the
// storage itself, since a read through the context is an entry that records the wake, and dies
// when asked, so that the next call meets a new incarnation.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
} from "core-itx";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };
type Row = { type: string; call?: string };

defineItxHost({
  firstPartyFacets: {},
  roots: {
    probe: {
      description: "answers where it was asked, at once or after a time",
      build: ({ path }) => ({
        at: () => path,
        slow: async (ms: number) => {
          await new Promise((resolve) => setTimeout(resolve, ms));
          return path;
        },
      }),
      everyContext: true,
    },
  },
});

export class IterateContextDurableObject extends KernelContext {
  /** The log as the storage has it: no entry of the context, so nothing is recorded by the look. */
  rows(): Row[] {
    return this.ctx.storage.sql
      .exec<{ body: string }>("SELECT body FROM events ORDER BY offset")
      .toArray()
      .map(({ body }) => {
        const { type, payload } = JSON.parse(body) as { type: string; payload?: { call?: string } };
        return payload?.call ? { type, call: payload.call } : { type };
      });
  }

  /** The call's answer, and the log as it is in the turn that the answer is handed back. */
  async callAndLook(call: unknown[], args: unknown[] = []) {
    const answer = await this.invokeSafe(call as never, args, { principal: null });
    return { answer, rows: this.rows() };
  }

  die(): void {
    this.ctx.abort("the test ends this incarnation");
  }
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const context = this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/quiet").name);
    if (pathname === "/rows") return Response.json(await context.rows());
    if (pathname === "/die") {
      await context.die().catch(() => {});
      return new Response("died");
    }
    if (pathname === "/call")
      return Response.json(await context.callAndLook(["itx", "probe", ["at"]]));
    if (pathname === "/slow")
      return Response.json(
        await context.callAndLook(["itx", "probe", ["slow", Number(searchParams.get("ms"))]]),
      );
    if (pathname === "/append")
      return Response.json(
        await context.callAndLook(["itx", ["append", { type: "demo/noted", payload: {} }]]),
      );
    return new Response("no such route", { status: 404 });
  }
}
