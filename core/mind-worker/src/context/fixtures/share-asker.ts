// share-asker.ts — the K0 spike of a share's session (designs/the-frame-shares-and-the-session-call.md
// of the task board, version 4, 1.1), run in workerd by ../share-asker.test.ts and on Cloudflare by
// ../../../scripts/share-asker-deployed.ts. One Worker that runs the kernel (core-itx) with a
// loader, as the mind's own, and ends two kinds of session:
//   /member                       a member's, as a page's `/itx` has it
//   /share?actor=&name=&share=    a share's: the socket's main is what the thing's `open()` answers
// The thing is loaded twice over ONE isolate (one loader id for every session): its props hold the
// mind's handle of ROOM and the person, and `open()` is handed the session's own handle, an
// `ItxEntrypoint` whose props name the person and the share.
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { newWebSocketRpcSession } from "capnweb";
import { defineItxHost, serveSession, sha256Hex } from "core-itx";
import { z } from "zod";
import { DurableObjectNameCodec } from "../../../../itx/src/context/paths.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  LOADER: WorkerLoader;
  /** ./worker-asker-sdk.ts, bundled: the hosts and the sdk of the loaded code. */
  SDK: string;
  /** The thing's code, which the test writes. */
  THING: string;
  COMPATIBILITY_DATE: string;
  /** On Cloudflare, where anyone reaches the Worker: what every request's `key` must be. */
  KEY?: string;
};

const ROOM = "/rooms/a";
const MAIN =
  'import { hosts } from "./sdk.js";\nimport * as code from "./worker.js";\nconst { Stateless, Stateful } = hosts(code);\nexport { Stateful };\nexport default Stateless;\n';

// The cast: the bindings of this fixture's Worker, which the test's Miniflare config gives. On
// Cloudflare a text binding holds 5 kB, so the two texts are modules there, which the main module
// puts on `globalThis` (../../../scripts/share-asker-deployed.ts).
const bindings = () =>
  ({
    ...env,
    ...(globalThis as { SHARE_ASKER_TEXTS?: object }).SHARE_ASKER_TEXTS,
  }) as unknown as Env;

const loaded = (loaderId: string, worker: string) =>
  bindings().LOADER.get(loaderId, () => ({
    compatibilityDate: bindings().COMPATIBILITY_DATE,
    compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
    mainModule: "main.js",
    modules: { "main.js": MAIN, "sdk.js": bindings().SDK, "worker.js": worker },
    env: {},
    globalOutbound: null,
  }));

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "the secret of a fixture",
  loader: {
    prepareConfinedWorker: async ({ source, cacheKey }) => {
      const { "worker.js": worker } = z.object({ "worker.js": z.string() }).parse(source);
      const loaderId = JSON.stringify([await sha256Hex(worker), cacheKey ?? ""]);
      return {
        loaderId,
        load: () => loaded(loaderId, worker),
        retire: () => {},
      };
    },
  },
});

const member = {
  principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" },
  via: { appPage: "mind.example" },
};

export default class Mind extends WorkerEntrypoint {
  override async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
      return new Response("a socket alone\n", { status: 426 });
    const { KEY } = bindings();
    if (KEY && searchParams.get("key") !== KEY) return new Response("no", { status: 404 });
    if (pathname === "/member")
      return serveSession(this.ctx, {
        caller: member,
        endsAt: null,
        endReason: "",
      });
    if (pathname !== "/share") return new Response("no such route", { status: 404 });

    const principal = {
      actor: searchParams.get("actor") || "",
      name: searchParams.get("name") || "",
      kind: "guest" as const,
    };
    const share = searchParams.get("share") || "";
    const iterateContextName = DurableObjectNameCodec.address(ROOM).name;
    // the cast: this Worker's own export, which workers-types cannot name
    const mint = (
      this.ctx.exports as unknown as {
        ItxEntrypoint(o: { props: object }): Fetcher;
      }
    ).ItxEntrypoint;
    const itx = mint({ props: { iterateContextName } });
    const session = mint({
      props: { iterateContextName, onBehalfOf: { principal, share } },
    });
    // the cast: the loaded host is known here by its props alone
    const thing = (
      loaded("the thing", bindings().THING).getEntrypoint as unknown as (
        name: undefined,
        options: { props: object },
      ) => { callWithCause(cause: unknown, steps: unknown[]): Promise<object> }
    )(undefined, {
      props: { itx, onBehalfOf: { principal, grant: `share:${share}` } },
    });
    const main = await thing.callWithCause(undefined, [
      ["open", { person: principal, share, itx: session }],
    ]);

    const pair = new WebSocketPair();
    pair[1].accept();
    newWebSocketRpcSession(pair[1], main);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
}
