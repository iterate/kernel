import { env } from "cloudflare:workers";
import { defineItxHost, sessionContext } from "core-itx";
import type { IterateContextDurableObject } from "core-itx";
import { z } from "zod";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  CONTEXTS: DurableObjectNamespace<IterateContextDurableObject>;
  LOADER: WorkerLoader;
  SDK: string;
  COMPATIBILITY_DATE: string;
};
const bindings = () => env as unknown as Env;

const FACET_CODE = `
import { RpcTarget } from "cloudflare:workers";
export class PushFacet extends RpcTarget {
  #caps;
  constructor(caps) {
    super();
    this.#caps = caps;
    caps.setWebSocketAutoResponse(new WebSocketRequestResponsePair("itx-pager-keepalive", "itx-pager-keepalive-ack"));
  }
  fetch(request) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("upgrade required", { status: 426 });
    }
    const pair = new WebSocketPair();
    this.#caps.acceptWebSocket(pair[1], ["watch"]);
    pair[1].serializeAttachment({ prefix: "" });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(ws, raw) {
    const msg = JSON.parse(String(raw));
    if (msg.prefix) {
      ws.serializeAttachment({ prefix: msg.prefix });
      ws.send(JSON.stringify({ subscribed: msg.prefix }));
    }
  }
  webSocketClose(ws) {
    try { ws.close(1000, "closed"); } catch {}
  }
  processEventBatch(events) {
    for (const ev of events) {
      const path = ev.payload?.path;
      if (typeof path !== "string") continue;
      for (const ws of this.#caps.getWebSockets("watch")) {
        const { prefix } = ws.deserializeAttachment() || {};
        if (prefix && path.startsWith(prefix)) {
          ws.send(JSON.stringify({ type: ev.type, path, awake: ev.payload?.awake }));
        }
      }
    }
  }
  catchUpFromLog() {}
  sockets() { return this.#caps.getWebSockets("watch").length; }
}
`;

defineItxHost({
  firstPartyFacets: {},
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey, mainModule, invoke }) => {
      const files = z
        .record(z.string(), z.string())
        .parse(Array.isArray(source) ? await invoke(source as never) : source);
      const entry = mainModule ?? Object.keys(files)[0]!;
      const loaderId = JSON.stringify([entry, cacheKey ?? "v1"]);
      return {
        loaderId,
        load: () =>
          bindings().LOADER.get(loaderId, () => ({
            compatibilityDate: bindings().COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_compat"],
            mainModule: "__host__.js",
            modules: {
              ...files,
              "__sdk__.js": bindings().SDK,
              "__host__.js": `import * as code from "./${entry}"; import { hosts } from "./__sdk__.js"; export const { Stateless, Stateful } = hosts(code);`,
            },
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
});

export default {
  async fetch(request: Request, _env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/run") return new Response("not found", { status: 404 });
    using root = sessionContext(ctx, { principal: { actor: "owner" } });
    const spec = {
      source: { "facet.js": FACET_CODE },
      mainModule: "facet.js",
      className: "PushFacet",
      cacheKey: "push-facet-v1",
    };
    await root.cd("/awake").processors.enable("push", {
      ...spec,
      consumes: [
        "events.iterate.com/itx/context-summary-updated",
        "events.iterate.com/itx/context-awake-changed",
      ],
    });
    await root.append({
      type: "events.iterate.com/itx/rewrite-rule-configured",
      payload: {
        match: "itx.watcher",
        target: ["itx", ["cd", "/awake"], "facets", ["get", "push", spec]],
      },
    });

    const alphaMsgs: unknown[] = [];
    const betaMsgs: unknown[] = [];
    const s1 = await root.openSocket(["itx", "watcher"], (data) => {
      alphaMsgs.push(JSON.parse(data));
    });
    const s2 = await root.openSocket(["itx", "watcher"], (data) => {
      betaMsgs.push(JSON.parse(data));
    });
    s1.send(JSON.stringify({ prefix: "/alpha" }));
    s2.send(JSON.stringify({ prefix: "/beta" }));

    // Trigger writes + described on /alpha/one and /beta/two so both awake and summary events push
    await root.cd("/alpha/one").append({
      type: "events.iterate.com/itx/described",
      payload: { description: "alpha" },
    });
    await root.cd("/beta/two").append({
      type: "events.iterate.com/itx/described",
      payload: { description: "beta" },
    });

    const hasBoth = (msgs: unknown[], path: string) =>
      msgs.some(
        (m) =>
          (m as { path?: string; type?: string }).path === path &&
          (m as { type?: string }).type === "events.iterate.com/itx/context-awake-changed",
      ) &&
      msgs.some(
        (m) =>
          (m as { path?: string; type?: string }).path === path &&
          (m as { type?: string }).type === "events.iterate.com/itx/context-summary-updated",
      );

    const deadline = Date.now() + 8_000;
    while (
      Date.now() < deadline &&
      (!hasBoth(alphaMsgs, "/alpha/one") || !hasBoth(betaMsgs, "/beta/two"))
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }

    const socketsBeforeClose = await root.invoke(["itx", "watcher", ["sockets"]]);
    s1[Symbol.dispose]();
    s2[Symbol.dispose]();
    await Promise.all([s1.ended(), s2.ended()]);
    await new Promise((r) => setTimeout(r, 50));
    const socketsAfterClose = await root.invoke(["itx", "watcher", ["sockets"]]);

    return Response.json({ alphaMsgs, betaMsgs, socketsBeforeClose, socketsAfterClose });
  },
};
