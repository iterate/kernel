// run-turn.ts — a run that names the turn it acts on (core/itx/src/on-behalf-of.ts `turnProblem`),
// run in workerd by ../run-turn.test.ts. One Worker: the kernel (core-itx), a signing secret, and
// a loader that runs a script's module as the mind's loader does. `POST /append?as=&path=` appends
// its body's event as that member's own sign-in; `POST /run?as=&turn=` runs its body as that
// member's script, as the mind's MCP tool `run` does (../../mcp.ts); `POST /run?at=` runs it in
// the context at that path for nobody, as the mind's own code does.
import { env } from "cloudflare:workers";
import { contextAt, defineItxHost, sha256Hex } from "core-itx";
import { z } from "zod";

export { IterateContextDurableObject, ItxEntrypoint } from "core-itx";

type Env = { LOADER: WorkerLoader; LOADED_WORKER: string; COMPATIBILITY_DATE: string };

defineItxHost({
  firstPartyFacets: {},
  signingSecret: async () => "the secret of a fixture",
  loader: {
    prepareConfinedWorker: async ({ source }) => {
      const { "worker.js": worker } = z.object({ "worker.js": z.string() }).parse(source);
      const loaderId = JSON.stringify([await sha256Hex(worker)]);
      // the cast: the bindings of this fixture's Worker, which the test's Miniflare config gives
      const { LOADER, LOADED_WORKER, COMPATIBILITY_DATE } = env as unknown as Env;
      return {
        loaderId,
        load: () =>
          LOADER.get(loaderId, () => ({
            compatibilityDate: COMPATIBILITY_DATE,
            compatibilityFlags: ["nodejs_als", "allow_irrevocable_stub_storage"],
            mainModule: "main.js",
            modules: {
              "main.js":
                'import { hosts } from "./loaded-worker.js";\nimport * as code from "./worker.js";\nconst { Stateless, Stateful } = hosts(code);\nexport { Stateful };\nexport default Stateless;\n',
              "loaded-worker.js": LOADED_WORKER,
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

export default {
  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const actor = searchParams.get("as");
    const caller = {
      principal: actor ? { actor: `usr_${actor}`, email: `${actor}@mind.example` } : null,
    };
    const turn = searchParams.get("turn");
    const answered =
      pathname === "/append"
        ? contextAt(searchParams.get("path") || "/").invoke(
            ["itx", ["append", await request.json()]],
            [],
            caller,
          )
        : contextAt(searchParams.get("at") || `/mcp/runs/usr_${actor}`).invoke(
            ["itx", ["run", await request.text(), ...(turn ? [{ turn }] : [])]],
            [],
            caller,
          );
    return answered.then(
      (result) => Response.json({ result }),
      (error: unknown) => Response.json({ error: String(error) }),
    );
  },
} satisfies ExportedHandler;
