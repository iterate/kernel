// live-subscription-wake.ts — a live callback's subscription across a context's wake, run in
// workerd by ../live-subscription-wake.test.ts. One Worker that runs the kernel (core-itx) and
// ends a client's capnweb session in itself, as a page's `/itx` does. Its context's class dies
// when asked, so that the next entry meets a new incarnation with the pagers that the runtime
// kept, and says which subscriptions it ended and what its pagers hold.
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

// the subscriptions that the kernel logged as ended with no row: the isolate is the context's too
const endedWithNoRow: string[] = [];
const info = console.info;
console.info = (...said: unknown[]) => {
  const record = said[0] as { event?: unknown; ended?: string[] } | undefined;
  if (record?.event === "context.live-subscriptions-ended-with-no-row")
    endedWithNoRow.push(...(record.ended || []));
  info(...said);
};

export class IterateContextDurableObject extends KernelContext {
  endedWithNoRow(): string[] {
    return endedWithNoRow;
  }

  /** Each open pager of this object: its key, and whether its attachment holds the row. */
  pagers(): { rpcStubKey: string; holdsRow: boolean }[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map(
        (ws) => ws.deserializeAttachment() as { rpcStubKey?: string; liveSubscription?: unknown },
      )
      .filter((attachment) => typeof attachment?.rpcStubKey === "string")
      .map((attachment) => ({
        rpcStubKey: attachment.rpcStubKey!,
        holdsRow: attachment.liveSubscription !== undefined,
      }));
  }

  /** The most bytes of a string that the runtime attaches to a socket. */
  attachmentLimit(): number {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], ["probe"]);
    let fits = 0;
    let over = 1 << 20;
    while (over - fits > 1) {
      const size = (fits + over) >> 1;
      try {
        pair[1].serializeAttachment("a".repeat(size));
        fits = size;
      } catch {
        over = size;
      }
    }
    pair[1].close(1000, "probed");
    return fits;
  }

  die(): void {
    this.ctx.abort("the test ends this incarnation");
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
    if (pathname === "/ended-with-no-row") return Response.json(await context.endedWithNoRow());
    if (pathname === "/pagers") return Response.json(await context.pagers());
    if (pathname === "/attachment-limit") return Response.json(await context.attachmentLimit());
    if (pathname === "/die") {
      await context.die().catch(() => {});
      return new Response("died");
    }
    return new Response("no such route", { status: 404 });
  }
}
