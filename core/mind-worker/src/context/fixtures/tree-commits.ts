// tree-commits.ts — run in workerd by ../tree-commits.test.ts: the kernel (core-itx) with a loader
// that loads one module whatever the source names, so a source expression is never produced and
// what the loaded code is told of its tree is the kernel's word alone. `/member` is a member's
// session, as a page's `/itx` has it.
import { env, WorkerEntrypoint } from "cloudflare:workers";
import { defineItxHost, serveSession, sha256Hex } from "core-itx";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = { LOADER: WorkerLoader; SDK: string; COMPATIBILITY_DATE: string };

const CODE = "export default ({ commits }) => ({ commits: () => commits });\n";

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "the secret of a fixture",
  loader: {
    prepareConfinedWorker: async ({ cacheKey }) => {
      const loaderId = JSON.stringify([await sha256Hex(CODE), cacheKey ?? ""]);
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
              "worker.js": CODE,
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

export default class Mind extends WorkerEntrypoint {
  override async fetch(request: Request) {
    if (new URL(request.url).pathname === "/member")
      return serveSession(this.ctx, { caller: member, endsAt: null, endReason: "" });
    return new Response("no such route", { status: 404 });
  }
}
