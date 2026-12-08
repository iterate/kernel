// Proves layered dynamic-Worker attenuation (`narrowMind(caller, itx)`) + capnweb WebSocket
// upgrade (`426` vs `101`) in real workerd (Miniflare).
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { unwrapThrownAnswer } from "iterate/lib";
import { expect, test } from "vitest";

const bundle = (entry: string, external: string[] = []) =>
  build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd"],
    target: "es2022",
    external,
    write: false,
  }).then((r) => r.outputFiles[0]!.text);

const AUTHOR_MODULE = `
import { RpcTarget } from "cloudflare:workers";

class PrefixTarget extends RpcTarget {
  #prefix; #itx;
  constructor(prefix, itx) { super(); this.#prefix = prefix; this.#itx = itx; }
  read(path) {
    if (!path.startsWith(this.#prefix)) throw new Error("FORBIDDEN prefix: " + path);
    return this.#itx.read(path);
  }
  write(path, value) {
    if (!path.startsWith(this.#prefix)) throw new Error("FORBIDDEN prefix: " + path);
    return this.#itx.write(path, value);
  }
  [Symbol.dispose]() { this.#itx?.[Symbol.dispose]?.(); }
}

class TicketTarget extends RpcTarget {
  #caller; #path; #inner;
  constructor(caller, path, inner) { super(); this.#caller = caller; this.#path = path; this.#inner = inner; }
  whoami() { return { via: this.#caller.via, browserId: this.#caller.browserId ?? null, kinds: this.#caller.proofs.map((p) => p.kind) }; }
  read(path) {
    if (path !== this.#path) throw new Error("FORBIDDEN ticket path: " + path);
    return this.#inner.read(path);
  }
  [Symbol.dispose]() { this.#inner?.[Symbol.dispose]?.(); }
}

const layer1 = { attenuate: (itx) => new PrefixTarget("/apps/shop", itx) };
const layer2 = {
  attenuate(scoped, caller) {
    if (caller.proofs.some((p) => p.kind === "user" && p.member)) return scoped;
    const ticket = caller.proofs.find((p) => p.kind === "ticket");
    if (ticket) return new TicketTarget(caller, ticket.path, scoped);
    scoped[Symbol.dispose]?.();
    return null;
  },
};

export default () => ({
  narrowMind: (caller, itx) => layer2.attenuate(layer1.attenuate(itx), caller),
});
`;

