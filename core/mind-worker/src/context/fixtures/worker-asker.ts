// worker-asker.ts — who a loaded worker's method is told asked for it (core/itx/src/
// on-behalf-of.ts `askerOfWorkerCall`), run in workerd by ../worker-asker.test.ts. One Worker that
// runs the kernel (core-itx) with a loader, as the mind's own, and ends two kinds of session:
//   /member   a member's, as a page's `/itx` has it
//   /cli      the same member's, as a session that no page holds has it
//   /guest    a guest's view of `ROOM`, as the platform serves it after an app's answer
// The loaded code is the test's: it comes as the `source` of a call.
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { defineItxHost, serveSession, sha256Hex } from "core-itx";
import { z } from "zod";
import { personItxSession } from "../../../../itx/src/person-context.ts";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = {
  LOADER: WorkerLoader;
  /** ./worker-asker-sdk.ts, bundled by the test: the hosts and the sdk of the loaded code. */
  SDK: string;
  COMPATIBILITY_DATE: string;
};

const ROOM = "/rooms/a";
const HOST = "https://meet.example";

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "the secret of a fixture",
  loader: {
    // One loaded Worker for each code and key, whoever calls: a member's call and a guest's reach
    // the same isolate, as they do in a mind.
    prepareConfinedWorker: async ({ source, cacheKey }) => {
      const { "worker.js": worker } = z.object({ "worker.js": z.string() }).parse(source);
      const loaderId = JSON.stringify([await sha256Hex(worker), cacheKey ?? ""]);
      // the cast: the bindings of this fixture's Worker, which the test's Miniflare config gives
      const { LOADER, SDK, COMPATIBILITY_DATE } = env as unknown as Env;
      return {
        loaderId,
        load: () =>
          LOADER.get(loaderId, () => ({
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            mainModule: "main.js",
            modules: {
              "main.js":
                'import { hosts } from "./sdk.js";\nimport * as code from "./worker.js";\nconst { Stateless, Stateful } = hosts(code);\nexport { Stateful };\nexport default Stateless;\n',
              "sdk.js": SDK,
              "worker.js": worker,
            },
            env: {},
            globalOutbound: null,
          })),
        retire: () => {},
      };
    },
  },
});

const member = {
  principal: { actor: "usr_aaaaabbbbbccccc", email: "member@mind.example" },
  via: { appPage: "mind.example" },
};
const guest = { userId: "user_guest_1", email: "", method: "guest", name: "Bob" };

export default class Mind extends WorkerEntrypoint {
  override async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/member")
      return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
    if (pathname === "/cli")
      return serveSession(this.ctx, {
        caller: { principal: member.principal },
        endsAt: null,
        endReason: "",
      });
    if (pathname === "/guest")
      // the request as the boundary stamps a guest's upgrade from the app's own page
      return personItxSession({
        ctx: this.ctx,
        request: new Request(`${HOST}/itx`, {
          headers: {
            upgrade: "websocket",
            origin: HOST,
            "x-itx-person": JSON.stringify(guest),
            "x-itx-expires": String(Math.floor(Date.now() / 1000) + 3600),
          },
        }),
        path: ROOM,
        admits: null,
      });
    return new Response("no such route", { status: 404 });
  }
}
