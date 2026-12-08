import { env } from "cloudflare:workers";
import { RpcStub } from "capnweb";
import { defineItxHost, IterateContextDurableObject as BaseDO, sessionContext } from "core-itx";

export { ItxEntrypoint } from "core-itx";

// Simulate a realistic 20ms cross-colo hop before the pager WebSocket reaches the DO,
// matching production where #settleEntryIn(0) fires between #appendBeforeLend and the pager attach.
export class IterateContextDurableObject extends BaseDO {
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.has("x-itx-rpc-stub-pager")) {
      await new Promise((r) => setTimeout(r, 20));
    }
    return super.fetch(request);
  }
}

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
};
const _bindings = () => env as unknown as Env;

defineItxHost({ firstPartyFacets: {} });

export default {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/seed") {
      using root = sessionContext(ctx, { principal: { actor: "owner" } });
      await root.cd("/box-loaded").append({ type: "events.iterate.com/test/seed", payload: {} });
      await root.cd("/box-session").append({ type: "events.iterate.com/test/seed", payload: {} });
      return Response.json({ ok: true });
    }
    if (url.pathname === "/check") {
      // 1. Loaded-code caller (app: true) subscribing as VERY FIRST call to hibernated /box-loaded
      const loadedGot: unknown[] = [];
      {
        using loaded = sessionContext(ctx, { principal: null, app: true });
        using sub = await loaded.cd("/box-loaded").subscribe({
          consumes: ["events.iterate.com/test/ping"],
          target: new RpcStub((evs: unknown[]) => {
            loadedGot.push(...evs);
          }) as never,
        });
        await loaded.cd("/box-loaded").append({
          type: "events.iterate.com/test/ping",
          ephemeral: true,
          payload: { n: 1 },
        });
        await new Promise((r) => setTimeout(r, 250));
        void sub;
      }

      // 2. Session caller (app: false) subscribing as VERY FIRST call to hibernated /box-session
      const sessionGot: unknown[] = [];
      {
        using session = sessionContext(ctx, { principal: { actor: "owner" } });
        using sub = await session.cd("/box-session").subscribe({
          consumes: ["events.iterate.com/test/ping"],
          target: new RpcStub((evs: unknown[]) => {
            sessionGot.push(...evs);
          }) as never,
        });
        await session.cd("/box-session").append({
          type: "events.iterate.com/test/ping",
          ephemeral: true,
          payload: { n: 2 },
        });
        await new Promise((r) => setTimeout(r, 250));
        void sub;
      }

      // 3. Session caller subscribing to an unborn context, then receiving an ephemeral event
      const unbornGot: unknown[] = [];
      {
        using session = sessionContext(ctx, { principal: { actor: "owner" } });
        using sub = await session.cd("/box-unborn").subscribe({
          consumes: ["events.iterate.com/test/ping"],
          target: new RpcStub((evs: unknown[]) => {
            unbornGot.push(...evs);
          }) as never,
        });
        await session.cd("/box-unborn").append({
          type: "events.iterate.com/test/ping",
          ephemeral: true,
          payload: { n: 3 },
        });
        await new Promise((r) => setTimeout(r, 250));
        void sub;
      }

      return Response.json({
        loadedGot: loadedGot.length,
        sessionGot: sessionGot.length,
        unbornGot: unbornGot.length,
      });
    }
    return new Response("not found", { status: 404 });
  },
};