const HOST_WORKER = `
import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { newWebSocketRpcSession, RpcTarget as CapnwebRpcTarget, upgradeWebSocketResponse } from "capnweb";

export class ItxEntrypoint extends WorkerEntrypoint {
  whoami() { return { path: "/" }; }
}

function makeFakeMind() {
  const data = new Map([["/apps/shop/item", "apple"], ["/secrets/key", "secret"]]);
  let disposed = 0;
  const target = new (class FakeMind extends RpcTarget {
    read(path) { return data.get(path) ?? null; }
    write(path, value) { data.set(path, value); return value; }
    [Symbol.dispose]() { disposed += 1; }
  })();
  return { target, disposed: () => disposed };
}

class WsBridge extends CapnwebRpcTarget {
  #stub;
  constructor(stub) { super(); this.#stub = stub; }
  whoami() { return this.#stub.whoami(); }
  read(path) { return this.#stub.read(path); }
  [Symbol.dispose]() { this.#stub?.[Symbol.dispose]?.(); }
}

const throws = async (fn) => { try { await fn(); return false; } catch { return true; } };

export default {
  async fetch(request, env) {
    const ep = env.LOADER.get("narrow-mind", () => ({
      compatibilityDate: env.COMPATIBILITY_DATE,
      compatibilityFlags: ["nodejs_compat"],
      globalOutbound: null,
      mainModule: "host.js",
      modules: {
        "host.js": 'import { hosts } from "./sdk.js"; import * as m from "./author.js"; export default hosts(m).Stateless;',
        "sdk.js": env.SDK,
        "author.js": ${JSON.stringify(AUTHOR_MODULE)},
      },
      env: {},
    })).getEntrypoint(undefined, { props: { itx: env.ITX } });

    const ticketCaller = {
      proofs: [
        { kind: "browser", id: "b-1", audience: "https://shop.example.com" },
        { kind: "ticket", id: "tkt_1", path: "/apps/shop/item", audience: "https://shop.example.com" },
      ],
      via: "shop.example.com",
      browserId: "b-1",
    };

    if (new URL(request.url).pathname === "/ws") {
      if ((request.headers.get("upgrade") || "").toLowerCase() !== "websocket")
        return new Response("upgrade required", { status: 426, headers: { upgrade: "websocket" } });
      const mind = makeFakeMind();
      const narrowed = await ep.openPerson(ticketCaller, mind.target);
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      const session = newWebSocketRpcSession(server, new WsBridge(narrowed));
      server.addEventListener("close", () => session[Symbol.dispose](), { once: true });
      return upgradeWebSocketResponse(client);
    }

    // 1. Member passes Layer 2, still bounded by Layer 1 prefix.
    const mMind = makeFakeMind();
    const mStub = await ep.openPerson(
      { proofs: [{ kind: "user", id: "u_1", method: "passkey", member: true, audience: "https://shop.example.com" }], via: "shop.example.com" },
      mMind.target,
    );
    const memberWrite = await mStub.write("/apps/shop/item", "pear");
    const memberSecretBlocked = await throws(() => mStub.read("/secrets/key"));
    mStub[Symbol.dispose]?.();

    // 2. Browser + ticket caller gets Layer 2 over Layer 1 (read-only on ticket path).
    const tMind = makeFakeMind();
    const tStub = await ep.openPerson(ticketCaller, tMind.target);
    const ticketWho = await tStub.whoami();
    const ticketRead = await tStub.read("/apps/shop/item");
    const ticketOtherBlocked = await throws(() => tStub.read("/apps/shop/other"));
    const ticketWriteMissing = await throws(() => tStub.write("/apps/shop/item", "x"));
    tStub[Symbol.dispose]?.();

    // 3. Unproven caller refused + disposed immediately.
    const aMind = makeFakeMind();
    const anonAnswer = await ep.openPerson({ proofs: [], via: null }, aMind.target);
    await new Promise((r) => setTimeout(r, 25));

    // 4. WebSocket upgrade (426 on plain HTTP, 101 + capnweb RPC on WebSocket).
    const plainStatus = (await this.fetch(new Request("https://shop.example.com/ws"), env)).status;
    const wsRes = await this.fetch(new Request("https://shop.example.com/ws", { headers: { upgrade: "websocket" } }), env);
    wsRes.webSocket.accept();
    const wsClient = newWebSocketRpcSession(wsRes.webSocket);
    const wsWho = await wsClient.whoami();
    const wsRead = await wsClient.read("/apps/shop/item");
    const wsSecretBlocked = await throws(() => wsClient.read("/secrets/key"));
    wsClient[Symbol.dispose]();
    wsRes.webSocket.close();

    return Response.json({
      memberWrite, memberSecretBlocked, memberDisposed: mMind.disposed(),
      ticketWho, ticketRead, ticketOtherBlocked, ticketWriteMissing, ticketDisposed: tMind.disposed(),
      anonAnswer, anonDisposed: aMind.disposed(),
      plainStatus, wsStatus: wsRes.status, wsWho, wsRead, wsSecretBlocked,
    });
  },
};
`;

test("layered narrowMind attenuators enforce monotonic narrowing, teardown, and capnweb WebSocket upgrade", { timeout: 30_000 }, async () => {
  const [sdk, capnweb] = await Promise.all([
    bundle(fileURLToPath(new URL("../../../lib/src/sdk/loaded-worker.ts", import.meta.url).href), ["cloudflare:workers", "node:async_hooks"]),
    bundle(fileURLToPath(import.meta.resolve("capnweb"))),
  ]);
  const runtime = new Miniflare({
    workers: [{
      config: {
        name: "mind",
        compatibilityDate: COMPATIBILITY_DATE,
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "worker.js",
          modules: {
            "worker.js": { type: "esm" as const, contents: HOST_WORKER },
            capnweb: { type: "esm" as const, contents: capnweb },
          },
        },
        env: {
          LOADER: { type: "worker-loader" },
          SDK: { type: "text", value: sdk },
          COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
          ITX: { type: "worker", worker: "mind", exportName: "ItxEntrypoint" },
        },
        exports: { ItxEntrypoint: { type: "worker" } },
      },
    }],
  });
  try {
    await runtime.ready;
    const res = await runtime.dispatchFetch("https://mind.example/run");
    expect(res.status).toBe(200);
    const d = (await res.json()) as Record<string, unknown>;
    expect(d).toMatchObject({
      memberWrite: "pear",
      memberSecretBlocked: true,
      ticketWho: { via: "shop.example.com", browserId: "b-1", kinds: ["browser", "ticket"] },
      ticketRead: "apple",
      ticketOtherBlocked: true,
      ticketWriteMissing: true,
      plainStatus: 426,
      wsStatus: 101,
      wsWho: { via: "shop.example.com", browserId: "b-1", kinds: ["browser", "ticket"] },
      wsRead: "apple",
      wsSecretBlocked: true,
    });
    expect(d.memberDisposed).toBeGreaterThanOrEqual(1);
    expect(d.ticketDisposed).toBeGreaterThanOrEqual(1);
    expect(d.anonDisposed).toBeGreaterThanOrEqual(1);
    expect(unwrapThrownAnswer(d.anonAnswer)?.error).toMatchObject({ code: "FORBIDDEN" });
  } finally {
    await runtime.dispose();
  }
});
