// stale-table.ts — a call that says which table routed it, run in workerd by
// ../stale-table.test.ts. One Worker that runs the kernel (core-itx): its routes read the
// context's table, change it, and call the context as a resolver does whose snapshot has ended.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
} from "core-itx";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };

defineItxHost({ firstPartyFacets: {} });

export class IterateContextDurableObject extends KernelContext {
  /** The types on the log, as the storage has them: the look is no entry of the context. */
  types(): string[] {
    return this.ctx.storage.sql
      .exec<{ body: string }>("SELECT body FROM events ORDER BY offset")
      .toArray()
      .map(({ body }) => (JSON.parse(body) as { type: string }).type);
  }
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const context = this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/quiet").name);
    if (pathname === "/table") return Response.json(await context.rulesSnapshot());
    if (pathname === "/types") return Response.json(await context.types());
    if (pathname === "/rule") {
      await context.append({
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match: "itx.near", target: ["itx", "rewriteRules"] },
      });
      return new Response("configured");
    }
    // the context's table is narrowed: it masks the name that `/call` calls
    if (pathname === "/mask") {
      await context.append({
        type: "events.iterate.com/itx/rewrite-rule-configured",
        payload: { match: "itx.append", target: null },
      });
      return new Response("configured");
    }
    // a call that appends, routed by the version of the table of `at`
    if (pathname === "/call") {
      // workerd's RPC types turn the answer's union into `never`
      const answer = (await context.invokeSafe(
        ["itx", ["append", { type: "demo/noted", payload: {} }]],
        [],
        {
          principal: null,
          ifTable: {
            at: searchParams.get("at") ?? "/quiet",
            version: searchParams.get("version") ?? "",
          },
        },
      )) as unknown as { ok: boolean; staleTable?: unknown; error?: { code: string } };
      const { ok, staleTable, error } = answer;
      if (error) return Response.json({ ok, refused: error.code });
      return Response.json(staleTable ? { ok, staleTable } : { ok });
    }
    return new Response("no such route", { status: 404 });
  }
}
