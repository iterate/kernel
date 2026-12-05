// lend-from-socket.ts — a lend that a mind's own code makes from a socket it accepted, run in
// workerd by ../lend-from-socket.test.ts. One Worker that runs the kernel (core-itx) with a loader,
// and serves its host as the mind Worker does (`serveHostRequest`): the root's ingress is the
// test's loaded code, whose `fetch` accepts the caller's WebSocket and, at the caller's word on it,
// lends the caller's capnweb stub at `/`, as the meld endpoint of a mind's config does.
import { env, WorkerEntrypoint } from "cloudflare:workers";
import {
  contextAt,
  defineItxHost,
  DurableObjectNameCodec,
  IterateContextDurableObject as KernelContext,
  serveHostRequest,
  sha256Hex,
} from "core-itx";

export { ItxEntrypoint } from "core-itx";

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  LOADER: WorkerLoader;
  COMPATIBILITY_DATE: string;
};

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "the secret of a fixture",
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey }) => {
      const code = (source as Record<string, string>)["loaded.js"]!;
      const loaderId = JSON.stringify([await sha256Hex(code), cacheKey ?? ""]);
      // the cast: the bindings of this fixture's Worker, which the test's Miniflare config gives
      const { LOADER, COMPATIBILITY_DATE } = env as unknown as Env;
      return {
        loaderId,
        load: () =>
          LOADER.get(loaderId, () => ({
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            mainModule: "loaded.js",
            modules: { "loaded.js": code },
            env: {},
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
});

export class IterateContextDurableObject extends KernelContext {
  /** The key of each open pager of this object. */
  pagers(): string[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => ws.readyState === WebSocket.OPEN)
      .map((ws) => (ws.deserializeAttachment() as { rpcStubKey?: string } | null)?.rpcStubKey)
      .filter((key): key is string => typeof key === "string");
  }
}

export default class Mind extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/pagers")
      return Response.json(
        await this.env.CONTEXTS.getByName(DurableObjectNameCodec.address("/").name).pagers(),
      );
    if (pathname === "/hostname")
      return Response.json(
        await contextAt("/").invoke(
          ["itx", "builtins", "rpcStubs", ["get", "meld:peer.example.com"], ["hostname"]],
          [],
          { principal: null, platform: true },
        ),
      );
    if (pathname === "/ingress") {
      const source = { "loaded.js": await request.text() };
      await contextAt("/").invoke(
        [
          "itx",
          "builtins",
          [
            "append",
            {
              type: "events.iterate.com/itx/ingress-configured",
              payload: { target: ["itx", "workers", ["get", { source, cacheKey: "code" }]] },
            },
          ],
        ],
        [],
        { principal: null, platform: true },
      );
      return new Response("set");
    }
    return serveHostRequest({ ctx: this.ctx, request, caller: { principal: null } });
  }
}
