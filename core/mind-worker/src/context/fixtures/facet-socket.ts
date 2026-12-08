import { env } from "cloudflare:workers";
import { defineItxHost, serveHostRequest, sessionContext } from "core-itx";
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
  static acceptsEdgeSockets = true;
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
    const meta = request.headers.get("x-iterate-facet-socket-meta");
    this.#caps.acceptWebSocket(pair[1], ["watch"]);
    pair[1].serializeAttachment({ prefix: "", meta });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  webSocketMessage(ws, raw) {
    if (typeof raw !== "string") {
      ws.send(raw);
      return;
    }
    const msg = JSON.parse(String(raw));
    if (msg.echoMeta) {
      ws.send(JSON.stringify({ meta: ws.deserializeAttachment()?.meta ?? null }));
      return;
    }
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
export class ClosedFacet extends RpcTarget {
  fetch() { return new Response("should not be reached from edge", { status: 200 }); }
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
              "__host__.js": `import * as code from "./${entry}"; import { hosts } from "./__sdk__.js"; export const { Stateless, Stateful } = hosts(code); export default Stateless;`,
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
    await root.cd("/awake").processors.enable("closed", {
      ...spec,
      className: "ClosedFacet",
      consumes: [],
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

    // Also prove edge WebSocket handoff security: opted-in facet succeeds (101), non-opted-in facet refused (403)
    const APP_CODE = `
      export default () => ({
        fetch(request) {
          const url = new URL(request.url);
          const facet = url.searchParams.get("facet") || "push";
          const token = request.headers.get("x-iterate-serve-token");
          return new Response("upgrade", {
            status: 426,
            headers: {
              upgrade: "websocket",
              "x-iterate-serve": "facet-socket",
              "x-iterate-serve-token": token || "",
              "x-iterate-serve-context": "/awake",
              "x-iterate-serve-facet": facet,
              "x-iterate-serve-meta": JSON.stringify({ leg: "phone:abc" }),
            },
          });
        },
      });
    `;
    await root.append({
      type: "events.iterate.com/itx/rewrite-rule-configured",
      payload: {
        match: "itx.edgeApp",
        target: ["itx", "workers", ["get", { source: { "app.js": APP_CODE }, mainModule: "app.js", cacheKey: "edge-app-v1" }]],
      },
    });
    await root.append({
      type: "events.iterate.com/itx/ingress-configured",
      payload: { target: ["itx", "edgeApp"] },
    });
    const edgeReq = new Request("https://media.example/ws/tok", {
      headers: {
        Upgrade: "websocket",
        "x-iterate-facet-socket-meta": JSON.stringify({ leg: "spoofed" }),
      },
    });
    const edgeRes = await serveHostRequest({
      ctx,
      request: edgeReq,
      caller: { principal: null },
    });
    let edgeMeta: string | null = null;
    let edgeBinaryLen = 0;
    if (edgeRes.status === 101 && edgeRes.webSocket) {
      const ews = edgeRes.webSocket;
      ews.accept();
      const got = new Promise<void>((resolve) => {
        ews.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") {
            edgeMeta = (JSON.parse(ev.data) as { meta?: string | null }).meta ?? null;
          } else {
            edgeBinaryLen =
              ev.data instanceof ArrayBuffer
                ? ev.data.byteLength
                : ev.data instanceof Blob
                  ? ev.data.size
                  : ArrayBuffer.isView(ev.data)
                    ? ev.data.byteLength
                    : 0;
            resolve();
          }
        });
      });
      ews.send(JSON.stringify({ echoMeta: true }));
      ews.send(new Uint8Array([1, 2, 3, 4]).buffer);
      await got;
      ews.close(1000, "done");
    }

    const deniedRes = await serveHostRequest({
      ctx,
      request: new Request("https://media.example/ws/tok?facet=closed", {
        headers: { Upgrade: "websocket" },
      }),
      caller: { principal: null },
    });

    return Response.json({
      alphaMsgs,
      betaMsgs,
      socketsBeforeClose,
      socketsAfterClose,
      edgeStatus: edgeRes.status,
      edgeDeniedStatus: deniedRes.status,
      edgeMeta,
      edgeBinaryLen,
    });
  },
};
