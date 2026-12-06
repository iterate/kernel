// lend-from-socket.test.ts — a lend that a mind's own code makes from a WebSocket it accepted, in
// workerd (./fixtures/lend-from-socket.ts): the host's request reaches the code as a visitor's does
// (core/itx/src/serve-host.ts). Cloudflare cancels a loaded worker 30 s after the invocation that
// loaded it ends, and local workerd does not: so this pins the lend's whole life past 30 s, and
// the detach at the close, and the hold of the socket that keeps it on the edge
// (core/itx/src/context/fetch-upgrade.ts `holdSocketAnswer`) is proven live.
import { fileURLToPath } from "node:url";
import { build, type BuildOptions } from "esbuild";
import { Miniflare } from "miniflare";
import { newWebSocketRpcSession, RpcTarget } from "capnweb";
import { COMPATIBILITY_DATE } from "iterate/compatibility-date";
import { expect, test } from "vitest";

test(
  "a lend that code makes from a socket it accepted stays while the socket lives, is called again after its borrowed stub went back, and goes when it closes",
  { timeout: 120_000 },
  async () => {
    await using runtime = await mindWithLoadedCode();
    const origin = (await runtime.ready).href.replace(/^http/, "ws");
    const socket = new WebSocket(`${origin}meld`);
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    using code = newWebSocketRpcSession<{ lend(): Promise<string> }>(
      socket as unknown as WebSocket,
      new Peer(),
    );

    expect(await code.lend()).toBe("lent");
    expect(await pagers(runtime)).toEqual(["meld:peer.example.com"]);
    // a call borrows the stub, and the context returns it 30 s later (residency.ts): the call after
    // that pages the lend again
    expect(await hostname(runtime)).toBe("peer.example.com");
    await new Promise((resolve) => setTimeout(resolve, 45_000));
    expect(await pagers(runtime)).toEqual(["meld:peer.example.com"]);
    expect(await hostname(runtime)).toBe("peer.example.com");

    const closedAt = Date.now();
    socket.close(1000, "the peer goes");
    await until(async () => (await pagers(runtime)).length === 0);
    expect(Date.now() - closedAt).toBeLessThan(1000);
  },
);

class Peer extends RpcTarget {
  hostname() {
    return "peer.example.com";
  }
}

async function hostname(runtime: Miniflare): Promise<string> {
  return (await (await runtime.dispatchFetch("http://mind.example/hostname")).json()) as string;
}

async function pagers(runtime: Miniflare): Promise<string[]> {
  return (await (await runtime.dispatchFetch("http://mind.example/pagers")).json()) as string[];
}

async function until(done: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("it did not come within 10 s");
}

// the code a mind loads: its `fetch` accepts the socket, and the caller's `lend` lends the
// caller's own stub through one scope that is held for the socket's life
const loadedCode = [
  'import { RpcTarget } from "cloudflare:workers";',
  'import { newWebSocketRpcSession, RpcTarget as CapnwebTarget } from "capnweb";',
  'import { hosts } from "../../../lib/src/sdk/loaded-worker.ts";',
  "class Api extends CapnwebTarget {",
  "  #lend;",
  "  constructor(lend) {",
  "    super();",
  "    this.#lend = lend;",
  "  }",
  "  async lend() {",
  "    await this.#lend();",
  '    return "lent";',
  "  }",
  "}",
  "class Loaded extends RpcTarget {",
  "  #getItx;",
  "  constructor({ getItx }) {",
  "    super();",
  "    this.#getItx = getItx;",
  "  }",
  "  processEvent() {}",
  "  fetch() {",
  "    const [client, server] = Object.values(new WebSocketPair());",
  "    server.accept();",
  "    const itx = this.#getItx();",
  "    let peer;",
  '    const lend = () => itx.cd("/").rpcStubs.lend("meld:peer.example.com", peer);',
  "    peer = newWebSocketRpcSession(server, new Api(lend));",
  '    server.addEventListener("close", () => itx[Symbol.dispose]());',
  "    return new Response(null, { status: 101, webSocket: client });",
  "  }",
  "}",
  "export default hosts({ default: Loaded }).Stateless;",
].join("\n");

async function mindWithLoadedCode() {
  const [fixture, loaded] = await Promise.all([
    bundled({
      entryPoints: [fileURLToPath(new URL("./fixtures/lend-from-socket.ts", import.meta.url).href)],
    }),
    bundled({
      stdin: {
        contents: loadedCode,
        resolveDir: fileURLToPath(new URL(".", import.meta.url).href),
        loader: "js",
      },
    }),
  ]);
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "mind",
          compatibilityDate: COMPATIBILITY_DATE,
          compatibilityFlags: ["nodejs_compat", "allow_irrevocable_stub_storage"],
          manifest: {
            mainModule: "worker.js",
            modules: { "worker.js": { type: "esm" as const, contents: fixture } },
          },
          env: {
            CONTEXTS: {
              type: "durable-object",
              worker: "mind",
              exportName: "IterateContextDurableObject",
            },
            CF_VERSION_METADATA: { type: "version-metadata" },
            LOADER: { type: "worker-loader" },
            COMPATIBILITY_DATE: { type: "text", value: COMPATIBILITY_DATE },
          },
          exports: {
            IterateContextDurableObject: { type: "durable-object", storage: "sqlite" },
            ItxEntrypoint: { type: "worker" },
          },
        },
      },
    ],
  });
  await runtime.ready;
  // the root's ingress is the loaded code, as a mind's published config is
  const ingress = await runtime.dispatchFetch("http://mind.example/ingress", {
    method: "POST",
    body: loaded,
  });
  await ingress.text();
  return Object.assign(runtime, { [Symbol.asyncDispose]: () => runtime.dispose() });
}

/** One module of `input`, for workerd. */
async function bundled(input: Pick<BuildOptions, "entryPoints" | "stdin">): Promise<string> {
  const result = await build({
    ...input,
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd"],
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
  });
  return result.outputFiles[0]!.text;
}
