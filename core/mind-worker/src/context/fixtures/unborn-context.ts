// unborn-context.ts — a wait, a read and a follow of a context that was never born, run in workerd
// by ../unborn-context.test.ts. One Worker that runs the kernel (core-itx) and ends a client's
// capnweb session in itself, as a page's `/itx` does. Its context's class reads the log's rows
// from the storage itself, since a read through the context is an entry.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
  serveSession,
} from "core-itx";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };

defineItxHost({ firstPartyFacets: {} });

const member = { principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" } };

export class IterateContextDurableObject extends KernelContext {
  rows(): { offset: number; type: string }[] {
    return this.ctx.storage.sql
      .exec<{ offset: number; body: string }>("SELECT offset, body FROM events ORDER BY offset")
      .toArray()
      .map(({ offset, body }) => ({ offset, type: (JSON.parse(body) as { type: string }).type }));
  }
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/page")
      return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
    const context = this.env.CONTEXTS.getByName(
      DurableObjectNameCodec.address(searchParams.get("context") || "/").name,
    );
    if (pathname === "/rows") return Response.json(await context.rows());
    if (pathname === "/read") return Response.json(await context.read(0, 10));
    if (pathname === "/append-as-code")
      // as loaded code's follow writes its live callback's row (iterate-context.ts `#appendBeforeLend`)
      return Response.json(
        await context.invokeSafe(
          ["itx", ["append", JSON.parse(searchParams.get("event")!)]],
          [],
          { principal: null, app: true },
        ),
      );
    return new Response("no such route", { status: 404 });
  }
}
