// cache.ts — the cache root, as loaded code reaches it through its loopback, run in workerd (with
// its own Cache API) by ../cache.test.ts. Its context's class reads the log's rows from the storage
// itself, since a read through the context is an entry that records the wake.
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
} from "core-itx";
import { CACHE_ROOT_DESCRIPTION, cacheRoot } from "../cache.ts";

export { ItxEntrypoint } from "core-itx";

type Env = { CONTEXTS: DurableObjectNamespace<IterateContextDurableObject> };
type Loopback = { get(): { invoke(call: unknown[]): Promise<unknown> } };

defineItxHost({
  firstPartyFacets: {},
  roots: {
    cache: {
      description: CACHE_ROOT_DESCRIPTION,
      build: (scope) => cacheRoot(scope, "a".repeat(64)),
      everyContext: true,
    },
  },
});

export class IterateContextDurableObject extends KernelContext {
  rows(): string[] {
    return this.ctx.storage.sql
      .exec<{ body: string }>("SELECT body FROM events ORDER BY offset")
      .toArray()
      .map(({ body }) => (JSON.parse(body) as { type: string }).type);
  }
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const at = searchParams.get("at") || "/";
    if (pathname === "/rows")
      return Response.json(
        await this.env.CONTEXTS.getByName(
          DurableObjectNameCodec.address(at).name,
        ).rows(),
      );
    const exports = this.ctx.exports as unknown as {
      ItxEntrypoint(options: {
        props: { iterateContextName: string };
      }): Loopback;
    };
    const itx = exports
      .ItxEntrypoint({
        props: { iterateContextName: DurableObjectNameCodec.address(at).name },
      })
      .get();
    try {
      return Response.json({
        answer: await itx.invoke(["itx", "cache", await request.json()]),
      });
    } catch (error) {
      return Response.json({ error: (error as Error).message });
    }
  }
}
